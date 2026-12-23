import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * Covers generateSummary's three-way outcome split around the actual
 * `cargowall summary` invocation:
 *
 *   exit 0, rendering off        → done; nothing written, no fallback
 *   exit 0, markdown produced    → written to the workflow summary
 *   exit != 0, or exit 0 with
 *   EMPTY stdout while rendering → warn + basic `--steps []` fallback
 *
 * The empty-stdout-on-success case is the regression surface: it is reachable
 * via the zero-event push shape and was once mislabelled "rendering disabled"
 * while silently dropping the fallback.
 *
 * Lives in its own file because it mocks the whole module graph, while
 * summary.test.ts keeps its mocks minimal for the pure helpers.
 */

vi.mock('@actions/core', () => ({
  getInput: vi.fn(),
  getState: vi.fn(() => ''),
  getIDToken: vi.fn(async () => 'oidc-token'),
  startGroup: vi.fn(),
  endGroup: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  summary: {
    addRaw: vi.fn().mockReturnThis(),
    write: vi.fn(async () => undefined),
  },
}))
vi.mock('@actions/exec', () => ({ exec: vi.fn(async () => 0) }))
vi.mock('@actions/github', () => ({
  context: { job: 'build', runId: 0, repo: { owner: 'o', repo: 'r' } },
  getOctokit: vi.fn(),
}))
vi.mock('./diag', () => ({
  findDiagDir: vi.fn(async () => null),
  readWorkerSteps: vi.fn(async () => []),
}))
vi.mock('fs', () => ({
  constants: { O_RDONLY: 0, O_NOFOLLOW: 0x100, O_NONBLOCK: 0x800 },
  promises: {
    stat: vi.fn(async () => ({ size: 1024 })),
    readFile: vi.fn(async () => { throw new Error('ENOENT') }),
    lstat: vi.fn(async () => { throw new Error('ENOENT') }),
    open: vi.fn(async () => { throw new Error('ENOENT') }),
  },
}))

import * as core from '@actions/core'
import * as exec from '@actions/exec'
import { promises as fsp } from 'fs'
import { findDiagDir, readWorkerSteps } from './diag'
import { generateSummary } from './summary'

/** Inputs not named fall back to '' — token stays empty so the API path skips. */
function withInputs(inputs: Record<string, string>): void {
  vi.mocked(core.getInput).mockImplementation((name: string) => inputs[name] ?? '')
}

/**
 * Script the `cargowall summary` invocations: each entry is one exec call's
 * (exit code, stdout). Feeds stdout through the listener like the real exec.
 */
function scriptExec(runs: Array<{ code: number; stdout: string }>): void {
  let call = 0
  vi.mocked(exec.exec).mockImplementation(async (_cmd, _args, options) => {
    const run = runs[Math.min(call++, runs.length - 1)]
    if (run.stdout) options?.listeners?.stdout?.(Buffer.from(run.stdout))
    return run.code
  })
}

/** The argv of the nth cargowall invocation. */
function execArgs(n: number): string[] {
  return vi.mocked(exec.exec).mock.calls[n]?.[1] as string[]
}

describe('generateSummary outcome split', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(fsp.stat).mockResolvedValue({ size: 1024 } as Awaited<ReturnType<typeof fsp.stat>>)
    vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'))
    withInputs({})
  })

  it('render on, exit 0 with markdown → writes the workflow summary', async () => {
    scriptExec([{ code: 0, stdout: '## CargoWall Audit Summary\n' }])

    await generateSummary({ render: true })

    expect(core.summary.addRaw).toHaveBeenCalledWith('## CargoWall Audit Summary\n')
    expect(core.warning).not.toHaveBeenCalled()
    // No fallback invocation.
    expect(vi.mocked(exec.exec).mock.calls.filter(c => c[0] === 'cargowall')).toHaveLength(1)
  })

  it('render off with API configured → invocation still runs, nothing rendered', async () => {
    withInputs({ 'api-url': 'https://app.codecargo.com' })
    scriptExec([{ code: 0, stdout: '' }])

    await generateSummary({ render: false })

    // The push lives inside this invocation — it must carry the API flags.
    expect(execArgs(0)).toContain('--api-url')
    expect(core.summary.addRaw).not.toHaveBeenCalled()
    expect(core.info).toHaveBeenCalledWith('Audit summary complete (rendering disabled)')
    // Rendering-only fallback must not run either.
    expect(vi.mocked(exec.exec).mock.calls.filter(c => c[0] === 'cargowall')).toHaveLength(1)
  })

  it('render on, exit 0 with EMPTY stdout → warns and runs the basic fallback', async () => {
    // The zero-event push shape: success, but no markdown to render. Must not
    // be mislabelled "rendering disabled".
    scriptExec([
      { code: 0, stdout: '' },
      { code: 0, stdout: '## Basic Summary\n' },
    ])

    await generateSummary({ render: true })

    expect(core.info).not.toHaveBeenCalledWith('Audit summary complete (rendering disabled)')
    expect(core.warning).toHaveBeenCalledWith('Failed to generate audit summary with step correlation')
    expect(execArgs(1)).toEqual(['summary', '--audit-log', '/tmp/cargowall-audit.json', '--steps', '[]'])
    expect(core.summary.addRaw).toHaveBeenCalledWith('## Basic Summary\n')
  })

  it('render on, non-zero exit → warns and runs the basic fallback', async () => {
    scriptExec([
      { code: 1, stdout: '' },
      { code: 0, stdout: '## Basic Summary\n' },
    ])

    await generateSummary({ render: true })

    expect(core.warning).toHaveBeenCalledWith('Failed to generate audit summary with step correlation')
    expect(execArgs(1)).toEqual(['summary', '--audit-log', '/tmp/cargowall-audit.json', '--steps', '[]'])
    expect(core.summary.addRaw).toHaveBeenCalledWith('## Basic Summary\n')
  })

  it('render off, non-zero exit → warns but skips the rendering-only fallback', async () => {
    withInputs({ 'api-url': 'https://app.codecargo.com' })
    scriptExec([{ code: 1, stdout: '' }])

    await generateSummary({ render: false })

    expect(core.warning).toHaveBeenCalledWith('Failed to generate audit summary with step correlation')
    expect(vi.mocked(exec.exec).mock.calls.filter(c => c[0] === 'cargowall')).toHaveLength(1)
  })

  it('missing audit log with API configured → still invokes for the zero-event push', async () => {
    withInputs({ 'api-url': 'https://app.codecargo.com' })
    vi.mocked(fsp.stat).mockRejectedValue(new Error('ENOENT'))
    scriptExec([{ code: 0, stdout: '' }])

    await generateSummary({ render: false })

    expect(vi.mocked(exec.exec).mock.calls.filter(c => c[0] === 'cargowall')).toHaveLength(1)
    expect(execArgs(0)).toContain('--api-url')
  })

  it('missing audit log and nothing to push → skips the invocation entirely', async () => {
    vi.mocked(fsp.stat).mockRejectedValue(new Error('ENOENT'))

    await generateSummary({ render: true })

    expect(exec.exec).not.toHaveBeenCalled()
  })
})

