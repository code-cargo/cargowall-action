import * as core from '@actions/core'
import * as exec from '@actions/exec'
import * as github from '@actions/github'
import * as io from '@actions/io'
import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import { closeSync, openSync, constants as fsConstants } from 'fs'
import { detectDnsUpstream } from './dns'
import { requireConfigLoaded, resolveConfigFile } from './configfile'
import { cargowallEnv, hostInputs, requireNoJobConfig, trustStoreWarning } from './env'
import { effectiveReport, modeEcho, modeNotices, parseModeFile, parsePostures, stepRulesWarning, sudoLockdownEcho, sudoLockdownReport } from './effective'
import { repointResolvConf, restoreDns } from './resolvconf'
import { EXIT_REFUSED, Liveness, STARTUP_BOUNDS_SECONDS, enforcingRungRequested, waitForReady } from './startup'

const AUDIT_LOG = '/tmp/cargowall-audit.json'
const CARGOWALL_LOG = '/tmp/cargowall.log'
const READY_FILE = '/tmp/cargowall-ready'
const PID_FILE = '/tmp/cargowall.pid'
// FAILURE_FILE is written by cargowall on any fatal startup error, including
// the policy lockdown from --api-failure-mode=fail. DOWNGRADE_FILE is its
// structured record of a posture change, and tells those two apart. Both paths
// are shared with the Go binary — keep them in sync.
const FAILURE_FILE = '/tmp/cargowall-failed'
const DOWNGRADE_FILE = '/tmp/cargowall-downgrade'
// The effective mode cargowall applies, written when it takes its mode from a
// fetched policy or a policy-fetch failure posture (cmd/start.go modeFile).
const MODE_FILE = '/tmp/cargowall-mode'
// cargowall's record of each requested layer's posture (cmd/postures.go
// posturesFile). The pinned cargowall's names the sudo lockdown whenever it was
// asked for.
const POSTURES_FILE = '/tmp/cargowall-postures'

const VALID_MODES = ['enforce', 'audit'] as const

/**
 * Posture values this action accepts for cargowall's root-cgroup egress hook
 * and the L7 (TLS SNI / HTTP Host / QUIC) layer that rides it. `off` is absent
 * from container-egress on purpose: cargowall's `--github-action` preset
 * raises an off posture to observe, so accepting the value would be a knob
 * that silently does nothing.
 */
const CONTAINER_EGRESS_VALUES = ['observe', 'enforce'] as const
const TLS_SNI_VALUES = ['off', 'observe', 'enforce', 'enforce-pinned'] as const

/**
 * Slack for the state-file staleness anchor, mirroring wait-ready's
 * staleSlack: a genuinely fresh file may carry an mtime a moment before the
 * spawn anchor (write ordering, coarse filesystem timestamps — not something
 * the action controls, especially on self-hosted runners). Without it, a
 * fresh ready sentinel read as stale times out a healthy run, and a fast
 * fatal error loses its precise reason to the generic timeout. Costs nothing
 * on the staleness side — leftovers are from a previous job, minutes old,
 * not two seconds. Exported so the post step applies the same tolerance.
 */
export const STALE_SLACK_MS = 2000

async function showLastLog(): Promise<void> {
  try {
    let logOutput = ''
    await exec.exec('tail', ['-50', CARGOWALL_LOG], {
      ignoreReturnCode: true,
      listeners: {
        stdout: (data: Buffer) => { logOutput += data.toString() }
      }
    })
    if (logOutput) core.info(`Last log output:\n${logOutput}`)
  } catch { /* ignore */ }
}

