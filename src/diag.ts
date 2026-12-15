import { promises as fs } from 'fs'
import * as path from 'path'
import type { StepEntry } from './summary'

/**
 * Step names without `actions: read`: the runner's Worker log in _diag writes
 * a `Processing step: DisplayName='<name>'` trace line as each step starts,
 * prefixed with a second-precision UTC timestamp. That is exactly the shape
 * `cargowall summary --steps` needs — its causal ordinal→step resolution
 * matches its own eBPF step-boundary events against step start times with a
 * monotonic cursor, so second precision suffices and steps that started
 * before cargowall attached simply never win a match. The log is an ordinary
 * append-only file that survives the whole job, so one read at post time is
 * enough — no watcher process, no blocks-dir polling.
 */

/**
 * Find the runner's _diag directory. Returns the path or null if not found.
 *
 * _diag is a sibling of bin under the runner's install root, so the process
 * that owns this job names it: the action's node descends from
 * Runner.Worker, whose /proc/<pid>/exe is <root>/bin/Runner.Worker. That
 * holds wherever the runner is installed — hosted
 * /home/runner/actions-runner/cached/<version>, ARC /home/runner, a
 * self-hosted root anywhere — which the fixed candidate list does not (ARC
 * runs fell through it and posted `--steps []`, every ordinal unnamed).
 *
 * The known layouts are the fallback for when /proc cannot name a root at
 * all: a container job, whose worker runs on the host. They stay a separate
 * search rather than candidates appended to this one so the derived path
 * and the guesses cannot be reordered into each other by accident.
 *
 * startPid is where the walk begins; the default is this process, which is
 * the only thing production ever wants.
 */
export async function findDiagDir(startPid: number = process.pid): Promise<string | null> {
  const root = await findRunnerRootFromAncestry(startPid)
  if (root) {
    const diag = path.join(root, '_diag')
    try {
      await fs.access(diag)
      return diag
    } catch { /* runner root without a _diag — try the known layouts */ }
  }
  return findDiagDirFromKnownLayouts()
}

/**
 * The fixed GitHub-hosted and ARC install locations, for when the ancestry
 * walk comes up empty (a container job, where the worker runs on the host,
 * or a /proc this process cannot read). The versioned path
 * (e.g. cached/2.333.1/_diag) takes priority — some runner images have a
 * cached/_diag without logs.
 */
async function findDiagDirFromKnownLayouts(): Promise<string | null> {
  const candidates = [
    ...(await findVersionedDiagDirs()),
    '/home/runner/actions-runner/cached/_diag',
    '/home/runner/actions-runner/_diag',
    '/home/runner/_diag',
  ]

  for (const candidate of candidates) {
    try {
      await fs.access(candidate)
      return candidate
    } catch { /* continue */ }
  }

  // Fallback: scan /home/runner/actions-runner/*/
  try {
    const entries = await fs.readdir('/home/runner/actions-runner', { withFileTypes: true })
    for (const e of entries.filter(e => e.isDirectory())) {
      const candidate = path.join('/home/runner/actions-runner', e.name, '_diag')
      try {
        await fs.access(candidate)
        return candidate
      } catch { /* continue */ }
    }
  } catch { /* continue */ }

  return null
}

/**
 * Walk the parent chain from startPid for the runner that owns this job and
 * return its install root, or null when no ancestor is one: a container job
 * (the worker lives on the host), or a /proc that cannot be read at all.
 *
 * The match is the exe path, not the process name — the install root is
 * what /proc/<pid>/exe carries, while comm is a truncated 16-byte label
 * that cannot produce one. Reading it needs PTRACE_MODE_READ_FSCREDS,
 * which the runner chain satisfies (worker, shell and node are all the
 * same uid; Yama's ptrace_scope only gates PTRACE_MODE_ATTACH), but an
 * ancestor under another uid — pid 1, a supervisor — denies it, and a pid
 * can exit mid-walk. So an unreadable exe means "not this pid" and the
 * walk continues rather than abandoning a root still above it.
 */
export async function findRunnerRootFromAncestry(startPid: number = process.pid): Promise<string | null> {
  let pid = startPid
  for (let hop = 0; hop < 64 && pid > 1; hop++) {
    try {
      const root = runnerRootFromExe(await fs.readlink(`/proc/${pid}/exe`))
      if (root) return root
    } catch { /* unreadable exe — keep walking */ }

    let stat: string
    try {
      stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8')
    } catch {
      return null
    }
    const ppid = parsePpid(stat)
    if (ppid === null) return null
    pid = ppid
  }
  return null
}

/**
 * `<root>/bin/Runner.Worker` → `<root>`, and null for anything that is not
 * a runner binary in a bin directory — the check that keeps a process which
 * merely looks like the runner from yielding a made-up root. /proc paths are
 * Linux, so they are parsed as posix wherever the tests run.
 */
export function runnerRootFromExe(exe: string): string | null {
  const cleaned = exe.replace(/ \(deleted\)$/, '')
  const base = path.posix.basename(cleaned)
  if (base !== 'Runner.Worker' && base !== 'Runner.Listener') return null
  const bin = path.posix.dirname(cleaned)
  if (path.posix.basename(bin) !== 'bin') return null
  return path.posix.dirname(bin)
}