describe('generateSummary step names', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(core.getState).mockReturnValue('')
    vi.mocked(fsp.stat).mockResolvedValue({ size: 1024 } as Awaited<ReturnType<typeof fsp.stat>>)
    vi.mocked(findDiagDir).mockResolvedValue('/diag')
    vi.mocked(readWorkerSteps).mockResolvedValue([{ name: 'Build', started_at: null, completed_at: null }])
    process.env.GITHUB_ACTION = '__code-cargo_cargowall-action'
    withInputs({ 'audit-summary': 'true' })
    scriptExec([{ code: 0, stdout: '# summary' }])
  })

  it('reads the steps with no step of its own to place pre steps by, after a start in the main step', async () => {
    await generateSummary({ render: true })

    expect(readWorkerSteps).toHaveBeenCalledWith('/diag', undefined)
    expect(execArgs(0)).toContain(JSON.stringify([{ name: 'Build', started_at: null, completed_at: null }]))
  })

  it('reads them with its own step’s context name after a start in the pre step', async () => {
    vi.mocked(core.getState).mockImplementation((name: string) => (name === 'cargowall-started-in-pre' ? 'true' : ''))

    await generateSummary({ render: true })

    expect(readWorkerSteps).toHaveBeenCalledWith('/diag', '__code-cargo_cargowall-action')
  })
})

describe('generateSummary effective mode', () => {
  const MODE_FILE = '/tmp/cargowall-mode'

  /** cargowall's mode file, holding `mode` and owned by `owner`. */
  function withModeFile(mode: string, owner: number): void {
    vi.mocked(fsp.readFile).mockImplementation(async (p: unknown) => {
      if (String(p) === MODE_FILE) return mode
      throw new Error('ENOENT')
    })
    vi.mocked(fsp.lstat).mockImplementation(async (p: unknown) => {
      if (String(p) !== MODE_FILE) throw new Error('ENOENT')
      return { isFile: () => true } as Awaited<ReturnType<typeof fsp.lstat>>
    })
    vi.mocked(fsp.open).mockImplementation(async (p: unknown) => {
      if (String(p) !== MODE_FILE) throw new Error('ENOENT')
      return {
        stat: async () => ({ isFile: () => true, uid: owner }),
        read: async (buf: Buffer, offset: number, length: number) => {
          const src = Buffer.from(mode, 'utf8')
          return { bytesRead: src.copy(buf, offset, 0, Math.min(src.length, length)), buffer: buf }
        },
        close: async () => undefined,
      } as unknown as Awaited<ReturnType<typeof fsp.open>>
    })
  }

  /** The --mode the push carries. */
  function pushedMode(): string | undefined {
    const args = execArgs(0)
    return args[args.indexOf('--mode') + 1]
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(fsp.stat).mockResolvedValue({ size: 1024 } as Awaited<ReturnType<typeof fsp.stat>>)
    withInputs({ 'api-url': 'https://app.codecargo.com', mode: 'audit' })
    scriptExec([{ code: 0, stdout: '' }])
  })

  it("pushes the mode cargowall recorded in its root-owned mode file", async () => {
    withModeFile('enforce', 0)
    await generateSummary({ render: false })
    expect(pushedMode()).toBe('enforce')
  })

  it("ignores a mode file another user owns, and pushes this step's mode", async () => {
    withModeFile('enforce', 1001)
    await generateSummary({ render: false })
    expect(pushedMode()).toBe('audit')
  })
})