export async function start(): Promise<{ supported: boolean; pid: number | null }> {
  requireNoJobConfig(process.env)
  // `mode` carries no default in action.yml, so an empty value means the caller
  // did not ask for a mode — which is what lets resolveApiFailureMode tell an
  // explicit `mode: enforce` apart from the default one. Only a VALID value
  // counts as supplied: a typo'd mode falls back to enforce as a lenient
  // recovery, not a user instruction, and treating it as "explicitly asked to
  // enforce" would also suppress the api-failure-mode audit default.
  const modeInput = core.getInput('mode')
  const modeSupplied = VALID_MODES.includes(modeInput as typeof VALID_MODES[number])
  let mode = modeInput || 'enforce'

  if (!VALID_MODES.includes(mode as typeof VALID_MODES[number])) {
    core.warning(`Invalid mode "${mode}" — expected "enforce" or "audit". Defaulting to "enforce".`)
    mode = 'enforce'
  }
  const allowedHosts = parseList(core.getMultilineInput('allowed-hosts'))
  const allowedCidrs = parseList(core.getMultilineInput('allowed-cidrs'))
  const searchDomains = parseList(core.getMultilineInput('search-domains'))
  const githubServiceHosts = requireNonEmptyHostList('github-service-hosts')
  const azureInfraHosts = requireNonEmptyHostList('azure-infra-hosts')

  const sudoLockdown = core.getInput('sudo-lockdown') === 'true'
  const debug = core.getInput('debug') === 'true'
  const failOnUnsupported = core.getInput('fail-on-unsupported') === 'true'
  const allowExistingConnections = core.getInput('allow-existing-connections') !== 'false'
  // Validated before /etc/resolv.conf is rewritten: a throw after that point
  // leaves the runner pointing at a DNS proxy that will never start.
  const postureFlags = resolveEgressPostures({
    containerEgress: core.getInput('container-egress'),
    tlsSni: core.getInput('tls-sni'),
  })
  const host = hostInputs({ bpfStats: core.getInput('bpf-stats'), cloudProvider: core.getInput('cloud-provider'), iface: core.getInput('interface') })
  const config = await resolveConfigFile(core.getInput('config-file'), { allowedHosts, allowedCidrs, searchDomains })
  const configFile = config?.path ?? null

  core.startGroup('Starting CargoWall Firewall')

  // Auto-detect DNS upstream before we overwrite resolv.conf
  const dnsResult = await detectDnsUpstream(core.getInput('dns-upstream'))
  const dnsUpstream = dnsResult.primary

  // Build cargowall arguments.
  // --pidfile lets cargowall record its own (real) PID so we can track the
  // actual process rather than the `sudo` wrapper we spawn. --ready-file is
  // passed explicitly so the sentinel path stays pinned even if the binary's
  // default changes.
  const args: string[] = [
    'start',
    '--github-action',
    `--dns-upstream=${dnsUpstream}`,
    `--pidfile=${PID_FILE}`,
    `--ready-file=${READY_FILE}`,
    `--failure-file=${FAILURE_FILE}`,
    // Always collected. `audit-summary` decides whether the summary is
    // *rendered* into the workflow run summary, not whether events exist:
    // the audit log also feeds the dashboard's per-step detail, and gating
    // collection on a rendering preference made audit-summary:false jobs
    // invisible to the SaaS entirely (#71).
    `--audit-log=${AUDIT_LOG}`,
  ]

  if (mode === 'audit') {
    args.push('--audit-mode')
  }

  if (debug) {
    args.push('--debug')
  }

  if (sudoLockdown) {
    args.push('--sudo-lockdown')
    const sudoAllowCommands = parseList(core.getMultilineInput('sudo-allow-commands'))
    if (sudoAllowCommands) {
      args.push(`--sudo-allow-commands=${sudoAllowCommands}`)
    }
  }

  if (allowExistingConnections) {
    args.push('--allow-existing-connections')
  }

  args.push(...postureFlags, ...host.args)

  // When api-url is configured and offline mode is not enabled, fetch OIDC
  // token and pass API flags so the Go binary can fetch the resolved policy
  // from the CodeCargo SaaS API.
  const offline = core.getInput('offline') === 'true'
  const apiUrl = core.getInput('api-url')
  // Suppresses only the policy fetch: a fetched policy REPLACES this step's
  // rules and mode, and some jobs exist precisely to test the step's own
  // configuration. Unlike `offline`, the post-step audit push still runs, so
  // the job stays visible on the CodeCargo dashboard.
  const skipPolicyFetch = core.getInput('skip-policy-fetch') === 'true'
  // Resolved unconditionally so an invalid value fails the step even when the
  // API path is disabled (offline / empty api-url) — a typo must surface at
  // configuration time, not lie dormant until the day the API path is enabled.
  const apiFailure = resolveApiFailureMode({
    input: core.getInput('api-failure-mode'),
    modeSupplied,
  })
  // Non-null only while the API flags survive, so the configuration log never
  // advertises a posture that was dropped along with them below.
  let apiFailureLabel: string | null = null
  let apiToken: string | null = null // handed to cargowall in its environment (cargowallEnv), never as an argument
  if (apiUrl && !offline && !skipPolicyFetch) {
    args.push(`--api-url=${apiUrl}`)
    args.push(`--job-key=${github.context.job}`)
    args.push(`--api-failure-mode=${apiFailure.value}`)
    apiFailureLabel = `${apiFailure.value} (${apiFailure.reason})`
    try {
      apiToken = await core.getIDToken('codecargo')
    } catch (error) {
      // No token means no fetch is even attempted, so this is not a retrieval
      // failure and must not trigger the api-failure-mode posture — it is a
      // workflow misconfiguration, handled the same way cargowall handles a
      // rejected token. Drop the API flags so the binary uses env/file config.
      core.warning(
        `Failed to get OIDC token for policy fetch: ${error}. ` +
          `Ensure the workflow has "permissions: id-token: write". ` +
          `Falling back to this step's configuration (api-failure-mode does not apply).`
      )
      for (const flag of ['--api-url', '--job-key', '--api-failure-mode']) {
        const idx = args.findIndex(a => a.startsWith(`${flag}=`))
        if (idx !== -1) args.splice(idx, 1)
      }
      apiFailureLabel = null
    }
  }

  if (configFile) {
    args.push(`--config=${configFile}`)
  }

  // A fetched policy replaces this step's mode, so with one in play the mode
  // is announced once cargowall reports it, after ready. Inputs alone are the
  // run's mode.
  const apiFailurePosture = apiFailureLabel === null ? null : apiFailure.value
  if (apiFailurePosture === null) {
    for (const notice of modeNotices(mode, postureFlags)) core.notice(notice)
  }

  // Log configuration
  core.info('Configuration:')
  core.info(`  Mode: ${modeEcho(mode, apiFailurePosture)}`)
  if (allowedHosts) core.info(`  Allowed hosts: ${allowedHosts}`)
  if (allowedCidrs) core.info(`  Allowed CIDRs: ${allowedCidrs}`)
  if (searchDomains) core.info(`  Search domains: ${searchDomains}`)
  if (githubServiceHosts) core.info(`  GitHub service hosts: ${githubServiceHosts}`)
  if (azureInfraHosts) core.info(`  Azure infra hosts: ${azureInfraHosts}`)
  // cargowall reads the file only when no CodeCargo policy loads.
  if (configFile) core.info(`  Config file: ${configFile}${apiFailurePosture === null ? '' : ' (when no CodeCargo policy loads)'}`)
  const jobId = core.getInput('job-id')
  if (jobId) core.info(`  Job run ID: ${jobId}`)
  core.info(`  Sudo lockdown: ${sudoLockdownEcho(sudoLockdown, apiFailurePosture !== null, config?.sudoLockdown ?? null)}`)
  if (postureFlags.length > 0) core.info(`  v2 preview postures: ${postureFlags.join(' ')}`)
  const hostEcho = [...host.args, host.cloudProvider && `cloud-provider=${host.cloudProvider}`].filter(Boolean)
  if (hostEcho.length > 0) core.info(`  Host settings: ${hostEcho.join(' ')}`)
  core.info(`  DNS upstream: ${dnsUpstream}`)
  if (apiFailureLabel) core.info(`  Policy-fetch failure posture: ${apiFailureLabel}`)
  if (skipPolicyFetch && apiUrl && !offline) {
    core.info("  Policy fetch: skipped — running this step's configuration; post-step audit push still attempted (needs id-token: write)")
  }

  // cargowall's environment is an allowlist: the job's own variables never configure it (src/env.ts).
  const cwEnv = cargowallEnv(process.env, {
    configFile, allowedHosts, allowedCidrs, searchDomains, githubServiceHosts, azureInfraHosts, cloudProvider: host.cloudProvider, apiToken,
  })
  const sudo = await io.which('sudo', true)
  const trustStore = trustStoreWarning(cwEnv.trustStore, apiFailurePosture, cwEnv.preserved)
  if (trustStore) core.warning(trustStore)

  await repointResolvConf()

  // Start cargowall in the background
  core.info('Starting cargowall...')

  // Clear any stale ready/pid files from a prior run on a reused (e.g.
  // self-hosted) runner. Otherwise a leftover ready sentinel would short-circuit
  // the wait, and a stale pidfile pointing at a dead PID would trip the liveness
  // check as a false "exited unexpectedly". Best-effort and root-owned, so sudo.
  await clearStartupFiles()

  const logFd = openSync(CARGOWALL_LOG, 'w')
  // Anchor for sentinel freshness: a failure sentinel older than this spawn is
  // a leftover from a previous run that survived clearStartupFiles (whose rm is
  // best-effort), not this run's verdict. Same idea as wait-ready's
  // failureSentinelAnchor, using the wall clock since writer and reader share
  // the machine.
  const spawnedAtMs = Date.now()
  const spawnedAtMono = performance.now() // the startup wait's clock
  // Saved for the post step, whose downgrade-record check needs the same
  // anchor: without it a leftover record from a previous job on a reused
  // runner would trigger a push for a job where cargowall never started.
  // Absence of this state tells the post step cargowall was never spawned.
  core.saveState('cargowall-spawned-at', String(spawnedAtMs))
  const child = spawn(sudo, [...sudoPreserveEnvArgs(cwEnv.preserved), 'cargowall', ...args], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: cwEnv.env,
  })
  // cargowall's exit status, which sudo passes through. EXIT_REFUSED is the
  // one refusal channel that needs no state file, for a sentinel that could
  // not be written. Any other status ends the wait when no live cargowall is
  // seen (waitForReady); a launcher killed by a signal reports none.
  let exitCode: number | null = null
  child.on('exit', code => {
    exitCode = code
  })
  child.unref()
  closeSync(logFd)

  const spawnedPid = child.pid
  if (!spawnedPid) {
    throw new Error('Failed to start cargowall process')
  }

  core.info(`CargoWall launcher started (PID: ${spawnedPid})`)

  // Wait for cargowall to be ready.
  //
  // Liveness is intentionally NOT based on the spawned `sudo` wrapper PID: under
  // the --github-action preset cargowall restarts the Docker daemon during
  // startup (to apply container DNS config), which tears down and re-parents the
  // process tree we launched. Polling that PID yields false "exited" verdicts even
  // though cargowall comes up and filters fine. Instead we wait for the ready
  // sentinel and, once cargowall has written its own pidfile (first thing at
  // startup), use that real PID — a dead real PID is a genuine crash. Under
  // --sudo-lockdown liveness is unobservable (sudo is denied), so we just wait
  // for the sentinel/timeout rather than risk a false crash verdict.
  core.info('Waiting for cargowall to initialize...')

  // A failure sentinel decides the step. Policy lockdown and any other fatal
  // startup error share it (see isPolicyLockdown), and a refused posture is
  // marked in it or by the exit status (see sentinelRefusal).
  const failFromSentinel = async (failure: StartupFailure) => {
    const failureReason = failure.reason
    await showLastLog()
    if (await isPolicyLockdown(failureReason, spawnedAtMs)) {
      return handlePolicyLockdown(failureReason)
    }
    // A fatal startup error: cargowall has exited. Same contract as the
    // "exited unexpectedly" branch below — honour fail-on-unsupported —
    // but with the binary's own reason instead of a guess.
    core.error(`CargoWall reported a startup failure: ${failureReason}`)
    const refused = failure.refused !== null || exitCode === EXIT_REFUSED
    return handleStartupFailure(
      `CargoWall failed to start. Network filtering is not active. ${failureReason}`,
      refused ? refusedMessage(failureReason, failure.refused) : `CargoWall failed to start: ${failureReason}`,
      failOnUnsupported || refused,
    )
  }
  // A refusal the exit status alone reports: cargowall could not write its
  // sentinel.
  const failRefusedByExit = async () => {
    core.error(`CargoWall exited with status ${EXIT_REFUSED}: it refused a posture`)
    await showLastLog()
    return handleStartupFailure(
      '',
      refusedMessage(
        `a layer this run enforces could not be applied, and cargowall exited with status ${EXIT_REFUSED} ` +
          'without writing its failure sentinel (see the cargowall log above)'
      ),
      true,
    )
  }

  const waited = await waitForReady<StartupFailure>({
    // Read like the other state files (readFreshStateFile): a stale ready
    // file that survived a failed clearStartupFiles rm must not short-circuit
    // the wait with a false "ready" while this run's cargowall is still coming
    // up, and the sentinel counts only when root-owned.
    ready: async () => (await readFreshStateFile(READY_FILE, spawnedAtMs)) !== null,
    failure: () => readFailureFile(spawnedAtMs),
    pid: () => readPidFile(spawnedAtMs),
    liveness: processLiveness,
    exitCode: () => exitCode,
    now: () => performance.now(),
    sleep,
  }, spawnedAtMono)
  const pinnedBinary = !core.getInput('binary-path') && !core.getInput('source-ref')
  switch (waited.kind) {
    case 'failed':
      return failFromSentinel(waited.failure)
    case 'refused':
      return failRefusedByExit()
    case 'died':
    case 'launcher-exited':
      core.error(waited.kind === 'died'
        ? 'CargoWall process exited unexpectedly'
        : `CargoWall's launcher exited with status ${waited.code} with no live cargowall seen`)
      await showLastLog()
      // With an enforcing rung asked for under an enforcing mode, a cargowall
      // that never came up (a binary-path build that predates the flag, say)
      // fails the step, as its own refusal would: whatever the outcome's name,
      // a timeout included.
      if (enforcingRungRequested(postureFlags, mode) && !failOnUnsupported) return handleStartupFailure('', enforcingRungFailure('failed to start', postureFlags), true)
      return handleStartupFailure('CargoWall failed to start. Network filtering is not active.', 'CargoWall failed to start', failOnUnsupported)
    case 'timeout':
      core.error(`Timeout waiting for cargowall to be ready: not ready after ${Math.round(waited.waitedMs / 1000)}s ` +
        (pinnedBinary ? `(the pinned cargowall's own bounds on its startup sum to about ${STARTUP_BOUNDS_SECONDS}s; see src/startup.ts)`
          : '(a binary-path or source-ref cargowall, whose startup bounds were never summed)'))
      await showLastLog()
      await stopCargowall([waited.pid, spawnedPid])
      if (enforcingRungRequested(postureFlags, mode) && !failOnUnsupported) return handleStartupFailure('', enforcingRungFailure('timed out starting up', postureFlags), true)
      return handleStartupFailure('CargoWall timed out. Network filtering is not active.', 'CargoWall timed out starting up', failOnUnsupported)
    case 'ready':
      break
    default: {
      const unhandled: never = waited
      throw new Error(`unhandled startup outcome ${JSON.stringify(unhandled)}`)
    }
  }
  let cargowallPid = waited.pid

  core.info('CargoWall is ready')

  // Surface a posture change (e.g. --api-failure-mode=audit downgraded the run)
  // now that startup succeeded. Deliberately after the ready check: a lockdown
  // exits above, so anything recorded here belongs to a run that came up.
  await warnOnDowngrade(spawnedAtMs)
  // With a policy or a config file in play, the posture to announce is the one
  // cargowall applies. setup installed the pinned download unless binary-path
  // or source-ref was given (pinnedBinary, above).
  const postures = parsePostures(await readFreshStateFile(POSTURES_FILE, spawnedAtMs))
  const stepRules = stepRulesWarning(postures, postureFlags)
  if (stepRules) core.warning(stepRules)
  if (apiFailurePosture !== null) {
    const report = effectiveReport({
      inputMode: mode,
      inputSudoLockdown: sudoLockdown,
      effective: parseModeFile(await readFreshStateFile(MODE_FILE, spawnedAtMs)),
      downgraded: (await readDowngradeFile(spawnedAtMs)) !== null,
      postureFlags,
      pinnedBinary,
      postures,
      fileSetsLockdown: config?.sudoLockdown != null,
    })
    for (const line of report.info) core.info(line)
    for (const notice of report.notices) core.notice(notice)
  } else if (config && config.sudoLockdown !== null) {
    // The file replaced the input: report what cargowall applied.
    core.info(sudoLockdownReport({ inputSudoLockdown: sudoLockdown, policyLoaded: false, pinnedBinary, postures, fileSetsLockdown: true }))
  }

  // Resolve cargowall's real PID (written via --pidfile, first thing at
  // startup) for the `pid` output and cleanup state. Fall back to the launcher
  // PID if the pidfile can't be read.
  cargowallPid = cargowallPid ?? await readPidFile(spawnedAtMs)
  const reportedPid = cargowallPid ?? spawnedPid

  core.setOutput('supported', 'true')
  core.setOutput('pid', reportedPid)

  // Persist for the post step (also signals that cargowall was started).
  core.saveState('cargowall-pid', String(reportedPid))
  core.endGroup()

  // After that state: a file cargowall didn't load, or loaded without some of
  // its rules, fails the step with cargowall still up, and the post step
  // summarises the run.
  if (configFile) await requireConfigLoaded(CARGOWALL_LOG, configFile)

  core.notice('CargoWall firewall is active. Network egress is being filtered.')

  // Show initial debug log
  if (debug) {
    core.startGroup('CargoWall Debug Log')
    try {
      await exec.exec('tail', ['-20', CARGOWALL_LOG], { ignoreReturnCode: true })
    } catch { /* ignore */ }
    core.endGroup()
  }

  return { supported: true, pid: reportedPid }
}

