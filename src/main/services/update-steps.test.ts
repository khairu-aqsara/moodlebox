import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { GitRunner } from './git-service'
import { withIdleLimit } from './update-steps'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))
vi.mock('../utils/asset-path', () => ({ getAssetPath: vi.fn() }))

describe('withIdleLimit', () => {
  const MINUTE = 60_000
  let print: () => void
  let finish: () => void
  let signal: AbortSignal
  const run: GitRunner = (_path, _args, onOutput, given) =>
    new Promise((resolve) => {
      print = () => onOutput?.('Receiving objects', 'stderr')
      finish = resolve
      signal = given!
    })
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('lets a slow download carry on as long as it prints progress', async () => {
    const done = withIdleLimit(run)('/site', ['fetch'])
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(9 * MINUTE)
      print()
    }
    expect(signal.aborted).toBe(false)
    finish()
    await done
    vi.advanceTimersByTime(60 * MINUTE)
    expect(signal.aborted).toBe(false)
  })

  it('gives commands that never print progress much longer, for slow disks', () => {
    void withIdleLimit(run)('/site', ['checkout'])
    vi.advanceTimersByTime(59 * MINUTE)
    expect(signal.aborted).toBe(false)
    vi.advanceTimersByTime(MINUTE)
    expect(signal.aborted).toBe(true)
  })

  it('stops a download that prints nothing for ten minutes', () => {
    void withIdleLimit(run)('/site', ['fetch'])
    vi.advanceTimersByTime(10 * MINUTE)
    expect(signal.aborted).toBe(true)
  })
})