/**
 * Parent pid from /proc/<pid>/stat. The comm field is parenthesised and may
 * itself contain spaces or parentheses, so parse from the last ')': state
 * is the field after it, ppid the one after that.
 */
export function parsePpid(stat: string): number | null {
  const end = stat.lastIndexOf(')')
  if (end < 0) return null
  const fields = stat.slice(end + 1).trim().split(/\s+/)
  const ppid = Number(fields[1])
  return Number.isInteger(ppid) ? ppid : null
}

/**
 * Find versioned _diag directories like /home/runner/actions-runner/cached/2.333.1/_diag.
 */
async function findVersionedDiagDirs(): Promise<string[]> {
  const results: string[] = []
  try {
    const entries = await fs.readdir('/home/runner/actions-runner/cached', { withFileTypes: true })
    for (const e of entries.filter(e => e.isDirectory() && /^\d/.test(e.name))) {
      results.push(path.join('/home/runner/actions-runner/cached', e.name, '_diag'))
    }
  } catch { /* continue */ }
  return results
}

// One Worker trace line per step the runner takes up, run or skipped, e.g.:
//   [2026-08-06 18:23:46Z INFO StepsRunner] Processing step: DisplayName='Run tests', ...
// The prefix is the runner's Tracing format: [<UTC "u" timestamp> <level> <source>].
const STEP_LINE_REGEX =
  /^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)Z [^\]]*\].*?Processing step: DisplayName='([^']+)'/
const STEP_NAME_REGEX = /Processing step: DisplayName='([^']+)'/
const TRACE_LINE_REGEX = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?Z [^\]]*\]/
// The trace line a step whose if: is false gets after its Processing line.
// It must be StepsRunner's: a composite's handler writes the same message,
// under its own source, for an inner step it skips, inside a step that ran.
const SKIPPED = 'StepsRunner] Skipping step due to condition evaluation.'
// Each step that ran gets one of these when it finishes, its JSON indented
// over the lines that follow, e.g. for a main step:
//   [2026-11-06 20:20:04Z INFO ExecutionContext] Publish step telemetry for current step {
//     "action": "sh",
//     "stage": "Main",
//     "stepContextName": "build",
//     ...
//   }.
// A composite's inner steps get one each first, with isEmbedded set.
const TELEMETRY = 'Publish step telemetry for current step'

type Telemetry = {
  stage?: string
  stepContextName?: string
  hasPreStep?: boolean
  hasPostStep?: boolean
  isEmbedded?: boolean
}
type Taken = StepEntry & { skipped?: boolean; telemetry?: Telemetry }

/** The JSON in a telemetry record and its continuation lines, or null. */
function telemetryOf(lines: string[]): Telemetry | null {
  const body = lines.join('\n')
  const a = body.indexOf('{')
  const b = body.lastIndexOf('}')
  if (a < 0 || b < a) return null
  try {
    return JSON.parse(body.slice(a, b + 1)) as Telemetry
  } catch {
    return null
  }
}

/**
 * Parse Worker log content into the steps that ran, in execution order, with
 * RFC3339 start times taken from each Processing line's timestamp prefix. A
 * line whose prefix doesn't parse still contributes its name (null
 * started_at — the binary just can't match a boundary to it by time) rather
 * than shifting every later step's position. Each step's completed_at is
 * chained from the next step's start, mirroring what the GitHub API reports.
 *
 * A step skipped by its if: is left out: it never ran, and listed with a
 * start time it would take the next step's processes for itself.
 *
 * context_name, the GITHUB_ACTION a step's processes carry, comes from the
 * step's telemetry: a main step's records it. A post step's doesn't, but
 * it carries its main step's GITHUB_ACTION, and the runner names it
 * "Post <main step's name>": it takes the context name of the main step of
 * that name whose telemetry says it has a post step. Post steps run in the
 * reverse of their main steps' order, so of several such, each takes the
 * latest one not yet taken. The post step running now, whose telemetry
 * isn't written yet, is matched by name the same way, and so is a post
 * step skipped by its post-if, so that it takes its own main step before
 * it is left out. Every main step runs before any post step, so a step
 * with no telemetry is taken for one only after the last step whose
 * telemetry says Main: before that, a step named "Post ..." is a main
 * step whose own telemetry is missing.
 *
 * A pre step carries its main step's GITHUB_ACTION too, and the runner
 * names it "Pre <main step's name>". When cargowall starts from its main
 * step, pre steps get no context name: they all ran before it. When it
 * starts from its own pre step (ownStep is then its step's context name),
 * the pre steps after that one ran behind it, and each takes the context
 * name of the main step of its name whose telemetry says it has a pre
 * step. Pre steps run in their main steps' order, so of several such,
 * each takes the earliest not yet taken. Cargowall's own pre step and
 * the ones before it still get none: nothing of theirs was seen, and a
 * context name there would take their main steps' processes for the pre
 * step's.
 *
 * A main step that never ran, skipped by its if: or failed on it, has no
 * telemetry: it has no context name to give, and doesn't say whether it
 * has a pre step. Every step with a pre step has it in the log, run or
 * skipped, so the count tells. As many pre steps of a name as main steps
 * that say they have one: those are their main steps. As many as those
 * and the ones that never ran together: each of these has one too, and
 * keeps its place in the order, so that its pre step goes unnamed rather
 * than take a later step's name. Any other count doesn't say which, and
 * no pre step of that name is named.
 *
 * Telemetry is the latest Processing line's, which holds while steps run
 * one at a time. A step run in the background would finish after later
 * steps started, and its telemetry would go to whichever step is latest.
 */