/**
 * The `sudo` arguments that carry `env` into cargowall. This used to be `-E`,
 * but sudo-rs (Ubuntu's default sudo from 26.04) ignores `-E` and starts
 * cargowall with a clean environment, silently dropping the allowed hosts,
 * CIDRs, search domains and service-host lists passed this way. Naming each
 * variable works under both: classic sudo (1.8.21+) and sudo-rs keep the
 * listed names, and both still strip dangerous ones such as LD_PRELOAD.
 */
export function sudoPreserveEnvArgs(env: NodeJS.ProcessEnv): string[] {
  // Only identifier-shaped names: a comma in a name would split the list.
  const names = Object.keys(env).filter(
    name => env[name] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
  )
  if (names.length === 0) {
    // No list means sudo starts cargowall with a clean environment, which is
    // the silent loss this flag exists to prevent: refuse instead.
    throw new Error('No environment variables to carry into cargowall')
  }
  return [`--preserve-env=${names.join(',')}`]
}


/**
 * Liveness of a root-owned PID. An unprivileged `kill -0` of a root process
 * returns EPERM even while it's alive, so the check needs sudo. Under
 * --sudo-lockdown the action's sudo is denied — we then can't observe liveness
 * at all and must return 'unknown' rather than misreport a crash. PID 1 is the
 * control: it always exists, so a failing `sudo kill -0 1` means sudo itself is
 * unavailable (lockdown), not that our process died.
 */
