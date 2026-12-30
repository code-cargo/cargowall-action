/**
 * The environment `cargowall start` runs with.
 *
 * cargowall binds most of its flags to `CARGOWALL_*` variables, so whatever
 * the job's environment carries would decide every setting this step's
 * inputs leave at cargowall's default: the workflow's and job's `env:`,
 * `$GITHUB_ENV` from an earlier step, the runner's own. A setting must come
 * from an input, the CodeCargo policy or cargowall's own default, never from
 * a variable the job happens to carry. So this is an allowlist, not a strip:
 * stripping by prefix would still pass what Go and its libraries read
 * (`SSL_CERT_FILE`, `SSL_CERT_DIR`, `GODEBUG`), and a job-set trust root with
 * a job-set proxy could redirect the policy fetch itself. And a job that sets
 * one of cargowall's own variables fails the step (requireNoJobConfig): none
 * would reach cargowall, and going on without it could run weaker than the
 * workflow asked for.
 *
 * The list is checked against what the pinned cargowall reads: its kong
 * `env:` tags, its `os.Getenv` calls and the variables the libraries it links
 * read. Re-derive it whenever the pin moves (CONTRIBUTING.md).
 */

/** Variables passed through from the job's environment by name. */
const JOB_VARS = [
  // Go's HTTP transport, for the policy fetch and OTLP export.
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  // OTLP log export (pkg/otlp); OTEL_EXPORTER_OTLP_* by prefix below.
  'OTEL_RESOURCE_ATTRIBUTES',
  'OTEL_SERVICE_NAME',
  // The runner's endpoints, which the GitHub auto-allow opens.
  'ACTIONS_RUNTIME_URL',
  'ACTIONS_RESULTS_URL',
  'ACTIONS_CACHE_URL',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  // How the job reaches Docker. cargowall identifies the daemon the job's
  // docker CLI uses from DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG and
  // HOME, as the CLI resolves it (pkg/podenv), reading them from the
  // environment the sudo that started it was given; and its own docker
  // probe after a restart (docker info) is that CLI, which needs the TLS
  // and API-version variables beside DOCKER_HOST to reach the same daemon.
  // No cargowall setting is bound to any of them. HOME, DOCKER_CONFIG and
  // DOCKER_CONTEXT reach only the sudo process, never cargowall's own
  // environment (SPAWN_ONLY_VARS).
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_TLS',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'DOCKER_API_VERSION',
  'HOME',
] as const

/**
 * cargowall's PATH, fixed rather than the job's. cargowall runs systemctl,
 * docker, gpasswd, visudo and resolvectl as root and finds them on it, and
 * where sudoers sets no secure_path the job's PATH would reach root,
 * $GITHUB_PATH entries the job user can write included; where sudoers does
 * set one (the hosted runners), it replaces this anyway; this is Ubuntu's
 * default secure_path. sudo is found on the job's PATH instead (io.which),
 * and through sudo cargowall itself, which setup installs in /usr/local/bin.
 */
export const CARGOWALL_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin'

/**
 * The variables of cargowall's local configuration, its LoadFromEnv: any one
 * set makes cargowall load the environment and skip --config.
 */
export const LOCAL_CONFIG_VARS = [
  'CARGOWALL_DEFAULT_ACTION',
  'CARGOWALL_ALLOWED_HOSTS',
  'CARGOWALL_ALLOWED_CIDRS',
  'CARGOWALL_BLOCKED_HOSTS',
  'CARGOWALL_BLOCKED_CIDRS',
  'CARGOWALL_SEARCH_DOMAINS',
] as const

/**
 * The variables the pinned cargowall (v2.0.0-rc.18) reads as its own
 * configuration: its kong env: tags in cmd/ and its direct reads. None
 * passes from the job, and a job that sets one fails the step. Re-derive
 * when the pin moves (CONTRIBUTING.md).
 */
export const CARGOWALL_READS = [
  'CARGOWALL_ALLOW_EXISTING_CONNECTIONS',
  'CARGOWALL_API_FAILURE_MODE',
  'CARGOWALL_API_URL',
  'CARGOWALL_AUDIT_LOG',
  'CARGOWALL_AUDIT_MODE',
  'CARGOWALL_AUTO_ALLOW_CLOUD_METADATA',
  'CARGOWALL_AUTO_ALLOW_GITHUB_HOSTS',
  'CARGOWALL_AUTO_ALLOW_GITLAB_HOSTS',
  'CARGOWALL_BPF_STATS',
  'CARGOWALL_CONFIG',
  'CARGOWALL_CONTAINER_EGRESS',
  'CARGOWALL_DNS_QUERY_FILTERING',
  'CARGOWALL_DNS_REDIRECT',
  'CARGOWALL_DNS_REDIRECT_IPTABLES',
  'CARGOWALL_DNS_UPSTREAM',
  'CARGOWALL_DOCKER_DNS_INTERCEPTION',
  'CARGOWALL_FAILURE_FILE',
  'CARGOWALL_GITHUB_ACTION',
  'CARGOWALL_GITLAB_CI',
  'CARGOWALL_INTERFACE',
  'CARGOWALL_JOB_KEY',
  'CARGOWALL_PIDFILE',
  'CARGOWALL_PREPOPULATE_DNS_CACHE',
  'CARGOWALL_READY_FILE',
  'CARGOWALL_RUNNER_WORKER_PID',
  'CARGOWALL_STEP_ATTRIBUTION',
  'CARGOWALL_STEP_ORDINAL_BASE',
  'CARGOWALL_SUDO_ALLOW_COMMANDS',
  'CARGOWALL_SUDO_LOCKDOWN',
  'CARGOWALL_SUDO_LOCKDOWN_USER',
  'CARGOWALL_TLS_SNI',
  'CODECARGO_AUTH_TOKEN',
  // Read directly, not through a flag.
  'CARGOWALL_CLOUD_PROVIDER',
  'CARGOWALL_AZURE_INFRA_HOSTS',
  'CARGOWALL_GITHUB_SERVICE_HOSTS',
  'CARGOWALL_GITLAB_SERVICE_HOSTS',
  ...LOCAL_CONFIG_VARS,
] as const

