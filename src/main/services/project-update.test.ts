import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Project } from '../types'
import { ProjectService } from './project-service'
import { checkForUpdate } from './update-check'
import { stopHelpers } from './site-helpers'
import { prepareRestore, SiteDownError, takeSnapshot } from './site-snapshot'
import { restoreInterrupted, updateSite } from './site-updater'
import { deleteSnapshot } from './snapshot'

let stored: Project[] = []
const status = (): Project['status'] => stored[0].status

vi.mock('electron-store', () => ({
  default: class {
    get = vi.fn(() => stored)
    set = vi.fn((_key: string, value: Project[]) => {
      stored = value
    })
  }
}))
vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))

const containers = vi.fn()
vi.mock('./docker-service', () => ({
  DockerService: class {
    checkDockerInstalled = vi.fn().mockResolvedValue(true)
    getProjectContainerStatus = containers
    composeDown = vi.fn()
  }
}))
const lifecycleStart = vi.fn()
vi.mock('./lifecycle-manager', () => ({
  LifecycleManager: class {
    startProject = lifecycleStart
    stopProject = vi.fn()
  }
}))
vi.mock('./site-helpers', () => ({ stopHelpers: vi.fn(async () => {}) }))
vi.mock('./update-check', () => ({ checkForUpdate: vi.fn() }))
vi.mock('./site-updater', async (original) => ({
  ...(await original<typeof import('./site-updater')>()),
  updateSite: vi.fn(),
  restoreInterrupted: vi.fn()
}))
vi.mock('./site-snapshot', async (original) => ({
  ...(await original<typeof import('./site-snapshot')>()),
  takeSnapshot: vi.fn(),
  prepareRestore: vi.fn()
}))
vi.mock('./snapshot', async (original) => ({
  ...(await original<typeof import('./snapshot')>()),
  deleteSnapshot: vi.fn()
}))
const startContainers = vi.fn()
vi.mock('./update-steps', () => ({
  createUpdateSteps: () => ({ startContainers, finishStart: vi.fn() })
}))

const available = {
  status: 'available' as const,
  installed: '5.3.1',
  latest: '5.3.2',
  branch: '5.3',
  snapshotBytes: 1,
  switchesToGit: false
}
const INTERRUPTED = 'The update was interrupted. Select Retry to restore the site to 5.3.1.'