async function processLiveness(pid: number): Promise<Liveness> {
  if (await sudoKillZero(pid)) return 'alive'
  // The PID check failed: either the process is gone, or sudo is locked down.
  if (!(await sudoKillZero(1))) return 'unknown'
  return 'dead'
}

/**
 * `sudo -n kill -0 <pid>` — true when it exits 0 (process exists and is
 * signalable). `-n` (non-interactive) is essential: this runs every loop
 * iteration, and under --sudo-lockdown a non-allowed `sudo` would otherwise
 * prompt for a password and hang on the action's empty stdin. With `-n` it
 * fails fast instead, which processLiveness reads as "can't tell" (PID 1 probe).
 */
async function sudoKillZero(pid: number): Promise<boolean> {
  const rc = await exec.exec('sudo', ['-n', 'kill', '-0', String(pid)], {
    ignoreReturnCode: true,
    silent: true,
  })
  return rc === 0
}

/**
 * Read cargowall's real PID from the pidfile it writes via --pidfile. cargowall
 * writes it world-readable (0644), so we read it directly without sudo — which
 * also means this keeps working under --sudo-lockdown, where the action's sudo
 * is denied. Returns null if absent/unreadable (e.g. cargowall hasn't reached
 * the pidfile write yet).
 *
 * Read and anchored like the other state files (readFreshStateFile). A stale
 * pidfile from a previous run points at a dead (or recycled) PID, and trusting
 * it trips the liveness check into a false "exited unexpectedly" verdict. And
 * the PID is trusted only from a root-owned file, since stopCargowall signals
 * it as root.
 */
