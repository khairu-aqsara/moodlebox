import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { dirname, join, isAbsolute } from 'path'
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

const readCompose = (path: string): Promise<string> =>
  fs.readFile(join(path, 'docker-compose.yml'), 'utf-8')

const dbPassword = (compose: string): string | undefined =>
  compose.match(/MYSQL_PASSWORD=(\S+)/)?.[1]

describe('duplicateProject', () => {
  let workspace: string
  let service: ProjectService

  beforeEach(async () => {
    stored = []
    workspace = await fs.mkdtemp(join(tmpdir(), 'moodledocks-duplicate-'))
    service = new ProjectService()
    ;(service as unknown as { versionsData: unknown }).versionsData = {
      releases: [{ version: '5.1', requirements: { php: '8.2', mysql: '8.0' }, webroot: 'public' }]
    }
  })

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true })
  })

  it('creates the copy next to the source with its own database port and password', async () => {
    const source = await service.createProject({
      name: 'Source Site',
      moodleVersion: '5.1',
      port: 18080,
      phpMyAdminPort: 18081,
      status: 'stopped',
      path: join(workspace, 'source-site')
    })

    const copy = await service.duplicateProject(source.id, 'Copy Site', 18100)

    expect(isAbsolute(copy.path)).toBe(true)
    expect(copy.path).toBe(join(dirname(source.path), 'copy-site'))
    expect(copy.dbPort).toBeDefined()
    expect(copy.dbPort).not.toBe(source.dbPort)

    const sourceCompose = await readCompose(source.path)
    const copyCompose = await readCompose(copy.path)
    expect(copyCompose).toContain(`:${copy.dbPort}:3306"`)
    expect(copyCompose).not.toContain(`:${source.dbPort}:3306"`)
    expect(copyCompose).toContain(':18100:80"')
    expect(dbPassword(copyCompose)).toBeDefined()
    expect(dbPassword(copyCompose)).not.toBe(dbPassword(sourceCompose))
  })
})
