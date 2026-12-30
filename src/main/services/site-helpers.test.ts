import { spawn } from 'child_process'
import { describe, it, expect, vi } from 'vitest'
import { helperName, stopHelpers } from './site-helpers'
import { runProjectShell } from './snapshot'
import { tmpdir } from 'os'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

describe('site helpers', () => {
  it('names a helper after its site, so another site never matches', () => {
    const site = (path: string): string => helperName('git', path).slice(0, -36)
    expect(site('/sites/a')).toBe(site('/sites/a'))
    expect(site('/sites/a')).not.toBe(site('/sites/ab'))
    expect(helperName('git', '/sites/a')).not.toBe(helperName('git', '/sites/a'))
  })

  it.runIf(process.platform === 'darwin')(
    'stops a copy that is still running for this site, and only that',
    async () => {
      const mine = runProjectShell(tmpdir(), 'sleep 20; true').catch(() => 'stopped')
      const other = spawn('/bin/sh', ['-c', 'sleep 20; true', helperName('files', '/other')])
      await new Promise((resolve) => setTimeout(resolve, 300))
      const noContainers = vi.fn(async () => '')
      await stopHelpers(tmpdir(), noContainers)
      expect(await mine).toBe('stopped')
      expect(other.exitCode).toBeNull()
      other.kill()
    }
  )

  it('removes the containers that are left over for this site', async () => {
    const docker = vi.fn(async (args: string[]) => (args[0] === 'ps' ? 'one\ntwo\n' : ''))
    await stopHelpers('/sites/a', docker)
    expect(docker).toHaveBeenLastCalledWith(['rm', '--force', 'one', 'two'])
  })
})
