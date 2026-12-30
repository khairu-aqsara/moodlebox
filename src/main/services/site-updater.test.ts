import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CRON_READY_MARKER } from '../constants'
import {
  interruptedUpdate,
  restoreInterrupted,
  updateSite,
  type UpdateSteps,
  type UpdateRequest
} from './site-updater'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

describe('updateSite', () => {
  let path: string
  let calls: string[]
  let steps: UpdateSteps
  let request: UpdateRequest
  const marker = (): string => join(path, 'moodledata', CRON_READY_MARKER)
  const exists = (file: string): Promise<boolean> =>
    fs.access(file).then(
      () => true,
      () => false
    )

  /** Makes one step fail; the rest keep recording. */
  const failAt = (step: keyof UpdateSteps, times = 1): void => {
    let left = times
    const original = steps[step] as (...args: unknown[]) => Promise<unknown>
    ;(steps as unknown as Record<string, unknown>)[step] = async (...args: unknown[]) => {
      if (left-- > 0) {
        calls.push(`${step} FAILS`)
        throw new Error(`${step} broke`)
      }
      return original(...args)
    }
  }

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-updater-'))
    await fs.mkdir(join(path, 'moodledata'))
    await fs.writeFile(marker(), '')
    calls = []
    const record =
      <T>(name: string, value?: T) =>
      async (...args: unknown[]): Promise<T> => {
        calls.push([name, ...args].join(' '))
        return value as T
      }
    steps = {
      checkFolders: record('checkFolders'),
      alignWithTag: record('alignWithTag'),
      isGitSite: record('isGitSite', true),
      clearGitLock: record('clearGitLock'),
      switchToGit: record('switchToGit'),
      ensureTag: record('ensureTag'),
      editedFiles: record('editedFiles', [] as string[]),
      extraFiles: record('extraFiles', [] as string[]),
      blockingFiles: record('blockingFiles', [] as string[]),
      currentCommit: record('currentCommit', 'oldcommit'),
      checkOut: record('checkOut'),
      createSnapshot: async (meta) => void calls.push(`createSnapshot ${meta.commit}`),
      // The snapshot holds moodledata with the marker of a finished installation
      restoreSnapshot: async () => {
        calls.push('restoreSnapshot')
        await fs.writeFile(marker(), '')
      },
      snapshotCommit: record('snapshotCommit', 'oldcommit'),
      stop: record('stop'),
      startContainers: record('startContainers'),
      composerInstall: record('composerInstall'),
      upgrade: async () => {
        calls.push(`upgrade cron=${await exists(marker())}`)
      },
      finishStart: record('finishStart')
    }
    request = {
      path,
      from: '5.3.1',
      to: '5.3.2',
      composer: true,
      wasRunning: true,
      onStep: () => {},
      onLog: () => {}
    }
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it('updates in the agreed order, with cron waiting until the upgrade is finished', async () => {
    expect(await updateSite(request, steps)).toEqual({ status: 'updated' })
    expect(calls).toEqual([
      'checkFolders',
      'clearGitLock',
      'isGitSite',
      'ensureTag v5.3.1',
      'editedFiles v5.3.1',
      'extraFiles v5.3.1',
      'ensureTag v5.3.2',
      'blockingFiles v5.3.1 v5.3.2',
      'alignWithTag v5.3.1',
      'currentCommit',
      'stop',
      'createSnapshot oldcommit',
      'checkOut v5.3.2 false',
      'startContainers',
      'composerInstall',
      'upgrade cron=false',
      'finishStart'
    ])
    expect(await interruptedUpdate(path)).toBeUndefined()
  })

  it('switches a ZIP site to git first', async () => {
    steps.isGitSite = async () => false
    await updateSite(request, steps)
    expect(calls.slice(0, 4)).toEqual([
      'checkFolders',
      'clearGitLock',
      'switchToGit v5.3.1',
      'editedFiles v5.3.1'
    ])
  })

  it('skips Composer for versions without it', async () => {
    await updateSite({ ...request, composer: false }, steps)
    expect(calls).not.toContain('composerInstall')
  })

  it('stops at edited core files while the site keeps running', async () => {
    steps.editedFiles = async () => ['public/index.php']
    expect(await updateSite(request, steps)).toEqual({
      status: 'edited',
      files: ['public/index.php']
    })
    expect(calls).not.toContain('stop')
  })

  it('leaves a site alone that never finished its installation', async () => {
    await fs.rm(marker())
    expect(await updateSite(request, steps)).toMatchObject({
      status: 'not-started',
      message: 'Start this site once, then update it.'
    })
    expect(calls).toEqual([])
  })

  it('takes an update file it cannot read for a problem, and not for a cut-off update', async () => {
    await fs.mkdir(join(path, '.moodledocks', 'update.json'), { recursive: true })
    await expect(interruptedUpdate(path)).rejects.toThrow('EISDIR')
  })

  it('stops at files in git that the update would remove', async () => {
    steps.extraFiles = async () => ['mod/addon/version.php']
    expect(await updateSite(request, steps)).toEqual({
      status: 'extra',
      files: ['mod/addon/version.php']
    })
    expect(calls).not.toContain('stop')
  })

  it('stops at files that are in the way while the site keeps running', async () => {
    steps.blockingFiles = async () => ['lib/new.php']
    expect(await updateSite(request, steps)).toEqual({
      status: 'blocked',
      latest: '5.3.2',
      files: ['lib/new.php']
    })
    expect(calls).not.toContain('stop')
  })

  it('reports a site that could not start again after a failed snapshot', async () => {
    failAt('createSnapshot')
    failAt('startContainers')
    await expect(updateSite(request, steps)).rejects.toThrow('startContainers broke')
  })

  it.each(['switchToGit', 'ensureTag', 'editedFiles', 'currentCommit'] as const)(
    'leaves the site alone when %s fails',
    async (step) => {
      if (step === 'switchToGit') steps.isGitSite = async () => false
      failAt(step)
      expect(await updateSite(request, steps)).toEqual({
        status: 'not-started',
        installed: '5.3.1',
        message: `${step} broke`
      })
      expect(calls).not.toContain('stop')
      expect(calls).not.toContain('restoreSnapshot')
    }
  )

  it.each(['stop', 'createSnapshot'] as const)(
    'starts a running site again when %s fails',
    async (step) => {
      failAt(step)
      expect(await updateSite(request, steps)).toMatchObject({ status: 'not-started' })
      expect(calls.slice(-2)).toEqual(['startContainers', 'finishStart'])
      expect(calls).not.toContain('restoreSnapshot')
    }
  )

  it('leaves a stopped site stopped when the snapshot fails', async () => {
    failAt('createSnapshot')
    await updateSite({ ...request, wasRunning: false }, steps)
    expect(calls).not.toContain('startContainers')
  })

  it.each(['checkOut', 'startContainers', 'composerInstall', 'upgrade', 'finishStart'] as const)(
    'restores the site when %s fails',
    async (step) => {
      failAt(step)
      expect(await updateSite(request, steps)).toEqual({ status: 'restored', installed: '5.3.1' })
      const failed = calls.indexOf(`${step} FAILS`)
      expect(calls.slice(failed + 1)).toEqual([
        'stop',
        'clearGitLock',
        'checkOut v5.3.2 true',
        'snapshotCommit',
        'checkOut oldcommit true',
        'restoreSnapshot',
        'startContainers',
        'finishStart'
      ])
      expect(await interruptedUpdate(path)).toBeUndefined()
    }
  )

  it('keeps the update on record when the restore fails, so Retry can restore', async () => {
    failAt('upgrade')
    failAt('restoreSnapshot')
    await expect(updateSite(request, steps)).rejects.toThrow(
      'The update failed and the site could not be restored. Its snapshot is safe in the ' +
        ".snapshot folder inside the site's folder. Select Retry to try again."
    )
    expect(await interruptedUpdate(path)).toEqual({ from: '5.3.1', to: '5.3.2' })
    calls.length = 0
    await restoreInterrupted(request, steps)
    expect(calls).toEqual([
      'stop',
      'clearGitLock',
      'checkOut v5.3.2 true',
      'snapshotCommit',
      'checkOut oldcommit true',
      'restoreSnapshot'
    ])
    expect(await interruptedUpdate(path)).toBeUndefined()
  })

  it('restores although the new version cannot be checked out completely', async () => {
    failAt('checkOut', 2)
    expect(await updateSite(request, steps)).toMatchObject({ status: 'restored' })
    expect(calls).toContain('checkOut oldcommit true')
  })

  it('logs why an update failed', async () => {
    const lines: string[] = []
    failAt('upgrade')
    await updateSite({ ...request, onLog: (line) => lines.push(line) }, steps)
    expect(lines.join('\n')).toContain('upgrade broke')
  })
})
