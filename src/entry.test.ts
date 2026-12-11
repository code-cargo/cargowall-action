import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('./run', () => ({ run: vi.fn() }))

import { run } from './run'

// Each entry point is what action.yml names for one phase, and runs on import.
describe('entry points', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
  })

  it('main.ts runs the main phase', async () => {
    await import('./main')
    expect(run).toHaveBeenCalledExactlyOnceWith('main')
  })

  it('pre.ts runs the pre phase', async () => {
    await import('./pre')
    expect(run).toHaveBeenCalledExactlyOnceWith('pre')
  })
})
