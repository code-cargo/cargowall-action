import * as core from '@actions/core'
import { changedInputs, inputDigests, type Phase, PRE_INPUTS, PRE_RESULT, STARTED_IN_PRE, startPhase } from './phase'
import { setup } from './setup'
import { start } from './start'

type StartResult = { supported: boolean; pid: number | null }

async function startCargowall(): Promise<StartResult> {
  if (!(await setup())) {
    core.setOutput('supported', 'false')
    core.saveState('cargowall-skipped', 'true')
    return { supported: false, pid: null }
  }
  return start()
}

/**
 * The main step of a job whose pre step was to start cargowall. It starts
 * nothing: other actions' pre steps have run by now, so a start here would
 * not be the one the job asked for. It fails unless the pre step's start
 * completed, and unless the inputs still read as they did then. The runner
 * evaluates them before any step has run for the pre step, and a value that
 * comes from an earlier step or from the checked-out repository is empty or
 * missing that early, so cargowall would be running with something other
 * than what the workflow says. It then sets the step's outputs, which the
 * runner keeps only from a main step.
 */
function confirmPreStart(): void {
  const saved = core.getState(PRE_RESULT)
  if (saved === '' && core.getState(STARTED_IN_PRE) === 'true') {
    throw new Error(
      "CargoWall's start failed in this step's pre step, whose log says why, and it is not started again " +
        "now: other actions' pre steps have already run."
    )
  }
  if (saved === '') {
    throw new Error(
      'CargoWall did not start in its pre step, and is not started now: "start-phase: pre" asks for it to be ' +
        "running before other actions' pre steps, and those have already run. The runner runs a pre step only " +
        'for an action referenced as owner/repo@ref, not by a local path, and "start-phase" has to read "pre" ' +
        "before any step has run, which a value taken from an earlier step doesn't."
    )
  }
  const changed = changedInputs(
    JSON.parse(core.getState(PRE_INPUTS) || '{}') as Record<string, string>,
    inputDigests(process.env)
  )
  if (changed.length > 0) {
    throw new Error(
      `CargoWall started in its pre step with other values for ${changed.join(', ')} than this step has now. ` +
        'With "start-phase: pre" the inputs are read before any step has run, so they cannot depend on an ' +
        'earlier step or on files from checkout. CargoWall is still running with what it started with.'
    )
  }
  const result = JSON.parse(saved) as StartResult
  core.setOutput('supported', String(result.supported))
  if (result.pid !== null) core.setOutput('pid', result.pid)
  core.info(
    result.supported
      ? `CargoWall has been running since this step's pre step (pid ${result.pid}).`
      : "CargoWall is not running: this step's pre step found it can't run here."
  )
}

export async function run(phase: Phase): Promise<void> {
  try {
    const wanted = startPhase(core.getInput('start-phase'))
    if (phase === 'pre') {
      if (wanted === 'main') return
      core.saveState(STARTED_IN_PRE, 'true')
      core.saveState(PRE_INPUTS, JSON.stringify(inputDigests(process.env)))
      core.saveState(PRE_RESULT, JSON.stringify(await startCargowall()))
      return
    }
    // A pre step that started is never followed by a second start, whatever
    // "start-phase" reads now: the comparison of inputs names it if it changed.
    if (wanted === 'pre' || core.getState(STARTED_IN_PRE) === 'true') {
      confirmPreStart()
      return
    }
    await startCargowall()
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error))
  }
}
