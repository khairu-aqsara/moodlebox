import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CRON_READY_MARKER } from '../constants'
import {
  interruptedUpdate,
  restoreInterrupted,
  updateSite,
  writeUpdateFile,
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
      planMoves: record('planMoves', { moves: ['local/mine'], conflicts: [] as string[] }),
      moveAddOns: record('moveAddOns'),
      prepareVersion: record('prepareVersion'),
      changeVersion: record('changeVersion'),
      startDatabase: record('startDatabase'),
      stopHelpers: record('stopHelpers'),
      hasCommit: record('hasCommit', true),
      resetCode: record('resetCode', true),
      withSnapshotCompose: (checks) => checks(),
      stopOthers: record('stopOthers'),
      removeOwnCode: record('removeOwnCode'),
      restoreOwnCode: record('restoreOwnCode'),
      restoreSettings: record('restoreSettings'),
      leftoverFiles: record('leftoverFiles', [] as string[]),
      checkFolders: record('checkFolders'),
      alignWithTag: record('alignWithTag'),
      isGitSite: record('isGitSite', true),
      clearGitLock: record('clearGitLock'),
      switchToGit: record('switchToGit'),
      ensureTag: record('ensureTag'),
      installedBuild: record('installedBuild', 'refs/build/old'),
      compareCode: record('compareCode', {
        edited: [] as string[],
        deleted: [] as string[],
        extra: [] as string[]
      }),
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

  describe('to a build of main', () => {
    const next = 'refs/moodledocks/build/abc'
    beforeEach(() => {
      Object.assign(request, { from: '6.0dev (1)', to: '6.0dev (2)', commit: 'abc' })
      Object.assign(request, { fromBranch: 'main', newVersion: true })
    })

    it('compares and checks out commits, because main has no tags', async () => {
      expect(await updateSite(request, steps)).toEqual({ status: 'updated' })
      expect(calls).toEqual(
        expect.arrayContaining([
          'installedBuild main',
          'compareCode refs/build/old',
          `ensureTag ${next}`,
          `blockingFiles refs/build/old ${next}`,
          'alignWithTag refs/build/old',
          `checkOut ${next} false`
        ])
      )
    })

    it('starts from the release tag on a stable site', async () => {
      Object.assign(request, { from: '5.3.2', fromBranch: undefined })
      expect(await updateSite(request, steps)).toEqual({ status: 'updated' })
      expect(calls).toContain('ensureTag v5.3.2')
      expect(calls).toContain(`checkOut ${next} false`)
    })

    it('goes from main to a stable release', async () => {
      Object.assign(request, { to: '6.0', commit: undefined })
      expect(await updateSite(request, steps)).toEqual({ status: 'updated' })
      expect(calls).toContain('blockingFiles refs/build/old v6.0.0')
      expect(calls).toContain('checkOut v6.0.0 false')
    })

    it('restores the site when it fails, also after the app was closed', async () => {
      failAt('upgrade')
      failAt('restoreSnapshot')
      await expect(updateSite(request, steps)).rejects.toThrow('could not be restored')
      expect((await interruptedUpdate(path))?.ref).toBe(next)
      calls.length = 0
      await restoreInterrupted(request, steps)
      expect(calls).toContain(`checkOut ${next} true`)
      expect(calls).toContain('checkOut oldcommit true')
      expect(await interruptedUpdate(path)).toBeUndefined()
    })

    it('leaves a site alone whose code is not in git', async () => {
      steps.isGitSite = async () => false
      expect(await updateSite(request, steps)).toMatchObject({ status: 'not-started' })
      expect(calls).not.toContain('stop')
    })
  })

  it('updates in the agreed order, with cron waiting until the upgrade is finished', async () => {
    expect(await updateSite(request, steps)).toEqual({ status: 'updated' })
    expect(calls).toEqual([
      'checkFolders',
      'clearGitLock',
      'isGitSite',
      'ensureTag v5.3.1',
      'compareCode v5.3.1',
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
      'compareCode v5.3.1'
    ])
  })

  it('skips Composer for versions without it', async () => {
    await updateSite({ ...request, composer: false }, steps)
    expect(calls).not.toContain('composerInstall')
  })

  it('stops at edited core files while the site keeps running', async () => {
    steps.compareCode = async () => ({
      edited: ['public/index.php'],
      deleted: ['b.php'],
      extra: []
    })
    expect(await updateSite(request, steps)).toEqual({
      status: 'edited',
      files: ['b.php', 'public/index.php']
    })
    expect(calls).not.toContain('stop')
  })

  describe('to a newer version', () => {
    beforeEach(() => {
      request = { ...request, from: '4.5.17', to: '5.1.10', newVersion: true, newLayout: true }
    })

    it('downloads the images first, then moves add-ons and changes the site files', async () => {
      expect(await updateSite(request, steps)).toEqual({ status: 'updated' })
      const order = calls.map((call) => call.split(' ')[0])
      expect(order.indexOf('prepareVersion')).toBeLessThan(order.indexOf('stop'))
      expect(order.slice(order.indexOf('checkOut'), order.indexOf('startContainers'))).toEqual([
        'checkOut',
        'moveAddOns',
        'changeVersion',
        'startDatabase'
      ])
      expect(calls).toContain('moveAddOns local/mine true')
    })

    it('leaves add-ons where they are when the layout stays the same', async () => {
      await updateSite({ ...request, newLayout: false }, steps)
      expect(calls.join()).not.toMatch(/planMoves|moveAddOns/)
      expect(calls).toContain('changeVersion')
    })

    it('stops at an add-on that is part of Moodle now, while the site keeps running', async () => {
      steps.planMoves = async () => ({ moves: [], conflicts: ['mod/board'] })
      expect(await updateSite(request, steps)).toEqual({
        status: 'blocked',
        latest: '5.1.10',
        files: ['mod/board']
      })
      expect(calls).not.toContain('stop')
    })

    it('starts the database of a stopped site first, so MySQL can close its data cleanly', async () => {
      await updateSite({ ...request, wasRunning: false }, steps)
      const order = calls.map((call) => call.split(' ')[0])
      const stop = order.indexOf('stop')
      expect(order.slice(stop - 1, stop + 2)).toEqual(['startDatabase', 'stop', 'createSnapshot'])
    })

    it('does not start the database of a running site twice', async () => {
      await updateSite({ ...request, wasRunning: true }, steps)
      expect(calls.filter((call) => call === 'startDatabase')).toHaveLength(1)
    })

    it('stops the database again when a stopped site cannot be upgraded', async () => {
      failAt('startDatabase')
      const result = await updateSite({ ...request, wasRunning: false }, steps)
      expect(result).toMatchObject({ status: 'not-started' })
      expect(calls.at(-1)).toBe('stop')
      expect(calls.join()).not.toMatch(/createSnapshot|startContainers/)
    })

    it('stops at files that keep the folder of a removed activity in place', async () => {
      steps.leftoverFiles = async () => ['mod/chat/lang/ja/chat.php']
      expect(await updateSite(request, steps)).toEqual({
        status: 'blocked',
        latest: '5.1.10',
        files: ['mod/chat/lang/ja/chat.php']
      })
      expect(calls).not.toContain('stop')
    })

    it.each(['prepareVersion', 'planMoves', 'leftoverFiles'] as const)(
      'leaves the site alone when %s fails',
      async (s) => {
        failAt(s)
        expect(await updateSite(request, steps)).toMatchObject({ status: 'not-started' })
        expect(calls).not.toContain('stop')
      }
    )

    it.each([
      'moveAddOns',
      'changeVersion',
      'startDatabase',
      'startContainers',
      'upgrade'
    ] as const)(
      'puts the old code, the add-ons and then the data back when %s fails',
      async (step) => {
        failAt(step)
        expect(await updateSite(request, steps)).toMatchObject({ status: 'restored' })
        const back = calls.lastIndexOf('moveAddOns local/mine false')
        expect(back).toBeGreaterThan(calls.indexOf('checkOut oldcommit true'))
        expect(back).toBeLessThan(calls.indexOf('restoreSnapshot'))
      }
    )

    it('replaces the add-ons when it finishes a restore that the user asked for', async () => {
      await fs.mkdir(join(path, '.moodledocks'), { recursive: true })
      const file = join(path, '.moodledocks', 'update.json')
      await fs.writeFile(file, '{"from":"4.5.17","to":"","restoring":"newcommit"}')
      await restoreInterrupted(request, steps)
      expect(calls).toEqual([
        'stop',
        'stopOthers',
        'stopHelpers',
        'restoreSettings',
        'clearGitLock',
        'snapshotCommit',
        'resetCode newcommit true',
        'removeOwnCode',
        'resetCode oldcommit false',
        'restoreOwnCode',
        'restoreSnapshot'
      ])
      expect(await interruptedUpdate(path)).toBeUndefined()
    })

    it.each([
      ['skips the second reset when the site is still on that version', true, 1],
      ['tries again when the first reset could not write the files', false, 2]
    ])('%s', async (_case, isReset, times) => {
      await writeUpdateFile(path, { from: '4.5.17', to: '', restoring: 'oldcommit' })
      steps.resetCode = async (commit) => {
        calls.push(`resetCode ${commit}`)
        return isReset
      }
      await restoreInterrupted(request, steps)
      expect(calls.filter((call) => call === 'resetCode oldcommit')).toHaveLength(times)
      expect(calls).toContain('restoreOwnCode')
    })

    it('says that a restore failed, and keeps it on record for Retry', async () => {
      await fs.mkdir(join(path, '.moodledocks'), { recursive: true })
      const file = join(path, '.moodledocks', 'update.json')
      await fs.writeFile(file, '{"from":"4.5.17","to":"","restoring":"newcommit"}')
      failAt('restoreOwnCode')
      await expect(restoreInterrupted(request, steps)).rejects.toThrow(
        'The site could not be restored. Its snapshot is safe'
      )
      expect(await interruptedUpdate(path)).toMatchObject({ restoring: 'newcommit' })
    })

    it('never replaces the add-ons after an update that failed', async () => {
      failAt('upgrade')
      await updateSite(request, steps)
      expect(calls).not.toContain('removeOwnCode')
      expect(calls).not.toContain('restoreOwnCode')
    })

    it('moves the add-ons back after the app was closed in the middle', async () => {
      await fs.mkdir(join(path, '.moodledocks'), { recursive: true })
      const file = join(path, '.moodledocks', 'update.json')
      await fs.writeFile(file, '{"from":"4.5.17","to":"5.1.10","moves":["local/mine"]}')
      await restoreInterrupted(request, steps)
      expect(calls).toContain('moveAddOns local/mine false')
    })
  })

  it('puts the Docker settings back before git runs, because git runs in the container', async () => {
    failAt('upgrade')
    await updateSite(request, steps)
    const back = calls.indexOf('restoreSettings')
    // First the scripts that a closed app left behind, which use the same files
    expect(calls.slice(back - 2, back)).toEqual(['stop', 'stopHelpers'])
    expect(back).toBeLessThan(calls.lastIndexOf('clearGitLock'))
    expect(back).toBeLessThan(calls.indexOf('checkOut oldcommit true'))
  })

  it('leaves a site alone that never finished its installation', async () => {
    await fs.rm(marker())
    expect(await updateSite({ ...request, wasRunning: false }, steps)).toMatchObject({
      status: 'not-started',
      message: 'Start this site once, then update it.'
    })
    // It can still be running from an older MoodleDocks, which didn't write the marker
    expect(await updateSite({ ...request, wasRunning: true }, steps)).toMatchObject({
      status: 'not-started',
      message: 'Stop this site and start it again, then update it.'
    })
    expect(calls).toEqual([])
  })

  it('leaves no update file behind when it cannot be written', async () => {
    // A folder in its place makes the rename fail, as a full disk makes the write fail.
    await fs.mkdir(join(path, '.moodledocks', 'update.json', 'x'), { recursive: true })
    await expect(writeUpdateFile(path, { from: '5.3.1', to: '5.3.2' })).rejects.toThrow()
    expect(await fs.readdir(join(path, '.moodledocks'))).toEqual(['update.json'])
  })

  it('takes an update file it cannot read for a problem, and not for a cut-off update', async () => {
    await fs.mkdir(join(path, '.moodledocks', 'update.json'), { recursive: true })
    await expect(interruptedUpdate(path)).rejects.toThrow('EISDIR')
  })

  it('stops at files in git that the update would remove', async () => {
    steps.compareCode = async () => ({
      edited: [],
      deleted: [],
      extra: ['mod/addon/version.php']
    })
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

  it.each(['switchToGit', 'ensureTag', 'compareCode', 'currentCommit'] as const)(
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
        'stopHelpers',
        'restoreSettings',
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
    expect(await interruptedUpdate(path)).toMatchObject({ from: '5.3.1', to: '5.3.2' })
    calls.length = 0
    await restoreInterrupted(request, steps)
    expect(calls).toEqual([
      'stop',
      'stopHelpers',
      'restoreSettings',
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
