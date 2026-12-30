import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Project } from '../types'
import { ProjectService } from './project-service'
import { checkForUpdate } from './update-check'
import { stopHelpers } from './site-helpers'
import { restoreInterrupted, updateSite } from './site-updater'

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
vi.mock('./site-helpers', () => ({ stopHelpers: vi.fn() }))
vi.mock('./update-check', () => ({ checkForUpdate: vi.fn() }))
vi.mock('./site-updater', async (original) => ({
  ...(await original<typeof import('./site-updater')>()),
  updateSite: vi.fn(),
  restoreInterrupted: vi.fn()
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
      releases: [{ version: '5.3', requirements: {}, composer: true }]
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
