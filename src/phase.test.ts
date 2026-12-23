import { describe, it, expect } from 'vitest'
import { changedInputs, inputDigests, startPhase } from './phase'

describe('startPhase', () => {
  it('defaults to main', () => {
    expect(startPhase('')).toBe('main')
    expect(startPhase('  ')).toBe('main')
    expect(startPhase('main')).toBe('main')
  })

  it('takes pre', () => {
    expect(startPhase('pre')).toBe('pre')
    expect(startPhase(' pre\n')).toBe('pre')
  })

  it('refuses anything else, so a typo does not start late in silence', () => {
    expect(() => startPhase('Pre')).toThrow('Invalid "start-phase" value "Pre"')
    expect(() => startPhase('per')).toThrow('expected "main" or "pre"')
    expect(() => startPhase('true')).toThrow()
  })
})

describe('inputDigests', () => {
  it('digests each input that has a value, by the name the workflow writes', () => {
    const digests = inputDigests({
      'INPUT_ALLOWED-HOSTS': 'registry.npmjs.org\n',
      INPUT_MODE: 'audit',
      'INPUT_CONFIG-FILE': '',
      'INPUT_SEARCH-DOMAINS': '   ',
      PATH: '/usr/bin',
      GITHUB_ACTION: '__code-cargo_cargowall-action',
    })
    expect(Object.keys(digests).sort()).toEqual(['allowed-hosts', 'mode'])
    expect(digests.mode).toMatch(/^[0-9a-f]{16}$/)
    expect(digests.mode).not.toBe(digests['allowed-hosts'])
  })

  it('reads a value as the action does, without its surrounding whitespace', () => {
    expect(inputDigests({ INPUT_MODE: ' audit\n' })).toEqual(inputDigests({ INPUT_MODE: 'audit' }))
    expect(inputDigests({ INPUT_MODE: 'audit' })).not.toEqual(inputDigests({ INPUT_MODE: 'enforce' }))
  })

  it('leaves out the inputs that do not change the start, and keeps no trace of a token', () => {
    expect(
      inputDigests({ 'INPUT_AUDIT-SUMMARY': 'false', 'INPUT_GITHUB-TOKEN': 'ghs_secret', 'INPUT_API-URL': 'https://x' })
    ).toEqual(inputDigests({ 'INPUT_API-URL': 'https://x' }))
  })
})

describe('changedInputs', () => {
  it('is empty when nothing changed', () => {
    expect(changedInputs({ mode: 'a', offline: 'b' }, { offline: 'b', mode: 'a' })).toEqual([])
  })

  it('names what changed, appeared or went, in order', () => {
    expect(changedInputs({ mode: 'a', offline: 'b' }, { mode: 'x', 'config-file': 'c' })).toEqual([
      'config-file',
      'mode',
      'offline',
    ])
  })
})
