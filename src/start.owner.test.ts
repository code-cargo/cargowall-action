import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * The pidfile and the ready sentinel are trusted only when root-owned, like
 * the other state files: the pidfile names the process the action signals as
 * root, for liveness (`sudo kill -0`) and to stop it (`sudo kill`), and the
 * ready sentinel ends the startup wait. Lives in its own file because it
 * needs start()'s whole module graph mocked, as start.spawn.test.ts does.
 */

vi.mock('@actions/core', () => ({
  getInput: vi.fn(() => ''),
  getMultilineInput: vi.fn(() => []),
  getIDToken: vi.fn(),
  startGroup: vi.fn(),
  endGroup: vi.fn(),
  info: vi.fn(),
  notice: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  saveState: vi.fn(),
  setOutput: vi.fn(),
}))
vi.mock('@actions/io', () => ({ which: vi.fn(async () => '/usr/bin/sudo') }))
vi.mock('@actions/exec', () => ({ exec: vi.fn(async () => 0) }))
vi.mock('@actions/github', () => ({ context: { job: 'build' } }))
vi.mock('./dns', async importOriginal => ({
  ...(await importOriginal<typeof import('./dns')>()),
  detectDnsUpstream: vi.fn(async () => ({ primary: '10.0.0.1:53' })),
}))
vi.mock('child_process', () => ({
  spawn: vi.fn(() => ({ pid: 4242, unref: vi.fn(), on: vi.fn() })),
}))
vi.mock('fs', () => ({
  openSync: vi.fn(() => 3),
  closeSync: vi.fn(),
  constants: { O_RDONLY: 0, O_NOFOLLOW: 0x100, O_NONBLOCK: 0x800 },
  promises: {
    access: vi.fn(),
    readFile: vi.fn(async () => { throw new Error('ENOENT') }),
    writeFile: vi.fn(async () => undefined),
    open: vi.fn(),
    stat: vi.fn(),
    lstat: vi.fn(),
  },
}))

import * as core from '@actions/core'
import * as exec from '@actions/exec'
import { promises as fsp } from 'fs'
import { spawn } from 'child_process'
import { start } from './start'
import { STARTUP_TIMEOUT } from './startup'

const READY_FILE = '/tmp/cargowall-ready'
const PID_FILE = '/tmp/cargowall.pid'
const MODE_FILE = '/tmp/cargowall-mode'
const POSTURES_FILE = '/tmp/cargowall-postures'
const LAUNCHER_PID = 4242

interface StateFile {
  body: string
  owner: number
  /** Written before this run's spawn: a leftover from a previous job. */
  stale?: boolean
}

/**
 * State files cargowall wrote, fresh. The ready sentinel shows up on the wait
 * loop's look `readyLook` (from 0), so by default its first pass reads the
 * pidfile and checks liveness.
 */
function withStateFiles(files: Record<string, StateFile>, readyLook = 1): void {
  let readyLooks = 0
  vi.mocked(fsp.access).mockImplementation(async (p: unknown) => {
    if (!String(p).startsWith('/tmp/cargowall') || String(p) in files) return undefined
    throw new Error(`ENOENT: ${String(p)}`)
  })
  vi.mocked(fsp.stat).mockImplementation(async (p: unknown) => {
    if (String(p) === READY_FILE && readyLooks++ < readyLook) throw new Error('not yet')
    if (!(String(p) in files)) throw new Error(`ENOENT: ${String(p)}`)
    return { mtimeMs: files[String(p)].stale ? 0 : Date.now() + 5000, size: 1 } as Awaited<ReturnType<typeof fsp.stat>>
  })
  vi.mocked(fsp.lstat).mockImplementation(async (p: unknown) => {
    if (!(String(p) in files)) throw new Error(`ENOENT: ${String(p)}`)
    return { isFile: () => true, isSymbolicLink: () => false } as Awaited<ReturnType<typeof fsp.lstat>>
  })
  vi.mocked(fsp.open).mockImplementation(async (p: unknown) => {
    const file = files[String(p)]
    if (file === undefined) throw new Error(`ENOENT: ${String(p)}`)
    return {
      stat: async () => ({ isFile: () => true, uid: file.owner }),
      read: async (buf: Buffer, offset: number, length: number) => {
        const src = Buffer.from(file.body, 'utf8')
        return { bytesRead: src.copy(buf, offset, 0, Math.min(src.length, length)), buffer: buf }
      },
      close: async () => undefined,
    } as unknown as Awaited<ReturnType<typeof fsp.open>>
  })
}

