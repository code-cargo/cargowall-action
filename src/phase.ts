import { createHash } from 'crypto'

/**
 * The action has two places it can start cargowall from: its main step, where
 * it has always started, and its pre step, which the runner runs before any
 * step's main, in step order. Other actions' pre steps run then too, so a
 * cargowall started from its main step never sees them. `start-phase: pre`
 * starts it from the pre step instead, ahead of the pre steps of the actions
 * listed after it.
 *
 * The runner gives every job that uses the action the pre step, whatever the
 * input says: it cannot make one depend on an action's own input. So the pre
 * step does nothing unless asked to start.
 */
export type Phase = 'pre' | 'main'

/**
 * State the pre step leaves for the main step and the post step: what its
 * start came to, the inputs it started with, and that it was the one that
 * started. State is per step and shared by its pre, main and post.
 */
export const PRE_RESULT = 'cargowall-pre-start'
export const PRE_INPUTS = 'cargowall-pre-inputs'
export const STARTED_IN_PRE = 'cargowall-started-in-pre'

/**
 * Inputs the main step doesn't hold to what the pre step saw: neither changes
 * what cargowall was started with. `audit-summary` is read by the post step
 * alone. `github-token` only authenticates a retry of the binary download,
 * and nothing derived from a token belongs in saved state.
 */
const UNCOMPARED = new Set(['audit-summary', 'github-token'])

export function startPhase(raw: string): Phase {
  const value = raw.trim()
  if (value === '' || value === 'main') return 'main'
  if (value === 'pre') return 'pre'
  throw new Error(`Invalid "start-phase" value "${raw}" — expected "main" or "pre".`)
}

/**
 * A short digest of each input that has a value, by its name as the workflow
 * writes it. The runner hands a step its inputs as INPUT_<NAME> variables,
 * evaluated afresh for each of the step's phases.
 */
export function inputDigests(env: NodeJS.ProcessEnv): Record<string, string> {
  const digests: Record<string, string> = {}
  for (const [key, raw] of Object.entries(env)) {
    if (!key.startsWith('INPUT_')) continue
    const name = key.slice('INPUT_'.length).toLowerCase()
    const value = (raw ?? '').trim()
    if (value === '' || UNCOMPARED.has(name)) continue
    digests[name] = createHash('sha256').update(value).digest('hex').slice(0, 16)
  }
  return digests
}

/** The inputs whose values differ between two phases, an unset one counting as empty. */
export function changedInputs(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(name => before[name] !== after[name])
    .sort()
}
