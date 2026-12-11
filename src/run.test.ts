import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const state = new Map<string, string>()

vi.mock('@actions/core', () => ({
  getInput: vi.fn((name: string) => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim()),
  getState: vi.fn((name: string) => state.get(name) ?? ''),
  saveState: vi.fn((name: string, value: string) => void state.set(name, value)),
  setOutput: vi.fn(),
  setFailed: vi.fn(),
  info: vi.fn(),
}))
vi.mock('./setup', () => ({ setup: vi.fn() }))
vi.mock('./start', () => ({ start: vi.fn() }))

import * as core from '@actions/core'
import { run } from './run'
import { setup } from './setup'
import { start } from './start'

const INPUTS = ['INPUT_START-PHASE', 'INPUT_MODE', 'INPUT_ALLOWED-HOSTS', 'INPUT_AUDIT-SUMMARY']

function failure(): string {
  return String(vi.mocked(core.setFailed).mock.calls[0]?.[0] ?? '')
}

beforeEach(() => {
  vi.clearAllMocks()
  state.clear()
  for (const name of INPUTS) delete process.env[name]
  vi.mocked(setup).mockResolvedValue(true)
  vi.mocked(start).mockResolvedValue({ supported: true, pid: 123 })
})

afterEach(() => {
  for (const name of INPUTS) delete process.env[name]
})

describe('main step, starting cargowall itself', () => {
  it('reports supported=false and skips start when eBPF is unsupported', async () => {
    vi.mocked(setup).mockResolvedValue(false)

    await run('main')

    // Without this, `supported` is the empty string on exactly the runner where a
    // workflow would branch on it — see the else-branch of `steps.<id>.outputs.supported`.
    expect(core.setOutput).toHaveBeenCalledWith('supported', 'false')
    expect(core.saveState).toHaveBeenCalledWith('cargowall-skipped', 'true')
    expect(start).not.toHaveBeenCalled()
  })

  it('starts cargowall when eBPF is supported', async () => {
    await run('main')

    expect(start).toHaveBeenCalledTimes(1)
    // start() owns the success outputs; the step must not pre-empt them with 'false'.
    expect(core.setOutput).not.toHaveBeenCalledWith('supported', 'false')
    expect(core.saveState).not.toHaveBeenCalledWith('cargowall-skipped', 'true')
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('fails the step when setup throws', async () => {
    vi.mocked(setup).mockRejectedValue(new Error('kernel too old'))

    await run('main')

    expect(core.setFailed).toHaveBeenCalledWith('kernel too old')
  })

  it('starts for an explicit start-phase: main too', async () => {
    process.env['INPUT_START-PHASE'] = 'main'

    await run('main')

    expect(start).toHaveBeenCalledTimes(1)
  })
})

describe('pre step', () => {
  it('does nothing unless asked to start: no download, no start, no state, no failure', async () => {
    for (const phase of [undefined, 'main']) {
      if (phase) process.env['INPUT_START-PHASE'] = phase

      await run('pre')
    }

    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(core.saveState).not.toHaveBeenCalled()
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('starts cargowall under start-phase: pre, and leaves the main step what it came to', async () => {
    process.env['INPUT_START-PHASE'] = 'pre'

    await run('pre')

    expect(setup).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledTimes(1)
    expect(state.get('cargowall-started-in-pre')).toBe('true')
    expect(JSON.parse(state.get('cargowall-pre-start') ?? '')).toEqual({ supported: true, pid: 123 })
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('leaves an unsupported runner as its result', async () => {
    process.env['INPUT_START-PHASE'] = 'pre'
    vi.mocked(setup).mockResolvedValue(false)

    await run('pre')

    expect(start).not.toHaveBeenCalled()
    expect(JSON.parse(state.get('cargowall-pre-start') ?? '')).toEqual({ supported: false, pid: null })
    expect(state.get('cargowall-skipped')).toBe('true')
  })

  it('fails, with no result for the main step to take as a start, when the start fails', async () => {
    process.env['INPUT_START-PHASE'] = 'pre'
    vi.mocked(start).mockRejectedValue(new Error('CargoWall refused --tls-sni'))

    await run('pre')

    expect(core.setFailed).toHaveBeenCalledWith('CargoWall refused --tls-sni')
    expect(state.has('cargowall-pre-start')).toBe(false)
  })

  it('fails on a start-phase it does not know, and starts nothing', async () => {
    process.env['INPUT_START-PHASE'] = 'per'

    await run('pre')

    expect(failure()).toContain('Invalid "start-phase" value "per"')
    expect(setup).not.toHaveBeenCalled()
  })
})

describe('main step, after a start in the pre step', () => {
  beforeEach(async () => {
    process.env['INPUT_START-PHASE'] = 'pre'
    process.env.INPUT_MODE = 'audit'
    await run('pre')
    vi.clearAllMocks()
  })

  it('starts nothing again, and sets the outputs the runner drops from a pre step', async () => {
    await run('main')

    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('supported', 'true')
    expect(core.setOutput).toHaveBeenCalledWith('pid', 123)
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('reports an unsupported runner, with no pid', async () => {
    state.set('cargowall-pre-start', JSON.stringify({ supported: false, pid: null }))

    await run('main')

    expect(core.setOutput).toHaveBeenCalledWith('supported', 'false')
    expect(core.setOutput).not.toHaveBeenCalledWith('pid', expect.anything())
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('fails when an input reads differently than it did in the pre step', async () => {
    process.env.INPUT_MODE = 'enforce'
    process.env['INPUT_ALLOWED-HOSTS'] = 'registry.npmjs.org'

    await run('main')

    expect(failure()).toContain('other values for allowed-hosts, mode than this step has now')
    expect(start).not.toHaveBeenCalled()
    expect(core.setOutput).not.toHaveBeenCalled()
  })

  it('does not hold the post step’s own input to the pre step’s', async () => {
    process.env['INPUT_AUDIT-SUMMARY'] = 'false'

    await run('main')

    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('never starts a second cargowall when start-phase no longer reads pre', async () => {
    process.env['INPUT_START-PHASE'] = 'main'

    await run('main')

    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(failure()).toContain('other values for start-phase')
  })
})

describe('main step, when the pre step did not start', () => {
  it('fails under start-phase: pre instead of starting late', async () => {
    process.env['INPUT_START-PHASE'] = 'pre'

    await run('main')

    expect(failure()).toContain('CargoWall did not start in its pre step, and is not started now')
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('fails after a pre step whose start failed, and does not try again', async () => {
    process.env['INPUT_START-PHASE'] = 'pre'
    vi.mocked(start).mockRejectedValue(new Error('boom'))
    await run('pre')
    vi.clearAllMocks()

    await run('main')

    expect(failure()).toContain("CargoWall's start failed in this step's pre step")
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })
})