async function readPidFile(spawnedAtMs: number): Promise<number | null> {
  const raw = await readFreshStateFile(PID_FILE, spawnedAtMs)
  if (raw === null) return null
  const pid = parseInt(raw.trim(), 10)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/**
 * Best-effort removal of stale ready/pid files left by a prior run in the same
 * (reused) runner, so this launch's readiness/liveness checks only react to files
 * this cargowall writes. The files may be root-owned, so remove via sudo.
 */
async function clearStartupFiles(): Promise<void> {
  const rc = await exec.exec('sudo', ['rm', '-f', READY_FILE, PID_FILE, FAILURE_FILE, DOWNGRADE_FILE], {
    ignoreReturnCode: true,
    silent: true,
  })
  // Not silent on failure. Survivors are not misattributed — every reader
  // anchors on this run's spawn time and ignores older mtimes — but a failed
  // rm is still worth surfacing: it means something is off with the runner.
  if (rc !== 0) {
    core.warning(
      'Failed to clear stale cargowall state files from a previous run — ' +
        'leftovers will be ignored by their timestamps.'
    )
  }
}

/**
 * Extract the human-readable reason from a failure sentinel. cargowall writes
 * `pid=<n>\n<reason>\n` (cmd/start.go writeFailureSentinel) — the pid stamp
 * exists for wait-ready's freshness check, not for display, and cargowall's
 * own consumer drops it before rendering (cmd/wait_ready.go sentinelReason).
 * Mirror that: cut the pid line, strip control characters (the file lives in
 * world-writable /tmp and this text reaches CI logs), bound the result, and
 * never return empty.
 */
export function sentinelReason(raw: string): string {
  let body = raw
  const nl = raw.indexOf('\n')
  if (nl !== -1 && raw.slice(0, nl).trim().startsWith('pid=')) {
    body = raw.slice(nl + 1)
    const next = body.indexOf('\n')
    if (next !== -1 && body.startsWith('refused=')) body = body.slice(next + 1)
  }
  const reason = body.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 4096)
  return reason || 'cargowall reported a startup failure with no reason recorded'
}

/**
 * The posture a failure sentinel's `refused=<posture>` line names, or null.
 * cargowall writes that line, between the pid stamp and the reason (cmd/
 * wait_ready.go writeFailureSentinel), when a layer the job asked to enforce
 * could not be applied, so it would not start: container-egress or a tls-sni
 * enforce rung, or the DNS redirect under an enforcing policy; and, as
 * `config`, when its local configuration didn't load. That fails the
 * step even with `fail-on-unsupported: false`. The input is for a runner that
 * cannot run cargowall at all; this one can, just not with the enforcement
 * asked for, and carrying on would run the job with no firewall in place of a
 * weaker one. The line rides the sentinel this wait loop reads anyway, so no
 * second file can lose it, and cargowall also exits with EXIT_REFUSED, for a
 * sentinel it could not write.
 */
export function sentinelRefusal(raw: string): string | null {
  const lines = raw.split('\n')
  if (lines.length < 3 || !lines[0].trim().startsWith('pid=')) return null
  const m = /^refused=([a-z][a-z-]{0,63})$/.exec(lines[1])
  return m ? m[1] : null
}

