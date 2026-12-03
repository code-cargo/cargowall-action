import * as core from '@actions/core'
import * as exec from '@actions/exec'
import * as io from '@actions/io'
import { HttpClient } from '@actions/http-client'
import { createHash } from 'crypto'
import { createReadStream, createWriteStream, promises as fs } from 'fs'
import * as os from 'os'
import * as path from 'path'
import { pipeline } from 'stream/promises'
import { setTimeout as sleep } from 'timers/promises'
import { actionVersionLine } from './version'

const INSTALL_DIR = '/usr/local/bin'
const BINARY_NAME = 'cargowall'
// The pinned cargowall must publish its posture record before ready, with a
// `sudo-lockdown` line whenever the flag or the policy asked for the lockdown:
// from the pinned download, sudoLockdownReport (src/effective.ts) reports a
// record without that line as the lockdown off. When moving the pin, also
// recheck what src/configfile.ts mirrors of cargowall: CONFIG_KEYS, RULE_KEYS, PORT_KEYS, STEP_KEYS and
// SUDO_LOCKDOWN_KEYS against the config file's JSON tags; PROTOCOLS against
// expandPorts; RULE_TYPES and ACTIONS against the rule types and actions
// cargowall acts on; LABEL against the hostname patterns it compiles;
// COMMAND_PATH, which must stay stricter than pkg/lockdown's
// sudoersUnsafeChars, and the allowlist's comma join and split; and the log lines requireConfigLoaded
// keys on, the errors for a dropped rule among them, which must still come
// only from the loaded config's own rules (were auto-allows ever resolved
// through the same path, a bad github-service-hosts pattern would fail a good
// file's step). And the README's account of when a file's step rules apply,
// which the config-file step-rules e2e asserts. And src/env.ts's allowlist
// and its CARGOWALL_READS against cargowall's env: tags, direct reads and
// LoadFromEnv (CONTRIBUTING.md).
// CARGOWALL_VERSION is the binary's; this action release's own version is
// ACTION_VERSION in src/version.ts: bump it in the release PR.
export const CARGOWALL_VERSION = 'v2.0.0-rc.18'
const CARGOWALL_REPO = 'code-cargo/cargowall'

// SHA-256 of each published binary, pinned here instead of fetched from
// checksums.txt: a digest served by the same CDN as the binary was never a
// trust boundary, while one that ships in the action source — which callers
// already pin by tag or SHA — cannot be swapped by whoever is serving the
// download. This pin is also the whole provenance story at runtime: the
// Sigstore attestation's subject IS this digest, so byte-equality with the
// pin proves the same artifact the attestation signs. check-digests.yml
// verifies the attestation and the digest match against the published
// release in CI — at pin time and continuously — which is why setup does
// not fetch attestations.sigstore.json or shell out to `gh` per job.
// Bump these with CARGOWALL_VERSION; check-digests.yml fails the build if
// they drift.
const CARGOWALL_DIGESTS = {
  amd64: '05129ac023e7257a146dd151340176bf44142148a94ca95b1dea58d522745c00',
  arm64: '3d221436917d059246e2550912d2fcb510d5b0c2a26657d2b69b4ca2fcbfa037'
} as const

type LinuxArch = keyof typeof CARGOWALL_DIGESTS

function linuxArch(): LinuxArch {
  const archRaw = os.arch()
  switch (archRaw) {
    case 'x64':
      return 'amd64'
    case 'arm64':
      return 'arm64'
    default:
      throw new Error(`Unsupported architecture: ${archRaw}`)
  }
}

const http = new HttpClient('cargowall-action')

// Backoff before each retry, so five attempts in total. #79: the old single
// 500 ms retry closed the window in ~650 ms, so one ECONNRESET from the
// release CDN took the whole job down before the firewall ever started. The
// ~10 s tail is sized to observed degradation: on 2026-08-12 a runner VM's
// resets stayed sticky past an 8 s window while sibling VMs were clean, so
// the last wait has to outlive a bad edge path, not a bad packet.
const DOWNLOAD_RETRY_DELAYS_MS = [500, 2000, 5000, 10000]

// Spread the retries of concurrently-starting jobs instead of resending them
// in lockstep: base/2 .. base*1.5.
function withJitter(baseMs: number): number {
  return Math.round(baseMs / 2 + Math.random() * baseMs)
}