/** Every PID the action signalled through sudo. */
function signalledPids(): string[] {
  return vi.mocked(exec.exec).mock.calls
    .filter(([cmd, args]) => cmd === 'sudo' && args?.includes('kill'))
    .map(([, args]) => String(args?.at(-1)))
}

/**
 * start(), run to the end of its readiness wait however many one-second
 * sleeps that takes.
 */
async function startToTheEnd(): ReturnType<typeof start> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] })
  try {
    // The outcome is held as it settles, so a rejection is handled before the
    // clock runs on, and rethrown after.
    let outcome: { v: Awaited<ReturnType<typeof start>> } | { e: unknown } | undefined
    void start().then(v => { outcome = { v } }, e => { outcome = { e } })
    for (let i = 0; !outcome && i < 1000; i++) await vi.advanceTimersByTimeAsync(1000)
    if (!outcome) throw new Error('start() never settled')
    if ('e' in outcome) throw outcome.e
    return outcome.v
  } finally {
    vi.useRealTimers()
  }
}

/** A ready sentinel, owned by `owner`. */
const ready = (owner: number): StateFile => ({ body: '', owner })

describe('start() and the cargowall pidfile', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(core.getMultilineInput).mockImplementation((name: string) =>
      name === 'github-service-hosts' ? ['github.com'] : name === 'azure-infra-hosts' ? ['trafficmanager.net'] : []
    )
    vi.mocked(core.getInput).mockReturnValue('')
    vi.mocked(exec.exec).mockImplementation(async () => 0)
  })

  it('uses the PID in a root-owned pidfile', async () => {
    withStateFiles({ [READY_FILE]: ready(0), [PID_FILE]: { body: '4243\n', owner: 0 } })

    expect(await start()).toEqual({ supported: true, pid: 4243 })
    expect(signalledPids()).toEqual(['4243'])
  })

  it("ignores a previous run's root-owned pidfile, and signals nothing it names", async () => {
    withStateFiles({ [READY_FILE]: ready(0), [PID_FILE]: { body: '31337\n', owner: 0, stale: true } })

    expect(await start()).toEqual({ supported: true, pid: LAUNCHER_PID })
    expect(signalledPids()).toEqual([])
  })

  // The wait outlasts cargowall's own bounds (src/startup.ts): a ready
  // sentinel well past the old 30s still ends it as ready.
  it('waits past cargowall\'s own startup bounds for the ready sentinel', async () => {
    withStateFiles({ [READY_FILE]: ready(0), [PID_FILE]: { body: '4243\n', owner: 0 } }, 200)
    expect(await startToTheEnd()).toEqual({ supported: true, pid: 4243 })
  })

  it('gives up after STARTUP_TIMEOUT seconds of wall clock, naming the wait', async () => {
    withStateFiles({ [PID_FILE]: { body: '4243\n', owner: 0 } })
    expect(await startToTheEnd()).toEqual({ supported: false, pid: null })
    expect(core.error).toHaveBeenCalledWith(expect.stringContaining(`not ready after ${STARTUP_TIMEOUT}s`))
  })

  // A timeout with an enforcing rung asked for under an enforcing mode fails
  // the step, as the other ways cargowall never comes up do; an observe rung
  // keeps the warning.
  const withTimeoutInputs = (i: Record<string, string>) =>
    vi.mocked(core.getInput).mockImplementation((name: string) => i[name] ?? '')

  it('fails the step on a timeout for an enforcing rung under an enforcing mode', async () => {
    withTimeoutInputs({ 'fail-on-unsupported': 'false', 'container-egress': 'enforce' })
    withStateFiles({ [PID_FILE]: { body: '4243\n', owner: 0 } })
    await expect(startToTheEnd()).rejects.toThrow(/timed out starting up, and this run asked to enforce --container-egress=enforce.*fail-on-unsupported: false doesn't run/)
    expect(signalledPids()).toContain('4243')
  })

  it('only warns on a timeout for an observe rung', async () => {
    withTimeoutInputs({ 'fail-on-unsupported': 'false', 'container-egress': 'observe' })
    withStateFiles({ [PID_FILE]: { body: '4243\n', owner: 0 } })
    expect(await startToTheEnd()).toEqual({ supported: false, pid: null })
  })

  it('stops cargowall through its launcher on a timeout with no trusted pidfile', async () => {
    withStateFiles({ [PID_FILE]: { body: '31337\n', owner: 0, stale: true } })

    expect(await startToTheEnd()).toEqual({ supported: false, pid: null })
    expect(core.error).toHaveBeenCalledWith(expect.stringContaining('Timeout waiting for cargowall to be ready: not ready after'))
    expect(signalledPids()).toEqual([String(LAUNCHER_PID)])
    expect(exec.exec).toHaveBeenCalledWith('sudo', ['kill', String(LAUNCHER_PID)], expect.anything())
  })

  it('ignores a pidfile another user owns, and signals nothing it names', async () => {
    withStateFiles({ [READY_FILE]: ready(0), [PID_FILE]: { body: '31337\n', owner: 1001 } })

    expect(await start()).toEqual({ supported: true, pid: LAUNCHER_PID })
    expect(signalledPids()).toEqual([])
    expect(core.saveState).toHaveBeenCalledWith('cargowall-pid', String(LAUNCHER_PID))
  })
})