/**
 * The trust-store variables Go reads: never passed, since a job-set trust
 * root beside a kept proxy could redirect the policy fetch. A job that sets
 * one is told by name, because behind a TLS-intercepting proxy the fetch
 * then fails, and under the default api-failure-mode the run is audited.
 */
const TRUST_STORE_VARS = ['SSL_CERT_FILE', 'SSL_CERT_DIR'] as const

const JOB_PREFIXES = ['OTEL_EXPORTER_OTLP_'] as const


export interface CargowallSettings {
  configFile: string | null
  allowedHosts: string
  allowedCidrs: string
  searchDomains: string
  githubServiceHosts: string
  azureInfraHosts: string
  /** The cloud-provider input as hostInputs returns it: '' leaves the detection to cargowall. */
  cloudProvider: string
  /** The CodeCargo API token for the policy fetch; null when cargowall will make none. */
  apiToken: string | null
}

export interface CargowallEnv {
  /** The spawn's environment: the sudo process's, which cargowall reads the job's Docker setup from. */
  env: NodeJS.ProcessEnv
  /** cargowall's own environment, the names to carry through sudo --preserve-env. */
  preserved: NodeJS.ProcessEnv
  /** The trust-store variables the job set, which don't reach cargowall. */
  trustStore: string[]
}

export function cargowallEnv(job: NodeJS.ProcessEnv, settings: CargowallSettings): CargowallEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(job)) {
    if (value === undefined) continue
    if ((JOB_VARS as readonly string[]).includes(name) || JOB_PREFIXES.some(p => name.startsWith(p))) {
      env[name] = value
    }
  }

  // The action's own settings. Always set: requireNonEmptyHostList
  // guarantees the host lists are non-empty, and omitting them would hand
  // cargowall its narrower built-in defaults unannounced.
  env.CARGOWALL_GITHUB_SERVICE_HOSTS = settings.githubServiceHosts
  env.CARGOWALL_AZURE_INFRA_HOSTS = settings.azureInfraHosts
  // cargowall reads this one directly: it has no flag.
  if (settings.cloudProvider) env.CARGOWALL_CLOUD_PROVIDER = settings.cloudProvider
  // The policy fetch's token reaches cargowall here, never as an argument.
  if (settings.apiToken) env.CODECARGO_AUTH_TOKEN = settings.apiToken
  Object.assign(env, localConfigEnv(settings))

  env.PATH = CARGOWALL_PATH
  setDefaultCertPath(env)
  const trustStore = TRUST_STORE_VARS.filter(name => isSet(job[name]))
  return { env, preserved: preservedEnv(env), trustStore }
}

/**
 * A blank value configures nothing (cargowall treats one as unset, and an
 * unset `vars.X` arrives as one), so it is neither a setting nor a reason
 * to warn.
 */
function isSet(value: string | undefined): boolean {
  return (value ?? '').trim() !== ''
}

/**
 * The variables the job set that cargowall would have read as its
 * configuration (CARGOWALL_READS), by name, sorted.
 */
export function jobConfigVars(job: NodeJS.ProcessEnv): string[] {
  return (CARGOWALL_READS as readonly string[]).filter(name => isSet(job[name])).sort()
}

/**
 * Fails the step when the job's environment carries one of cargowall's own
 * configuration variables. None would reach cargowall, and a step that went
 * on without it could run weaker than the workflow asked for (a lockdown, a
 * deny list, a stricter mode) and look the same. Called first in start(),
 * before DNS is repointed or anything is spawned. The message names the
 * variables, never their values.
 */
export function requireNoJobConfig(job: NodeJS.ProcessEnv): void {
  const names = jobConfigVars(job)
  if (names.length === 0) return
  throw new Error(
    `CargoWall is not configured from the job's environment, and the job sets ${names.join(', ')}. ` +
      `Nothing was started. Remove ${names.length === 1 ? 'it' : 'them'} (from the workflow's, job's or step's ` +
      "env:, $GITHUB_ENV or the runner's own environment), and set what you need through this step's inputs, " +
      'its config-file or the CodeCargo policy.'
  )
}