describe('ProjectService updates', () => {
  let path: string
  let service: ProjectService
  const interrupt = async (): Promise<void> => {
    await fs.mkdir(join(path, '.moodledocks'), { recursive: true })
    await fs.writeFile(
      join(path, '.moodledocks', 'update.json'),
      JSON.stringify({ from: '5.3.1', to: '5.3.2' })
    )
  }

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-project-update-'))
    stored = [
      {
        id: 'p1',
        name: 'demo',
        moodleVersion: '5.3',
        port: 8080,
        phpMyAdminPort: 8081,
        status: 'ready',
        path,
        createdAt: '2026-12-01T00:00:00.000Z'
      }
    ]
    service = new ProjectService()
    ;(service as unknown as { versionsData: unknown }).versionsData = {
      releases: [
        {
          version: '5.3',
          requirements: {},
          composer: true,
          webroot: 'public',
          type: 'lts',
          upgradeFrom: '4.4'
        },
        {
          version: '5.1',
          requirements: {},
          composer: true,
          webroot: 'public',
          type: 'stable',
          upgradeFrom: '4.2.3'
        },
        { version: '4.5', requirements: {}, composer: false, type: 'lts', upgradeFrom: '4.1.2' },
        {
          version: 'main',
          requirements: {},
          composer: true,
          webroot: 'public',
          type: 'development',
          branch: 'main',
          upgradeFrom: '4.4'
        }
      ]
    }
    containers.mockResolvedValue({ running: true, healthy: true, containerCount: 4 })
    vi.mocked(checkForUpdate).mockResolvedValue(available)
    vi.mocked(updateSite).mockResolvedValue({ status: 'updated' })
  })
  afterEach(async () => {
    vi.clearAllMocks()
    await fs.rm(path, { recursive: true, force: true })
  })

  it('updates to the release that its own check found, and leaves the site running', async () => {
    stored[0].status = 'stopped'
    vi.mocked(updateSite).mockImplementation(async () => {
      expect(status()).toBe('updating')
      return { status: 'updated' }
    })
    expect(await service.updateSite('p1')).toEqual({ status: 'updated' })
    expect(vi.mocked(updateSite).mock.calls[0][0]).toMatchObject({
      path,
      from: '5.3.1',
      to: '5.3.2',
      composer: true,
      wasRunning: false
    })
    expect(status()).toBe('ready')
  })

  it('returns the check when there is no update, with the status as it was', async () => {
    vi.mocked(checkForUpdate).mockResolvedValue({ status: 'unreachable' })
    expect(await service.updateSite('p1')).toEqual({ status: 'unreachable' })
    expect(updateSite).not.toHaveBeenCalled()
    expect(status()).toBe('ready')
  })

  it.each(['ready', 'stopped'] as const)(
    'puts a %s site back when files were edited',
    async (s) => {
      stored[0].status = s
      vi.mocked(updateSite).mockResolvedValue({ status: 'edited', files: ['a.php'] })
      await service.updateSite('p1')
      expect(status()).toBe(s)
    }
  )

  it('shows a restored site as running', async () => {
    vi.mocked(updateSite).mockResolvedValue({ status: 'restored', installed: '5.3.1' })
    await service.updateSite('p1')
    expect(status()).toBe('ready')
  })

  it.each(['ready', 'stopped'] as const)('keeps a site %s when no update started', async (s) => {
    stored[0].status = s
    vi.mocked(updateSite).mockResolvedValue({
      status: 'not-started',
      installed: '5.3.1',
      message: 'disk full'
    })
    await service.updateSite('p1')
    expect(status()).toBe(s)
  })

  it('refuses to update an interrupted site, which would overwrite its snapshot', async () => {
    stored[0].status = 'stopped'
    await interrupt()
    await expect(service.updateSite('p1')).rejects.toThrow(INTERRUPTED)
    expect(updateSite).not.toHaveBeenCalled()
  })

  it('keeps the error when the user stops an interrupted site', async () => {
    stored[0].status = 'error'
    await interrupt()
    await service.stopProject('p1')
    expect(stored[0]).toMatchObject({ status: 'error', errorMessage: INTERRUPTED })
  })

  it('runs one restore when Retry is selected twice, and refuses Delete and Stop', async () => {
    stored[0].status = 'error'
    await interrupt()
    const first = service.startProject('p1')
    for (const action of ['startProject', 'stopProject', 'deleteProject'] as const) {
      await expect(service[action]('p1')).rejects.toThrow('still running')
    }
    await first
    expect(restoreInterrupted).toHaveBeenCalledOnce()
  })

  it('keeps a result the user has to see until they close it', async () => {
    vi.mocked(updateSite).mockResolvedValue({ status: 'restored', installed: '5.3.1' })
    await service.updateSite('p1')
    expect(stored[0].updateResult).toEqual({ status: 'restored', installed: '5.3.1' })
    service.clearUpdateResult('p1')
    expect(stored[0].updateResult).toBeUndefined()
  })

  it.each(['updated', 'error'] as const)('keeps no result for %s', async (result) => {
    if (result === 'error') vi.mocked(updateSite).mockRejectedValue(new Error('no'))
    await service.updateSite('p1')
    expect(stored[0].updateResult).toBeUndefined()
  })

  it('refuses Stop while a start is running, so two operations never overlap', async () => {
    stored[0].status = 'error'
    const start = service.startProject('p1')
    await expect(service.stopProject('p1')).rejects.toThrow('still running')
    await start
  })

  it('stops copies that are still running before it deletes a site', async () => {
    stored[0].status = 'stopped'
    vi.mocked(stopHelpers).mockRejectedValue(new Error('no Docker'))
    await service.deleteProject('p1')
    expect(stopHelpers).toHaveBeenCalledWith(path)
    expect(stored).toEqual([])
  })

  it('leaves the status alone when it cannot read whether an update was cut off', async () => {
    await fs.mkdir(join(path, '.moodledocks', 'update.json'), { recursive: true })
    await service.syncProjectStates(true)
    expect(status()).toBe('ready')
    await expect(service.updateSite('p1')).rejects.toThrow('EISDIR')
    expect(updateSite).not.toHaveBeenCalled()
    vi.mocked(updateSite).mockResolvedValue({ status: 'updated' })
    await fs.rm(join(path, '.moodledocks'), { recursive: true })
    expect(await service.updateSite('p1')).toEqual({ status: 'updated' })
  })

  it('keeps a site on "deleting" when Delete interrupts a start', async () => {
    stored[0].status = 'stopped'
    let failStart = (): void => {}
    lifecycleStart.mockImplementationOnce(
      (_project, _version, onStatus) =>
        new Promise<void>((_resolve, reject) => {
          failStart = () => {
            onStatus('error', 'git was stopped')
            reject(new Error('git was stopped'))
          }
        })
    )
    const start = service.startProject('p1')
    await vi.waitFor(() => expect(lifecycleStart).toHaveBeenCalled())
    let finishDelete = (): void => {}
    vi.mocked(stopHelpers).mockReturnValueOnce(new Promise((resolve) => (finishDelete = resolve)))
    const remove = service.deleteProject('p1')
    failStart()
    await start
    expect(status()).toBe('deleting')
    await expect(service.startProject('p1')).rejects.toThrow('still running')
    finishDelete()
    await remove
    expect(stored).toEqual([])
  })

  it('refuses Delete from the first moment of an update', async () => {
    const update = service.updateSite('p1')
    await expect(service.deleteProject('p1')).rejects.toThrow('still running')
    expect(await update).toEqual({ status: 'updated' })
  })

  describe('snapshots', () => {
    const write = async (file: string, text: string): Promise<void> => {
      await fs.mkdir(join(path, file, '..'), { recursive: true })
      await fs.writeFile(join(path, file), text)
    }
    const installed = (release: string): Promise<void> =>
      write('moodlecode/version.php', `<?php\n$release  = '${release} (Build: 20261207)';\n`)
    beforeEach(async () => {
      await installed('5.3.2')
      await write(
        '.snapshot/snapshot.json',
        '{"release":"4.5.17","commit":"old","createdAt":"2026-12-30T01:00:00.000Z"}'
      )
      await write('.snapshot/code.tar', '')
    })

    it.each(['ready', 'stopped'] as const)('leaves a %s site as it was', async (s) => {
      stored[0].status = s
      vi.mocked(takeSnapshot).mockImplementationOnce(async (request) => {
        request.onStep('snapshot', 'Saving a snapshot...')
        expect(stored[0]).toMatchObject({ status: 'updating', progress: { phase: 'snapshot' } })
      })
      await service.takeSnapshot('p1')
      expect(vi.mocked(takeSnapshot).mock.calls[0][0]).toMatchObject({
        path,
        release: '5.3.2',
        wasRunning: s === 'ready'
      })
      expect(status()).toBe(s)
      expect(stored[0].progress).toBeUndefined()
    })

    it('gives the site its status back when no snapshot could be saved', async () => {
      vi.mocked(takeSnapshot).mockImplementationOnce(async (request) => {
        request.onStep('snapshot', 'Saving a snapshot...')
        throw new Error('disk full')
      })
      await expect(service.takeSnapshot('p1')).rejects.toThrow('disk full')
      expect(status()).toBe('ready')
    })

    it('shows the error on the card when the site stayed down', async () => {
      vi.mocked(takeSnapshot).mockRejectedValueOnce(new SiteDownError('port in use'))
      await service.takeSnapshot('p1')
      expect(stored[0]).toMatchObject({ status: 'error', errorMessage: 'port in use' })
    })

    it('takes no snapshot of a site with an error', async () => {
      stored[0].status = 'error'
      await expect(service.takeSnapshot('p1')).rejects.toThrow('current status')
      expect(takeSnapshot).not.toHaveBeenCalled()
    })

    it.each(['takeSnapshot', 'restoreSnapshot', 'deleteSnapshot'] as const)(
      'refuses %s while the site needs its snapshot, or is busy',
      async (action) => {
        await interrupt()
        await expect(service[action]('p1')).rejects.toThrow(INTERRUPTED)
        await fs.rm(join(path, '.moodledocks'), { recursive: true })
        const update = service.updateSite('p1')
        await expect(service[action]('p1')).rejects.toThrow('still running')
        await update
        for (const step of [takeSnapshot, prepareRestore, restoreInterrupted, deleteSnapshot]) {
          expect(step).not.toHaveBeenCalled()
        }
      }
    )

    it('restores the site, starts it and remembers its older version', async () => {
      stored[0].status = 'error'
      stored[0].errorMessage = 'broken add-on'
      vi.mocked(restoreInterrupted).mockImplementationOnce(() => installed('4.5.17'))
      await service.restoreSnapshot('p1')
      expect(startContainers).toHaveBeenCalledOnce()
      expect(stored[0]).toMatchObject({ status: 'ready', moodleVersion: '4.5' })
      expect(stored[0].errorMessage).toBeUndefined()
    })

    it('remembers that a snapshot is of main, although it can have a stable name', async () => {
      const file = join(path, '.snapshot', 'snapshot.json')
      const meta = JSON.parse(await fs.readFile(file, 'utf8'))
      await fs.writeFile(file, JSON.stringify({ ...meta, onMain: true }))
      vi.mocked(restoreInterrupted).mockImplementationOnce(() => installed('5.3+'))
      await service.restoreSnapshot('p1')
      expect(stored[0].moodleVersion).toBe('main')
    })

    it('keeps the error of the site when a check stops the restore', async () => {
      stored[0].status = 'error'
      stored[0].errorMessage = 'broken add-on'
      vi.mocked(prepareRestore).mockImplementationOnce(async (request) => {
        request.onStep('restore', 'Preparing...')
        throw new Error('no longer there')
      })
      await expect(service.restoreSnapshot('p1')).rejects.toThrow('no longer there')
      expect(stored[0]).toMatchObject({ status: 'error', errorMessage: 'broken add-on' })
      expect(restoreInterrupted).not.toHaveBeenCalled()
    })

    it('shows a restore that failed on the card, where Retry finishes it', async () => {
      vi.mocked(restoreInterrupted).mockRejectedValueOnce(new Error('could not be restored'))
      await service.restoreSnapshot('p1')
      expect(stored[0]).toMatchObject({ status: 'error', errorMessage: 'could not be restored' })
      expect(startContainers).not.toHaveBeenCalled()
    })

    it("does not restore a snapshot without the site's add-ons", async () => {
      await fs.rm(join(path, '.snapshot', 'code.tar'))
      await expect(service.restoreSnapshot('p1')).rejects.toThrow('no copy of')
      expect(prepareRestore).not.toHaveBeenCalled()
    })

    it('starts the version of the snapshot when Retry finishes a restore', async () => {
      await write('.moodledocks/update.json', '{"from":"4.5.17","to":"","restoring":"new"}')
      await service.syncProjectStates(true)
      expect(stored[0].errorMessage).toBe(
        'The restore was interrupted. Select Retry to restore the site to 4.5.17.'
      )
      vi.mocked(restoreInterrupted).mockImplementationOnce(() => installed('4.5.17'))
      await service.startProject('p1')
      expect(lifecycleStart.mock.calls[0][1]).toMatchObject({ version: '4.5' })
      expect(stored[0].moodleVersion).toBe('4.5')
    })

    it('stops copies that a closed app left behind before it starts a site', async () => {
      stored[0].status = 'stopped'
      lifecycleStart.mockImplementationOnce(async () => {
        expect(stopHelpers).toHaveBeenCalledWith(path)
      })
      await service.startProject('p1')
      expect(lifecycleStart).toHaveBeenCalledOnce()
    })

    it.each(['startProject', 'updateSite', 'takeSnapshot'] as const)(
      'gives the site its own compose file back before %s, after a restore that never began',
      async (action) => {
        if (action === 'startProject') stored[0].status = 'stopped'
        await write('docker-compose.yml', 'old')
        await write('docker-compose.yml.before-restore', 'mine')
        await service[action]('p1')
        expect(await fs.readFile(join(path, 'docker-compose.yml'), 'utf8')).toBe('mine')
      }
    )

    it('deletes the snapshot of a site that keeps running', async () => {
      await service.deleteSnapshot('p1')
      expect(deleteSnapshot).toHaveBeenCalledWith(path)
      expect(status()).toBe('ready')
    })
  })

  describe('to a newer version', () => {
    const current = {
      status: 'current' as const,
      installed: '4.5.17',
      latest: '4.5.17',
      branch: '4.5',
      upgrades: {
        versions: [
          { version: '5.1', release: '5.1.10', lts: false },
          { version: '5.3', release: '5.3.2', lts: true }
        ],
        switchesToGit: false
      }
    }
    beforeEach(() => {
      stored[0].moodleVersion = '4.5'
      vi.mocked(checkForUpdate).mockResolvedValue(current)
    })

    it('upgrades to the version the user chose and remembers it', async () => {
      expect(await service.updateSite('p1', undefined, '5.3')).toEqual({ status: 'updated' })
      expect(vi.mocked(updateSite).mock.calls[0][0]).toMatchObject({
        from: '4.5.17',
        to: '5.3.2',
        composer: true,
        newVersion: true,
        newLayout: true
      })
      expect(stored[0].moodleVersion).toBe('5.3')
    })

    it('runs Composer for a point update of a site that was upgraded by hand', async () => {
      vi.mocked(checkForUpdate).mockResolvedValue(available)
      await service.updateSite('p1')
      expect(vi.mocked(updateSite).mock.calls[0][0]).toMatchObject({ composer: true })
    })

    it('keeps the version when the site was restored', async () => {
      vi.mocked(updateSite).mockResolvedValue({ status: 'restored', installed: '4.5.17' })
      await service.updateSite('p1', undefined, '5.3')
      expect(stored[0].moodleVersion).toBe('4.5')
    })

    it('keeps the layout between versions that both use the public folder', async () => {
      vi.mocked(checkForUpdate).mockResolvedValue({
        ...current,
        installed: '5.1.10',
        latest: '5.1.10',
        branch: '5.1'
      })
      // Stored as 4.5: the user upgraded the code to 5.1 by hand
      await service.updateSite('p1', undefined, '5.3')
      expect(vi.mocked(updateSite).mock.calls[0][0]).toMatchObject({ newLayout: false })
    })

    it.each([
      ['a site that has to go to its latest point release first', available, '5.3'],
      ['no version, on a site that has no update', current, undefined]
    ])('changes nothing for %s', async (_case, check, target) => {
      vi.mocked(checkForUpdate).mockResolvedValue(check)
      expect(await service.updateSite('p1', undefined, target)).toEqual(check)
      expect(updateSite).not.toHaveBeenCalled()
      expect(status()).toBe('ready')
    })
  })

  it('knows while an update is running, so the app can ask before it quits', async () => {
    vi.mocked(updateSite).mockImplementation(async () => {
      expect(service.isUpdating()).toBe(true)
      return { status: 'updated' }
    })
    await service.updateSite('p1')
    expect(service.isUpdating()).toBe(false)
  })

  it('shows an error when the restore failed', async () => {
    vi.mocked(updateSite).mockRejectedValue(new Error('could not be restored'))
    expect(await service.updateSite('p1')).toEqual({ status: 'error' })
    expect(stored[0]).toMatchObject({ status: 'error', errorMessage: 'could not be restored' })
  })

  it('refuses every other operation while a site is updating', async () => {
    let finish = (): void => {}
    vi.mocked(updateSite).mockImplementation(
      () => new Promise((resolve) => (finish = () => resolve({ status: 'updated' })))
    )
    const update = service.updateSite('p1')
    await vi.waitFor(() => expect(updateSite).toHaveBeenCalled())
    for (const action of ['startProject', 'stopProject', 'deleteProject', 'updateSite'] as const) {
      await expect(service[action]('p1')).rejects.toThrow('still running')
    }
    await service.syncProjectStates(true)
    expect(status()).toBe('updating')
    finish()
    await update
    expect(status()).toBe('ready')
  })

  describe('main', () => {
    const development = (): unknown => vi.mocked(checkForUpdate).mock.calls[0][5]
    const request = (): unknown => vi.mocked(updateSite).mock.calls[0][0]
    const [from, to] = ['6.0dev (Build: 20261208)', '6.0dev (Build: 20261215)']

    it('is only offered when the setting is on', async () => {
      await service.checkForUpdate('p1')
      expect(development()).toBeUndefined()
      vi.mocked(checkForUpdate).mockClear()
      const { versionsData } = service as unknown as { versionsData: unknown }
      service = new ProjectService(() => true)
      Object.assign(service, { versionsData })
      await service.checkForUpdate('p1')
      expect(development()).toMatchObject({ version: 'main', branch: 'main', installed: false })
    })

    it('updates a site on main to the build of the check, with the setting off', async () => {
      stored[0].moodleVersion = 'main'
      const found = { ...available, installed: from, latest: to, branch: 'main', commit: 'abc' }
      vi.mocked(checkForUpdate).mockResolvedValue(found)
      expect(await service.updateSite('p1')).toEqual({ status: 'updated' })
      expect(development()).toMatchObject({ installed: true })
      expect(request()).toMatchObject({ from, to, fromBranch: 'main', commit: 'abc' })
      expect(request()).toMatchObject({ newVersion: true, newLayout: false, composer: true })
      expect(stored[0].moodleVersion).toBe('main')
    })

    it('says so when main cannot be found any more', async () => {
      const current = { status: 'current' as const, installed: '5.3.2', latest: '5.3.2' }
      vi.mocked(checkForUpdate).mockResolvedValue({ ...current, branch: '5.3' })
      expect(await service.updateSite('p1', undefined, 'main')).toMatchObject({
        status: 'not-started',
        message: expect.stringContaining('Moodle main is not available')
      })
      expect(updateSite).not.toHaveBeenCalled()
      expect(status()).toBe('ready')
    })

    it.each([
      ['5.3', '5.3', 'main', { fromBranch: undefined, commit: 'abc' }],
      ['main', 'main', '5.3', { fromBranch: 'main', commit: undefined }]
    ])('moves a site from %s to another version', async (stays, branch, version, expected) => {
      stored[0].moodleVersion = stays
      vi.mocked(checkForUpdate).mockResolvedValue({
        status: 'current',
        installed: 'x',
        latest: 'x',
        branch,
        upgrades: {
          versions: [{ version, release: 'y', lts: false, commit: expected.commit }],
          switchesToGit: false
        }
      })
      await service.updateSite('p1', undefined, version)
      expect(request()).toMatchObject({ to: 'y', newVersion: true, ...expected })
      expect(stored[0].moodleVersion).toBe(version)
    })
  })

  it.each(['error', 'starting'] as const)('refuses to update a site in status %s', async (s) => {
    stored[0].status = s
    await expect(service.updateSite('p1')).rejects.toThrow()
    expect(updateSite).not.toHaveBeenCalled()
  })

  it('shows an interrupted update as an error, although the containers are healthy', async () => {
    stored[0].status = 'updating'
    await interrupt()
    await service.syncProjectStates(true)
    expect(stored[0]).toMatchObject({ status: 'error', errorMessage: INTERRUPTED })
  })

  it('restores an interrupted site before it starts', async () => {
    stored[0].status = 'error'
    await interrupt()
    vi.mocked(restoreInterrupted).mockImplementation(async () => {
      expect(lifecycleStart).not.toHaveBeenCalled()
      expect(status()).toBe('updating')
    })
    await service.startProject('p1')
    expect(restoreInterrupted).toHaveBeenCalledOnce()
    expect(lifecycleStart).toHaveBeenCalledOnce()
  })

  it('does not start a site that could not be restored', async () => {
    stored[0].status = 'error'
    await interrupt()
    vi.mocked(restoreInterrupted).mockRejectedValue(new Error('could not be restored'))
    await service.startProject('p1')
    expect(lifecycleStart).not.toHaveBeenCalled()
    expect(stored[0]).toMatchObject({ status: 'error', errorMessage: 'could not be restored' })
  })
})