// Worth another attempt. Everything else (404 on a tag that isn't published)
// is deterministic, and retrying only burns time. 403 is handled separately —
// see the token escalation below.
function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429
}

// What throttling looks like from inside a runner: a load-shed 503, or a 403
// from the anonymous rate limiter. Both are worth one authenticated re-try.
function isThrottleStatus(status: number): boolean {
  return status === 403 || status === 503
}

type AttemptResult = { ok: true } | { ok: false; reason: string; status: number; retryable: boolean }

// Download a release asset from the public GitHub CDN, streaming to disk.
//
// The first attempt is deliberately anonymous: release-asset URLs 302 to a
// pre-signed objects.githubusercontent.com URL that rejects stray auth, and
// staying anonymous keeps us off the per-repo authenticated REST budget.
//
// #79: that also puts every request on the anonymous per-source-IP budget, and
// hosted-runner egress is some of the hottest shared IP space there is. So on a
// 403/503, or once transport failures look persistent rather than incidental,
// later attempts carry `github-token` to move the github.com leg onto the
// per-repo authenticated budget. @actions/http-client drops the Authorization
// header when a redirect changes hostname, so the pre-signed leg stays
// anonymous either way.
//
// The backoff loop is hand-rolled because allowRetries/maxRetries on
// @actions/http-client only cover retryable status codes on idempotent verbs;
// a socket-level reset never reaches that path.
export async function downloadAsset(url: string, dest: string, token = ''): Promise<void> {
  const asset = url.split('/').pop() || url
  let authenticated = false

  const attempt = async (): Promise<AttemptResult> => {
    try {
      const headers = authenticated ? { authorization: `Bearer ${token}` } : undefined
      const res = await http.get(url, headers)
      const status = res.message.statusCode ?? 0
      if (status < 200 || status >= 300) {
        res.message.resume()
        return {
          ok: false,
          reason: `HTTP ${status}`,
          status,
          retryable: isRetryableStatus(status)
        }
      }
      await pipeline(res.message, createWriteStream(dest))
      return { ok: true }
    } catch (error) {
      // Connect-time failure (ECONNRESET, DNS, socket timeout) or a body that
      // died mid-stream. Both are transient often enough to be worth a retry.
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
        status: 0,
        retryable: true
      }
    }
  }

  for (let i = 0; ; i++) {
    const result = await attempt()
    if (result.ok) {
      if (i > 0) core.info(`Downloaded ${asset} on attempt ${i + 1}`)
      return
    }

    // Whatever reached disk is a truncated body — never leave it for the
    // checksum step to find.
    await fs.unlink(dest).catch(() => {})

    // Escalate once: immediately on a throttle response, or after two
    // consecutive transport failures. The latter is evidence-driven
    // (2026-08-12): the per-IP throttle surfaces as pre-HTTP resets as often
    // as 503s — one job died on five straight anonymous hang-ups while every
    // authenticated attempt that day succeeded first try. A failure with the
    // token already attached means auth isn't the lever, so let the normal
    // rules decide.
    const escalate = token !== '' && !authenticated &&
      (isThrottleStatus(result.status) || (result.retryable && i >= 1))
    if (escalate) {
      authenticated = true
      core.info(`Download of ${asset} hit ${result.reason} — retrying authenticated`)
    } else if (!result.retryable) {
      throw new Error(`Failed to download ${url}: ${result.reason}`)
    }
    if (i >= DOWNLOAD_RETRY_DELAYS_MS.length) {
      throw new Error(`Failed to download ${url} after ${i + 1} attempts: ${result.reason}`)
    }

    const delay = withJitter(DOWNLOAD_RETRY_DELAYS_MS[i])
    core.info(
      `Download of ${asset} failed (${result.reason}); ` +
      `retrying in ${delay} ms — attempt ${i + 2} of ${DOWNLOAD_RETRY_DELAYS_MS.length + 1}`
    )
    await sleep(delay)
  }
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