export function parseWorkerSteps(content: string, ownStep?: string): StepEntry[] {
  const taken: Taken[] = []
  let telemetry: string[] | null = null
  const endTelemetry = (): void => {
    const t = telemetry && telemetryOf(telemetry)
    const cur = taken[taken.length - 1]
    if (t && cur && !t.isEmbedded) cur.telemetry = t
    telemetry = null
  }
  for (const line of content.split('\n')) {
    if (telemetry && !TRACE_LINE_REGEX.test(line) && !STEP_NAME_REGEX.test(line)) {
      telemetry.push(line)
      continue
    }
    endTelemetry()
    const m = line.match(STEP_LINE_REGEX)
    if (m) {
      taken.push({ name: m[3], started_at: `${m[1]}T${m[2]}Z`, completed_at: null })
      continue
    }
    const nameOnly = line.match(STEP_NAME_REGEX)
    if (nameOnly) {
      taken.push({ name: nameOnly[1], started_at: null, completed_at: null })
      continue
    }
    if (line.includes(SKIPPED) && taken.length > 0) {
      taken[taken.length - 1].skipped = true
    } else if (line.includes(TELEMETRY)) {
      telemetry = [line]
    }
  }
  endTelemetry()

  let lastMain = -1
  taken.forEach((s, i) => {
    if (s.telemetry?.stage === 'Main') lastMain = i
  })
  const claimed = new Set<Taken>()
  taken.forEach((s, i) => {
    const stage = s.telemetry?.stage
    if (stage === 'Main' && s.telemetry?.stepContextName) {
      s.context_name = s.telemetry.stepContextName
    } else if ((stage === 'Post' || (!s.telemetry && i > lastMain)) && s.name.startsWith('Post ')) {
      const main = taken
        .filter(m => m.name === s.name.slice('Post '.length) && m.telemetry?.hasPostStep && m.context_name && !claimed.has(m))
        .pop()
      if (main) {
        claimed.add(main)
        s.context_name = main.context_name
      }
    }
  })

  if (ownStep) {
    const firstMain = taken.findIndex(s => s.telemetry?.stage === 'Main')
    const pres = taken.filter(
      (s, i) => (s.telemetry?.stage === 'Pre' || (!s.telemetry && i < firstMain)) && s.name.startsWith('Pre ')
    )
    const neverRan = taken.filter(
      (s, i) => !s.telemetry && !pres.includes(s) && !(i > lastMain && s.name.startsWith('Post '))
    )
    const mainsOf = (pre: Taken): Taken[] => {
      const named = taken.filter(m => m.name === pre.name.slice('Pre '.length))
      const count = pres.filter(p => p.name === pre.name).length
      const sure = named.filter(m => m.telemetry?.stage === 'Main' && m.telemetry.hasPreStep)
      if (count === sure.length) return sure
      const all = named.filter(m => sure.includes(m) || neverRan.includes(m))
      return count === all.length ? all : []
    }
    const own = taken.find(m => m.telemetry?.stage === 'Main' && m.context_name === ownStep)
    const taking = new Set<Taken>()
    let behind = false
    for (const pre of pres) {
      const main = mainsOf(pre).find(m => !taking.has(m))
      if (!main) continue
      taking.add(main)
      if (behind && main.context_name) pre.context_name = main.context_name
      if (main === own) behind = true
    }
  }

  const ran = taken.filter(s => !s.skipped)
  const steps: StepEntry[] = ran.map(s => {
    const step: StepEntry = { name: s.name, started_at: s.started_at, completed_at: null }
    if (s.context_name) step.context_name = s.context_name
    return step
  })
  for (let i = 0; i + 1 < steps.length; i++) {
    steps[i].completed_at = steps[i + 1].started_at
  }
  return steps
}

/**
 * Read the latest Worker log in diagDir and parse its executed steps. ownStep
 * is this step's context name when cargowall started from its pre step.
 */
export async function readWorkerSteps(diagDir: string, ownStep?: string): Promise<StepEntry[]> {
  const files = await fs.readdir(diagDir)
  const workerLogs = files.filter(f => f.startsWith('Worker_')).sort()
  if (workerLogs.length === 0) return []

  const content = await fs.readFile(
    path.join(diagDir, workerLogs[workerLogs.length - 1]),
    'utf8'
  )
  return parseWorkerSteps(content, ownStep)
}