const CLOUD_PROVIDERS = ['aws', 'azure', 'gcp'] as const

/**
 * The inputs for what cargowall can't always work out about its host, as the
 * flags to add and the cloud provider for cargowallEnv. Checked here, before
 * DNS is repointed: cargowall ignores a cloud provider it doesn't know
 * without a word, and a flag it can't parse stops it before it has written
 * any sentinel.
 */
export function hostInputs(raw: { bpfStats: string; cloudProvider: string; iface: string }): {
  args: string[]
  cloudProvider: string
} {
  const args: string[] = []
  if (raw.bpfStats === 'true') args.push('--bpf-stats')
  const iface = raw.iface.trim()
  if (iface !== '') {
    // A Linux interface name: at most 15 characters, no slash, no whitespace.
    if (!/^[^\s/]{1,15}$/.test(iface) || iface === '.' || iface === '..') {
      throw new Error(`Invalid "interface" value "${raw.iface}" — expected a network interface name, such as "eth0".`)
    }
    args.push(`--interface=${iface}`)
  }
  const cloudProvider = raw.cloudProvider.trim().toLowerCase()
  if (cloudProvider !== '' && !(CLOUD_PROVIDERS as readonly string[]).includes(cloudProvider)) {
    throw new Error(
      `Invalid "cloud-provider" value "${raw.cloudProvider}" — expected ${CLOUD_PROVIDERS.map(v => `"${v}"`).join(', ')}.`
    )
  }
  return { args, cloudProvider }
}

/**
 * The variables of cargowall's local configuration (LOCAL_CONFIG_VARS). With
 * a config file, none: any one set
 * makes cargowall load the environment and skip the file. Without one, the
 * inputs, with deny as the default action. The job's own are never among
 * them.
 */
function localConfigEnv(settings: CargowallSettings): NodeJS.ProcessEnv {
  if (settings.configFile) return {}
  const env: NodeJS.ProcessEnv = { CARGOWALL_DEFAULT_ACTION: 'deny' }
  if (settings.allowedHosts) env.CARGOWALL_ALLOWED_HOSTS = settings.allowedHosts
  if (settings.allowedCidrs) env.CARGOWALL_ALLOWED_CIDRS = settings.allowedCidrs
  if (settings.searchDomains) env.CARGOWALL_SEARCH_DOMAINS = settings.searchDomains
  return env
}

/**
 * The one warning naming the trust-store variables cargowall doesn't get,
 * only where cargowall will make a TLS connection they could matter to: a
 * policy fetch (fetchPosture, the api-failure-mode that then applies) or an
 * OTLP export.
 */
export function trustStoreWarning(trustStore: string[], fetchPosture: string | null, env: NodeJS.ProcessEnv): string | null {
  const otlp = Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT)
  if (trustStore.length === 0 || (fetchPosture === null && !otlp)) return null
  const consequence =
    fetchPosture === 'audit' ? 'the policy fetch fails and the run is audited instead of enforced'
    : fetchPosture === 'fail' ? 'the policy fetch fails and the run is locked down'
    : fetchPosture !== null ? "the policy fetch fails and this step's own configuration applies"
    : 'OTLP export fails'
  return (
    `CargoWall doesn't pass ${trustStore.join(', ')} to cargowall: a private CA it needs, for a ` +
    `TLS-intercepting proxy say, must be in the system trust store, or ${consequence}.`
  )
}

/**
 * The variables only the sudo process needs in its environment, never
 * cargowall's own. cargowall reads the job's Docker setup from the
 * environment its sudo was given (pkg/podenv dockerEnv, under SUDO_UID), so
 * these stay in the spawn env; but in cargowall's own they would choose the
 * docker CLI config, and with it the plugins, root's `docker info` loads.
 */
const SPAWN_ONLY_VARS = ['HOME', 'DOCKER_CONFIG', 'DOCKER_CONTEXT'] as const

/**
 * The names to carry into cargowall itself, through sudo --preserve-env,
 * which preserves each from the spawn's environment: so anything added here
 * must be in that environment too.
 */
function preservedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env }
  for (const name of SPAWN_ONLY_VARS) delete out[name]
  return out
}

/**
 * Without HOME and DOCKER_CONFIG, root's docker CLI would look for TLS client
 * certificates in /root/.docker, so where TLS is on and DOCKER_CERT_PATH
 * isn't set, it is set, in the spawn's environment, to the job's default:
 * $DOCKER_CONFIG, or $HOME/.docker. That is where the job's own CLI looks, so
 * pkg/podenv, reading the sudo process's environment, sees nothing new.
 */
function setDefaultCertPath(env: NodeJS.ProcessEnv): void {
  const blank = (v: string | undefined) => (v ?? '').trim() === ''
  if ((blank(env.DOCKER_TLS_VERIFY) && blank(env.DOCKER_TLS)) || !blank(env.DOCKER_CERT_PATH)) return
  const certs = !blank(env.DOCKER_CONFIG) ? env.DOCKER_CONFIG : !blank(env.HOME) ? `${env.HOME}/.docker` : undefined
  if (certs) env.DOCKER_CERT_PATH = certs
}