describe('start() and the ready sentinel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(core.getMultilineInput).mockImplementation((name: string) =>
      name === 'github-service-hosts' ? ['github.com'] : name === 'azure-infra-hosts' ? ['trafficmanager.net'] : []
    )
    vi.mocked(core.getInput).mockReturnValue('')
    // cargowall (4243) has exited; sudo itself works.
    vi.mocked(exec.exec).mockImplementation(async (cmd: string, args?: string[]) =>
      cmd === 'sudo' && args?.join(' ') === '-n kill -0 4243' ? 1 : 0
    )
  })

  it('does not end the wait on a ready sentinel another user owns', async () => {
    withStateFiles({ [READY_FILE]: ready(1001), [PID_FILE]: { body: '4243\n', owner: 0 } }, 0)

    expect(await start()).toEqual({ supported: false, pid: null })
    expect(core.error).toHaveBeenCalledWith('CargoWall process exited unexpectedly')
    expect(core.info).not.toHaveBeenCalledWith('CargoWall is ready')
  })
})

describe('start() and the posture record', () => {
  const REDIRECT_ONLY = '[{"posture":"dns-redirect","requested":"true","applied":"true"}]'

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(core.getMultilineInput).mockImplementation((name: string) =>
      name === 'github-service-hosts' ? ['github.com'] : name === 'azure-infra-hosts' ? ['trafficmanager.net'] : []
    )
    vi.mocked(core.getInput).mockImplementation((name: string) => (name === 'api-url' ? 'https://app.codecargo.com' : ''))
    vi.mocked(core.getIDToken).mockResolvedValue('oidc-token')
    vi.mocked(exec.exec).mockImplementation(async () => 0)
  })

  it('reports the lockdown off from a root-owned record with no lockdown line', async () => {
    withStateFiles({
      [READY_FILE]: ready(0),
      [MODE_FILE]: { body: 'enforce\n', owner: 0 },
      [POSTURES_FILE]: { body: REDIRECT_ONLY, owner: 0 },
    }, 0)

    await start()

    expect(core.info).toHaveBeenCalledWith('Sudo lockdown: off')
  })

  it('claims nothing about the lockdown from a record another user owns', async () => {
    withStateFiles({
      [READY_FILE]: ready(0),
      [MODE_FILE]: { body: 'enforce\n', owner: 0 },
      [POSTURES_FILE]: { body: REDIRECT_ONLY, owner: 1001 },
    }, 0)

    await start()

    expect(core.info).not.toHaveBeenCalledWith('Sudo lockdown: off')
    expect(core.info).toHaveBeenCalledWith(
      "Sudo lockdown: not reported by cargowall (this step's input: false, which a CodeCargo policy that sets sudo lockdown replaces)"
    )
  })

  it.each(['binary-path', 'source-ref'])('claims nothing from a record with no lockdown line when %s chose the binary', async input => {
    vi.mocked(core.getInput).mockImplementation((name: string) =>
      name === 'api-url' ? 'https://app.codecargo.com' : name === input ? 'given' : ''
    )
    withStateFiles({
      [READY_FILE]: ready(0),
      [MODE_FILE]: { body: 'enforce\n', owner: 0 },
      [POSTURES_FILE]: { body: REDIRECT_ONLY, owner: 0 },
    }, 0)

    await start()

    expect(core.info).not.toHaveBeenCalledWith('Sudo lockdown: off')
    expect(core.info).toHaveBeenCalledWith(
      "Sudo lockdown: not reported by cargowall (this step's input: false, which a CodeCargo policy that sets sudo lockdown replaces)"
    )
  })
})