export async function setup(): Promise<boolean> {
  const failOnUnsupported = core.getInput('fail-on-unsupported') === 'true'
  const binaryPath = core.getInput('binary-path')
  const sourceRef = core.getInput('source-ref')

  core.startGroup('CargoWall Setup')
  core.info(actionVersionLine())

  try {
    if (binaryPath) {
      await installFromLocalPath(binaryPath)
    } else if (sourceRef) {
      await buildFromSource(sourceRef)
    } else {
      await downloadAndInstall()
    }
  } catch (error) {
    core.endGroup()
    throw error
  }

  core.endGroup()

  // Check eBPF support
  core.startGroup('eBPF Capability Check')
  const ebpfSupported = await checkEbpfSupport()
  core.endGroup()

  if (ebpfSupported) {
    core.info('eBPF support verified')
  } else {
    if (failOnUnsupported) {
      throw new Error('eBPF is not supported on this runner and fail-on-unsupported is set')
    } else {
      core.warning('eBPF may not be fully supported on this runner. Firewall functionality may be limited.')
    }
  }

  core.info('CargoWall setup complete')
  return ebpfSupported
}

async function installFromLocalPath(binaryPath: string): Promise<void> {
  core.info(`Using pre-built binary: ${binaryPath}`)

  try {
    await fs.access(binaryPath)
  } catch {
    throw new Error(`Binary not found at ${binaryPath}`)
  }

  await installBinary(binaryPath)
  await verifyInstallation()
}

/**
 * Build cargowall from source at a branch/tag of the public repo, for testing
 * unreleased changes against the full action. No checksum or provenance to
 * verify — there is no release to verify against; the trust anchor is the
 * repo itself. The generated BPF objects are committed, so a plain `go build`
 * works without clang; hosted runners have Go preinstalled and GOTOOLCHAIN
 * auto-fetches the version go.mod demands if the preinstalled one is older.
 */
export async function buildFromSource(ref: string): Promise<void> {
  core.info(`Building cargowall from source: ${CARGOWALL_REPO}@${ref}`)

  const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cargowall-src-'))
  try {
    await exec.exec('git', [
      'clone', '--depth', '1', '--branch', ref,
      `https://github.com/${CARGOWALL_REPO}.git`, srcDir,
    ])

    let sha = ''
    await exec.exec('git', ['-C', srcDir, 'rev-parse', '--short', 'HEAD'], {
      listeners: {
        stdout: (data: Buffer) => { sha += data.toString() }
      }
    })
    sha = sha.trim()
    core.info(`Building ${CARGOWALL_REPO}@${ref} (${sha})`)

    const binaryDest = path.join(srcDir, BINARY_NAME)
    // The go tool re-splits the -ldflags value on whitespace, so a stamp
    // containing a space or a quote would spill into adjacent linker flags
    // rather than fail cleanly. Refnames already forbid those characters, so
    // this only ever fires on input git would have rejected first — but the
    // stamp is user-supplied text reaching a flag parser, so it is scrubbed
    // to the characters a refname may legally contain.
    const versionStamp = `${ref}-${sha}`.replace(/[^A-Za-z0-9._/+-]/g, '_')
    // Mirror the Makefile's build target (GOOS/CGO/ldflags) so the binary
    // matches a release build, with the ref+sha as the version stamp.
    await exec.exec('go', [
      'build',
      '-ldflags', `-w -s -X main.version=${versionStamp}`,
      '-o', binaryDest,
      './cargowall.go',
    ], {
      cwd: srcDir,
      env: { ...process.env, GOOS: 'linux', CGO_ENABLED: '0' },
    })

    await exec.exec('sudo', ['mv', binaryDest, path.join(INSTALL_DIR, BINARY_NAME)])
    core.info(`Installed cargowall (${versionStamp}) to ${INSTALL_DIR}/${BINARY_NAME}`)
  } finally {
    await fs.rm(srcDir, { recursive: true, force: true }).catch(() => {})
  }

  await verifyInstallation()
}

