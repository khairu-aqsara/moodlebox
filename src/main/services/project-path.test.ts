import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ProjectService } from './project-service'

let stored: unknown[] = []

vi.mock('electron-store', () => ({
  default: class {
    get = vi.fn(() => stored)
    set = vi.fn((_key: string, value: unknown[]) => {
      stored = value
    })
  }
}))

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))

vi.mock('./docker-service', () => ({
  DockerService: class {
    checkDockerInstalled = vi.fn().mockResolvedValue(false)
    checkPort = vi.fn().mockResolvedValue(true)
  }
}))

describe('createProject site folder', () => {
  let workspace: string

  beforeEach(async () => {
    stored = []
    // realpath gives /private/var/... on macOS, which is outside the folders the app
    // recognises when a path has lost its leading slash.
    workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'moodledocks-path-')))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(workspace, { recursive: true, force: true })
  })

  it('creates the site at the absolute path it was given', async () => {
    // A path resolved from the current folder would end up in here.
    const currentFolder = join(workspace, 'current')
    await fs.mkdir(currentFolder)
    vi.spyOn(process, 'cwd').mockReturnValue(currentFolder)

    const service = new ProjectService()
    ;(service as unknown as { versionsData: unknown }).versionsData = {
      releases: [{ version: '5.1', requirements: { php: '8.2', mysql: '8.0' }, webroot: 'public' }]
    }
    const path = join(workspace, 'site')

    const project = await service.createProject({
      name: 'Site',
      moodleVersion: '5.1',
      port: 18080,
      phpMyAdminPort: 18081,
      status: 'stopped',
      path
    })

    expect(project.path).toBe(path)
    await expect(fs.access(join(path, 'docker-compose.yml'))).resolves.toBeUndefined()
    expect(await fs.readdir(currentFolder)).toEqual([])
  })
})