/**
 * The step's error for a refusal: see sentinelRefusal. `config` is a local
 * configuration that didn't load, a config file's or this step's inputs': the
 * runner can enforce, so the step says to fix the configuration instead.
 */
function refusedMessage(reason: string, refused: string | null = null): string {
  const why =
    refused === 'config'
      ? "The configuration this step gave it doesn't load. Fix it: carrying on"
      : 'This runner cannot give the job the enforcement it asked for, and carrying on'
  return (
    `CargoWall refused to start: ${reason}. ${why} would run it with no firewall at all, ` +
    'so the step fails even with fail-on-unsupported: false.'
  )
}

/** What a failure sentinel says. */
interface StartupFailure {
  reason: string
  refused: string | null // see sentinelRefusal
}

/**
 * Read cargowall's failure sentinel. It is written for any fatal startup error,
 * and also when --api-failure-mode=fail puts the runner into policy lockdown —
 * the latter is why we poll for it at all: in lockdown cargowall deliberately
 * withholds the ready sentinel and keeps running deny-all, so the wait loop
 * would otherwise sit out the full timeout for a decision already made.
 *
 * A sentinel whose mtime predates this run's spawn is a stale leftover from a
 * reused runner (clearStartupFiles' rm is best-effort) and must not fail this
 * run — ignore it. cargowall clears it at process entry, so a genuine verdict
 * always carries a fresh mtime. Returns what it says, or null if absent/stale.
 */
async function readFailureFile(spawnedAtMs: number): Promise<StartupFailure | null> {
  try {
    if ((await fs.stat(FAILURE_FILE)).mtimeMs < spawnedAtMs - STALE_SLACK_MS) {
      return null
    }
  } catch {
    return null // Absent — the overwhelmingly common case.
  }
  const raw = await readStateFile(FAILURE_FILE)
  return raw === null ? null : { reason: sentinelReason(raw), refused: sentinelRefusal(raw) }
}

/**
 * Bounded, symlink-refusing read of a cargowall state file. These live at
 * fixed paths in world-writable /tmp, so mirror the binary's own reader
 * (cmd/wait_ready.go readStateFile): refuse symlinks, require a regular
 * file, and cap the read — a planted link or oversized file must not be
 * followed or slurped.
 *
 * Order matters and matches the Go reader: lstat BEFORE open. open(2) with
 * O_RDONLY on a planted FIFO blocks until a writer appears (O_NOFOLLOW does
 * not change FIFO semantics), which would hang the wait loop forever — so the
 * type check cannot rely on the open having returned. O_NONBLOCK guards the
 * lstat→open race the same way; it does not affect reads of a regular file.
 * The fstat re-check after open closes the remaining swap window.
 *
 * The file must also be owned by stateFileOwner. Until cargowall writes a
 * file, its path is free, and a file another user planted there must not be
 * believed: a mode file claiming enforcement in a run that enforces nothing,
 * say.
 *
 * Exported for the real-filesystem tests — the mocked-fs suite cannot
 * exercise the FIFO/symlink/ordering behaviour.
 */
const MAX_STATE_FILE_BYTES = 8192

/**
 * The owner every cargowall state file must have: root, which cargowall runs
 * as. Tests that can't chown set it to their own uid.
 */
export const stateFileOwner = { uid: 0 }

export async function readStateFile(filePath: string): Promise<string | null> {
  try {
    if (!(await fs.lstat(filePath)).isFile()) return null
  } catch {
    return null
  }
  let handle: Awaited<ReturnType<typeof fs.open>>
  try {
    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    )
  } catch {
    return null
  }
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.uid !== stateFileOwner.uid) return null
    const buf = Buffer.alloc(MAX_STATE_FILE_BYTES)
    const { bytesRead } = await handle.read(buf, 0, MAX_STATE_FILE_BYTES, 0)
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return null
  } finally {
    // A rejecting close (EIO) must not replace the result or escape start().
    await handle.close().catch(() => {})
  }
}

/**
 * Read the downgrade record, or null when cargowall recorded no posture change.
 * Anchored like the failure sentinel: a record whose mtime predates this run's
 * spawn is a leftover from a reused runner and must not classify this run —
 * a stale LOCKDOWN record would otherwise turn a fresh generic crash into a
 * thrown lockdown, or a healthy run into a false posture warning.
 */
async function readDowngradeFile(spawnedAtMs: number): Promise<string | null> {
  return readFreshStateFile(DOWNGRADE_FILE, spawnedAtMs)
}

/**
 * A state file this run's cargowall wrote, or null. Anchored like the failure
 * sentinel: one whose mtime predates this run's spawn is a leftover from a
 * reused runner and says nothing about this run.
 */
export async function readFreshStateFile(filePath: string, spawnedAtMs: number): Promise<string | null> {
  try {
    if ((await fs.stat(filePath)).mtimeMs < spawnedAtMs - STALE_SLACK_MS) {
      return null
    }
  } catch {
    return null // Absent — the common case.
  }
  return readStateFile(filePath)
}

/**
 * Distinguish the two states behind the failure sentinel: policy lockdown
 * (cargowall alive, holding the runner at deny-all, an explicitly requested
 * outcome) from any other fatal startup error (cargowall gone, filtering
 * absent). They need opposite handling — the first must always fail the step,
 * the second must keep honouring `fail-on-unsupported` — so classify on the
 * structured downgrade record rather than on the reason text.
 *
 * Anything unreadable reads as "not lockdown", which routes to the pre-existing
 * startup-failure handling rather than newly failing a build.
 */