/** The launcher exits with code as soon as start() listens for it. */
function launcherExitsWith(code: number): void {
  vi.mocked(spawn).mockImplementationOnce((() => ({
    pid: LAUNCHER_PID,
    unref: vi.fn(),
    on: vi.fn((event: string, cb: (code: number) => void) => {
      if (event === 'exit') cb(code)
    }),
  })) as unknown as typeof spawn)
}

function withInputs(inputs: Record<string, string>): void {
  vi.mocked(core.getInput).mockImplementation((name: string) => inputs[name] ?? '')
}

describe('start() and a launcher that exits', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(core.getMultilineInput).mockImplementation((name: string) =>
      name === 'github-service-hosts' ? ['github.com'] : name === 'azure-infra-hosts' ? ['trafficmanager.net'] : []
    )
    vi.mocked(exec.exec).mockImplementation(async () => 0)
    withStateFiles({}, Number.MAX_SAFE_INTEGER)
  })

  // A flag the binary rejects, or a sudo or exec failure: the launcher exits
  // with a status before cargowall writes its pidfile. That ends the wait at
  // once, honouring fail-on-unsupported, rather than after the full wait.
  it('leaves the wait at once on a launcher that exited before any pidfile', async () => {
    withInputs({ 'fail-on-unsupported': 'false' })
    launcherExitsWith(80)
    const started = Date.now()
    expect(await start()).toEqual({ supported: false, pid: null })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(core.error).toHaveBeenCalledWith("CargoWall's launcher exited with status 80 with no live cargowall seen")

    withInputs({ 'fail-on-unsupported': 'true' })
    launcherExitsWith(1)
    await expect(start()).rejects.toThrow(/CargoWall failed to start/)
  })

  // With an enforcing rung asked for under an enforcing mode, a cargowall that
  // never came up (a binary that rejects the rung's flag, say) fails the step
  // whatever fail-on-unsupported says, and says why. An observe rung, or any
  // rung under mode: audit, keeps the warning.
  it('fails the step on a launcher exit only for an enforcing rung under an enforcing mode', async () => {
    withInputs({ 'fail-on-unsupported': 'false', 'container-egress': 'enforce', 'tls-sni': 'enforce' })
    launcherExitsWith(80)
    await expect(start()).rejects.toThrow(/asked to enforce .*--container-egress=enforce.*fail-on-unsupported: false doesn't run/)

    withInputs({ 'fail-on-unsupported': 'false', 'container-egress': 'observe', 'tls-sni': 'observe' })
    launcherExitsWith(80)
    expect(await start()).toEqual({ supported: false, pid: null })

    withInputs({ 'fail-on-unsupported': 'false', mode: 'audit', 'container-egress': 'enforce' })
    launcherExitsWith(80)
    expect(await start()).toEqual({ supported: false, pid: null })
  })

  // The same exit is "died" when one poll caught the pidfile first: the rule
  // is the same.
  it('applies the same rule to a cargowall that died after writing its pidfile', async () => {
    withInputs({ 'fail-on-unsupported': 'false', 'container-egress': 'enforce' })
    withStateFiles({ [PID_FILE]: { body: '4243\n', owner: 0 } }, Number.MAX_SAFE_INTEGER)
    // 4243 is gone; pid 1 answers, so sudo works.
    vi.mocked(exec.exec).mockImplementation(async (cmd, args) =>
      cmd === 'sudo' && args?.[1] === 'kill' && args?.[3] === '4243' ? 1 : 0
    )
    await expect(start()).rejects.toThrow(/asked to enforce .*--container-egress=enforce/)
  })
})