async function downloadAndInstall(): Promise<void> {
  const arch = linuxArch()
  core.info(`Detected architecture: ${arch}`)

  const platform = os.platform()
  if (platform !== 'linux') {
    throw new Error(`CargoWall only supports Linux (detected: ${platform})`)
  }

  const repo = 'code-cargo/cargowall'
  const releaseBase = `https://github.com/${repo}/releases/download/${CARGOWALL_VERSION}`
  core.info(`CargoWall version: ${CARGOWALL_VERSION} (the cargowall binary this action pins; the two are versioned separately)`)

  const binaryAsset = `cargowall-linux-${arch}`
  core.info(`Downloading ${binaryAsset} from ${repo} release ${CARGOWALL_VERSION}`)

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cargowall-'))
  const binaryDest = path.join(tempDir, BINARY_NAME)

  // Only ever used to escalate past a throttle response — see downloadAsset.
  const token = core.getInput('github-token')

  try {
    await downloadAsset(`${releaseBase}/${binaryAsset}`, binaryDest, token)

    core.info('Verifying checksum against pinned digest...')
    const actualDigest = await sha256File(binaryDest)
    if (actualDigest !== CARGOWALL_DIGESTS[arch]) {
      throw new Error(`Checksum verification failed\nExpected: ${CARGOWALL_DIGESTS[arch]}\nActual: ${actualDigest}`)
    }
    core.info('Checksum verified')

    await installBinary(binaryDest)
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }

  await verifyInstallation()
}

async function installBinary(from: string): Promise<void> {
  await exec.exec('chmod', ['+x', from])
  await exec.exec('sudo', ['cp', from, path.join(INSTALL_DIR, BINARY_NAME)])
  core.info(`Installed cargowall to ${INSTALL_DIR}/${BINARY_NAME}`)
}

async function verifyInstallation(): Promise<void> {
  try {
    await io.which(BINARY_NAME, true)
  } catch {
    throw new Error('cargowall binary not found in PATH after installation')
  }
}

async function checkEbpfSupport(): Promise<boolean> {
  try {
    // Check kernel version
    let kernelVersion = ''
    await exec.exec('uname', ['-r'], {
      listeners: {
        stdout: (data: Buffer) => { kernelVersion += data.toString() }
      }
    })
    kernelVersion = kernelVersion.trim()
    const kernelMajor = parseInt(kernelVersion.split('.')[0], 10)
    core.info(`Kernel version: ${kernelVersion}`)

    if (kernelMajor < 5) {
      core.warning(`Kernel ${kernelVersion} may not fully support eBPF TC programs (need 5.x+)`)
      return false
    }

    // Check BPF syscall availability
    const bpftoolResult = await exec.exec('sudo', ['bpftool', 'prog', 'list'], {
      ignoreReturnCode: true,
      silent: true
    })
    if (bpftoolResult !== 0) {
      // bpftool might not be installed, check for BTF support
      try {
        await fs.access('/sys/kernel/btf/vmlinux')
        core.info('BTF support detected')
      } catch {
        // Not a hard failure
      }
    } else {
      core.info('BPF syscall available')
    }

    // Check capabilities
    let capshOutput = ''
    const capshResult = await exec.exec('sudo', ['capsh', '--print'], {
      ignoreReturnCode: true,
      silent: true,
      listeners: {
        stdout: (data: Buffer) => { capshOutput += data.toString() }
      }
    })
    if (capshResult === 0) {
      if (capshOutput.includes('cap_bpf')) {
        core.info('CAP_BPF available')
      }
      if (capshOutput.includes('cap_net_admin')) {
        core.info('CAP_NET_ADMIN available')
      }
    }

    // Try TC qdisc creation
    let defaultIface = ''
    await exec.exec('bash', ['-c', "ip route | grep default | awk '{print $5}' | head -1"], {
      listeners: {
        stdout: (data: Buffer) => { defaultIface += data.toString() }
      },
      silent: true
    })
    defaultIface = defaultIface.trim()

    if (defaultIface) {
      const tcAddResult = await exec.exec('sudo', ['tc', 'qdisc', 'add', 'dev', defaultIface, 'clsact'], {
        ignoreReturnCode: true,
        silent: true
      })
      if (tcAddResult === 0) {
        core.info('TC clsact qdisc creation successful')
        await exec.exec('sudo', ['tc', 'qdisc', 'del', 'dev', defaultIface, 'clsact'], {
          ignoreReturnCode: true,
          silent: true
        })
      } else {
        // Check if it already exists
        let tcShowOutput = ''
        await exec.exec('sudo', ['tc', 'qdisc', 'show', 'dev', defaultIface], {
          listeners: {
            stdout: (data: Buffer) => { tcShowOutput += data.toString() }
          },
          ignoreReturnCode: true,
          silent: true
        })
        if (tcShowOutput.includes('clsact')) {
          core.info('TC clsact qdisc already exists')
        } else {
          core.warning('Could not create TC clsact qdisc')
          return false
        }
      }
    }

    return true
  } catch {
    return false
  }
}