export function isLockdownRecord(raw: string | null): boolean {
  if (raw === null) return false
  try {
    return (JSON.parse(raw) as { type?: string }).type === 'CARGO_WALL_DOWNGRADE_TYPE_LOCKDOWN'
  } catch {
    return false
  }
}

/**
 * The human-readable half of a downgrade record. Falls back to the raw payload
 * so an unparseable record still tells the user their posture changed — losing
 * that notice is worse than printing JSON at them.
 */
export function downgradeMessage(raw: string | null): string | null {
  if (raw === null) return null
  let detail: string | undefined
  try {
    detail = (JSON.parse(raw) as { detail?: string }).detail
  } catch {
    // Fall through to the raw payload.
  }
  if (detail) return `CargoWall changed enforcement posture: ${detail}`
  // Unparseable record: echo a sanitized, tightly bounded excerpt — enough to
  // recognise, not a vehicle for arbitrary /tmp content in the annotation.
  const trimmed = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 512)
  if (!trimmed) return null
  return `CargoWall changed enforcement posture during startup: ${trimmed}`
}

/**
 * Classify a failure sentinel. Both paths write the sentinel immediately before
 * their next step — the downgrade record on one, process exit on the other — so
 * wait briefly for that adjacent write to land before deciding.
 *
 * The downgrade record is the primary classifier, but it is a best-effort
 * sidecar written AFTER the sentinel — if it is absent, late, or unparseable,
 * an explicitly requested `api-failure-mode: fail` must not fall through to the
 * generic path (which would warn, restore DNS out from under the still-running
 * lockdown, and return success). The sentinel reason itself names the state
 * ("cargowall entered policy lockdown …", cmd/start.go), so match it as a
 * fallback: brittle alone, strictly safer as a second chance.
 */
async function isPolicyLockdown(reason: string, spawnedAtMs: number): Promise<boolean> {
  await sleep(250)
  if (isLockdownRecord(await readDowngradeFile(spawnedAtMs))) return true
  return /policy lockdown/i.test(reason)
}

/**
 * Report a posture change cargowall recorded during startup. Best-effort: a run
 * that filtered correctly must not fail over a reporting artifact.
 */
async function warnOnDowngrade(spawnedAtMs: number): Promise<void> {
  const message = downgradeMessage(await readDowngradeFile(spawnedAtMs))
  if (message) core.warning(message)
}

/**
 * Best-effort SIGTERM to cargowall: its real PID, from a trusted pidfile, and
 * the launcher this step spawned, which passes the signal on. With no trusted
 * pidfile, the launcher is the whole stop path.
 */
async function stopCargowall(pids: Array<number | null>): Promise<void> {
  if (pids[0] == null) {
    core.info('No root-owned cargowall pidfile; stopping cargowall through its launcher')
  }
  for (const pid of pids) {
    if (pid == null) continue
    await exec.exec('sudo', ['kill', String(pid)], { ignoreReturnCode: true, silent: true })
  }
}

/**
 * Shared handling for a failed/timed-out startup: either throw (when
 * fail-on-unsupported) or warn and mark unsupported. Always restore DNS first —
 * resolv.conf was repointed at 127.0.0.1 (cargowall's proxy) during startup, and
 * cargowall isn't running, so leaving it would break DNS for subsequent jobs on
 * a reused/self-hosted runner. Must happen on the throw path too.
 */
/** The error for a cargowall that never came up when an enforcing rung was asked for. */
function enforcingRungFailure(what: string, postureFlags: readonly string[]): string {
  return `CargoWall ${what}, and this run asked to enforce ${postureFlags.join(' ')}: ` +
    "fail-on-unsupported: false doesn't run such a job without its firewall"
}

async function handleStartupFailure(
  warnMessage: string,
  throwMessage: string,
  failOnUnsupported: boolean,
): Promise<{ supported: boolean; pid: number | null }> {
  await restoreDns()
  if (failOnUnsupported) {
    core.endGroup()
    throw new Error(throwMessage)
  }
  core.warning(warnMessage)
  core.setOutput('supported', 'false')
  core.endGroup()
  return { supported: false, pid: null }
}

/**
 * Handle `--api-failure-mode=fail`: cargowall could not retrieve a policy and
 * has locked the runner down to deny-all.
 *
 * Always throws, regardless of `fail-on-unsupported` — that input is about eBPF
 * support on the runner, whereas reaching here means the caller explicitly asked
 * for the build to fail when the policy is unavailable.
 *
 * Deliberately does not restore DNS or stop cargowall. The lockdown is meant to
 * hold for the rest of the job: cargowall stays alive serving DNS on 127.0.0.1
 * and proceeds to lock the runner down, so restoring resolv.conf would point
 * name resolution back at the upstream mid-lockdown — a confusing
 * half-dismantled state rather than the fail-closed one that was asked for.
 *
 * Future tense on purpose: the sentinel is published at the decision, before
 * the TC attach (cmd/start.go documents it must be read as "cargowall will
 * lock down and will never become ready", not "deny-all is already enforcing").
 * DNS filtering is already refusing non-allowed hostnames in that window.
 */
function handlePolicyLockdown(reason: string): never {
  core.setOutput('supported', 'false')
  core.endGroup()
  throw new Error(
    `${reason} CargoWall stays alive and is locking this runner down to deny-all; ` +
      `egress will be blocked for the rest of the job.`
  )
}

/** cargowall's spelling of the three postures, plus how we got there. */
export interface ApiFailureModeResolution {
  value: 'audit' | 'local' | 'fail'
  reason: string
}

/**
 * Resolve the `--api-failure-mode` value handed to cargowall.
 *
 * The action's vocabulary is `audit | enforce | fail`; the binary calls the
 * middle one `local`, because "enforce" here means "this step's own policy",
 * which is *audit* when the step says `mode: audit`. Only the documented
 * values are accepted — the binary's `local` spelling is a translation
 * target, not an input alias.
 *
 * The default is `audit`: for policies managed on the CodeCargo platform, the
 * fail-safe posture on a retrieval failure is to log rather than enforce,
 * keeping the build green and the degradation visible on the dashboard. The
 * trade-off is documented in the README — a retrieval failure means
 * logging-only, and that includes runners that can never reach the API, so
 * non-platform users should set `enforce` (or `offline: true`). The default
 * yields to an explicit `mode`: a caller who wrote `mode: enforce` asked for
 * enforcement in so many words, and downgrading them on an outage would
 * override an instruction they actually gave. An explicitly supplied
 * `api-failure-mode` always wins over both.
 *
 * `modeSupplied` is only knowable because `mode` declares no default in
 * action.yml — the runner materialises defaults into INPUT_* indistinguishably
 * from caller-supplied values. Callers must pass true only for a valid `mode`
 * value: an invalid one falls back to enforce as a lenient recovery, which is
 * not an instruction worth deferring to.
 */
export function resolveApiFailureMode(args: { input: string; modeSupplied: boolean }): ApiFailureModeResolution {
  const input = args.input.trim().toLowerCase()

  if (input === '') {
    return args.modeSupplied
      ? { value: 'local', reason: 'default, deferring to the explicitly set `mode`' }
      : { value: 'audit', reason: 'default' }
  }

  switch (input) {
    case 'audit':
      return { value: 'audit', reason: 'set by `api-failure-mode`' }
    case 'enforce':
      return { value: 'local', reason: 'set by `api-failure-mode`' }
    case 'fail':
      return { value: 'fail', reason: 'set by `api-failure-mode`' }
  }

  // Deliberately fatal rather than warn-and-default like `mode`: this input
  // decides what happens to enforcement during an API outage, and a typo
  // would otherwise surface as a silent posture change during a rare remote
  // failure instead of immediately at configuration time.
  throw new Error(
    `Invalid "api-failure-mode" value "${args.input}" — expected "audit", "enforce", or "fail".`
  )
}

/**
 * Validate the v2-preview `container-egress` / `tls-sni` inputs and return the
 * flags to pass. An unset input contributes NO flag: cargowall's
 * `--github-action` preset owns the defaults, and a copy of them here would be
 * a second default free to drift from the binary's.
 *
 * The combination is rejected here rather than by the binary because a flag
 * cargowall refuses exits the process before it writes any sentinel or
 * pidfile, which reaches the caller only as a launcher that exited with a
 * status instead of the input they typed. The binary stays authoritative.
 */
export function resolveEgressPostures(args: { containerEgress: string; tlsSni: string }): string[] {
  const containerEgress = args.containerEgress.trim().toLowerCase()
  const tlsSni = args.tlsSni.trim().toLowerCase()

  if (containerEgress !== '' && !CONTAINER_EGRESS_VALUES.includes(containerEgress as typeof CONTAINER_EGRESS_VALUES[number])) {
    const offNote =
      containerEgress === 'off'
        ? ' The GitHub Actions preset raises "off" to "observe", so the cgroup egress hook cannot be turned off from this action.'
        : ''
    throw new Error(
      `Invalid "container-egress" value "${args.containerEgress}" — expected ` +
        `${CONTAINER_EGRESS_VALUES.map(v => `"${v}"`).join(' or ')}.${offNote}`
    )
  }
  if (tlsSni !== '' && !TLS_SNI_VALUES.includes(tlsSni as typeof TLS_SNI_VALUES[number])) {
    throw new Error(
      `Invalid "tls-sni" value "${args.tlsSni}" — expected ` +
        `${TLS_SNI_VALUES.map(v => `"${v}"`).join(', ')}.`
    )
  }
  // L7 can only narrow a pass into a drop, so dropping on the presented name
  // means nothing while the hook it rides still passes everything it would
  // have blocked.
  if ((tlsSni === 'enforce' || tlsSni === 'enforce-pinned') && containerEgress !== 'enforce') {
    throw new Error(
      `"tls-sni: ${tlsSni}" requires "container-egress: enforce" — L7 rides the ` +
        `root-cgroup egress hook, and an observing hook drops nothing for it to narrow. ` +
        `Use "tls-sni: observe" to measure what enforcement would drop first.`
    )
  }

  const flags: string[] = []
  if (containerEgress !== '') flags.push(`--container-egress=${containerEgress}`)
  if (tlsSni !== '') flags.push(`--tls-sni=${tlsSni}`)
  return flags
}

/**
 * Parse an auto-allow host list that carries a non-empty default in action.yml.
 *
 * Clearing such an input does not disable the auto-allow — the action would omit
 * the env var and cargowall would silently fall back to its own built-in list,
 * which is narrower than ours. Since the default is non-empty, an empty result
 * here can only mean the caller deliberately cleared it, so reject it.
 */
export function requireNonEmptyHostList(name: string): string {
  const hosts = parseList(core.getMultilineInput(name))
  if (hosts === '') {
    throw new Error(
      `"${name}" was set to an empty value. This does not disable the auto-allowed hosts — ` +
        `cargowall falls back to its own built-in defaults, which are narrower than this action's. ` +
        `Remove the input to use the defaults, or list the hostnames you want.`
    )
  }
  return hosts
}

/** Split on both newlines (handled by getMultilineInput) and commas, trim, drop empties. */
function parseList(lines: string[]): string {
  return lines
    .flatMap(line => line.split(','))
    .map(entry => entry.trim())
    .filter(Boolean)
    .join(',')
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
