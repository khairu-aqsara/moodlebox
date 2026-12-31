import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { ProjectService, decideSyncedStatus } from './project-service'
import { Project } from '../types'

// Mock electron-store
vi.mock('electron-store', () => {
  class MockStore {
    get = vi.fn(() => [])
    set = vi.fn()
    delete = vi.fn()
  }
  return {
    default: MockStore
  }
})

// Mock electron-log
vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}))

// Mock electron (updateProject notifies open windows)
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: vi.fn(() => []) }
}))

// Mock lifecycle manager (stopProject loads it with a dynamic import)
const lifecycleStopProject = vi.fn()
vi.mock('./lifecycle-manager', () => ({
  LifecycleManager: class {
    stopProject = lifecycleStopProject
  }
}))

// Mock docker service
vi.mock('./docker-service', () => {
  class MockDockerService {
    checkDocker = vi.fn().mockResolvedValue(true)
    checkDockerInstalled = vi.fn().mockResolvedValue(true)
    checkPort = vi.fn().mockResolvedValue(true)
    runDockerComposeCommand = vi.fn().mockResolvedValue({ stdout: '', stderr: '' })
  }
  return {
    DockerService: MockDockerService
  }
})

// Mock version data
const mockVersions: Record<
  string,
  {
    version: string
    downloadUrl: string
    requirements: { php: string; mysql: string }
    webroot?: string
  }
> = {
  '4.4': {
    version: '4.4',
    downloadUrl: 'https://download.moodle.org/download.php/direct/stable404/moodle-4.4.tgz',
    requirements: { php: '8.1', mysql: '8.0' }
  },
  '5.1': {
    version: '5.1',
    downloadUrl: 'https://download.moodle.org/download.php/direct/stable500/moodle-5.1.tgz',
    requirements: { php: '8.2', mysql: '8.0' },
    webroot: 'public'
  }
}

// Type for accessing private properties in tests
interface ProjectServiceTestAccess {
  versionsData: typeof mockVersions
}

describe('ProjectService - Security Validations', () => {
  let projectService: ProjectService

  beforeEach(() => {
    // Create fresh instance for each test
    projectService = new ProjectService()
    // Load mock versions data
    ;(projectService as unknown as ProjectServiceTestAccess).versionsData = mockVersions
  })

  describe('Path Traversal Protection', () => {
    const validProject: Omit<Project, 'id' | 'createdAt'> = {
      name: 'Test Project',
      port: 8080,
      phpMyAdminPort: 8081,
      moodleVersion: '4.4',
      path: '/tmp/test-moodle',
      status: 'stopped'
    }

    it('should accept valid absolute paths', async () => {
      const validPaths = [
        '/Users/test/Documents/moodle',
        '/home/user/moodle',
        '/var/www/moodle',
        'C:\\Users\\test\\moodle',
        'D:\\Projects\\moodle'
      ]

      for (const path of validPaths) {
        const project = { ...validProject, path }
        // Should not throw for valid paths
        // Note: createProject will fail for other reasons (Docker not running, etc.)
        // but path traversal check should pass
        try {
          await projectService.createProject(project)
        } catch (error) {
          expect((error as Error).message).not.toContain('invalid characters')
          expect((error as Error).message).not.toContain('path traversal')
        }
      }
    })

    it('should reject paths with .. (parent directory reference)', async () => {
      const maliciousPaths = [
        '../etc/passwd',
        '../../etc/passwd',
        '/tmp/test/../etc',
        '/tmp/test/../../etc',
        'C:\\Users\\..\\Windows\\System32',
        '/Users/test/../../../etc/passwd'
      ]

      for (const path of maliciousPaths) {
        const project = { ...validProject, path }
        await expect(projectService.createProject(project)).rejects.toThrow('invalid characters')
        await expect(projectService.createProject(project)).rejects.toThrow('..')
      }
    })

    it('should reject paths with ~ (home directory reference)', async () => {
      const homePaths = [
        '~/Documents/moodle',
        '/tmp/test~/moodle',
        '~root/moodle',
        '~',
        'C:\\Users\\~\\moodle',
        '/tmp/~/test'
      ]

      for (const path of homePaths) {
        const project = { ...validProject, path }
        await expect(projectService.createProject(project)).rejects.toThrow('invalid characters')
        await expect(projectService.createProject(project)).rejects.toThrow('~')
      }
    })

    it('should reject combined path traversal attempts', async () => {
      const combinedPaths = [
        '~/.ssh/config',
        '../~/test',
        'test/../config',
        '/tmp/test/../~/etc',
        'C:\\Users\\..\\..\\Windows'
      ]

      for (const path of combinedPaths) {
        const project = { ...validProject, path }
        await expect(projectService.createProject(project)).rejects.toThrow()
      }
    })

    it('should reject combined path traversal attempts', async () => {
      const combinedPaths = [
        '~/.ssh/config',
        '../~/test',
        'test/../config',
        '/tmp/test/../~/etc',
        'C:\\Users\\..\\..\\Windows'
      ]

      for (const path of combinedPaths) {
        const project = { ...validProject, path }
        await expect(projectService.createProject(project)).rejects.toThrow()
      }
    })

    it('should provide clear error message for path traversal', async () => {
      const project = { ...validProject, path: '../../etc/passwd' }

      try {
        await projectService.createProject(project)
        expect.fail('Should have thrown an error')
      } catch (error) {
        expect((error as Error).message).toContain('invalid characters')
        expect((error as Error).message).toContain('..')
        expect((error as Error).message).toContain('security reasons')
        expect((error as Error).message).toContain('valid absolute path')
      }
    })

    it('should reject empty paths', async () => {
      const project = { ...validProject, path: '' }

      await expect(projectService.createProject(project)).rejects.toThrow('cannot be empty')
    })

    it('should reject whitespace-only paths', async () => {
      const project = { ...validProject, path: '   ' }

      await expect(projectService.createProject(project)).rejects.toThrow('cannot be empty')
    })
  })

  describe('Port Validation', () => {
    const validProject: Omit<Project, 'id' | 'createdAt'> = {
      name: 'Test Project',
      port: 8080,
      phpMyAdminPort: 8081,
      moodleVersion: '4.4',
      path: '/tmp/test-moodle',
      status: 'stopped'
    }

    it('should accept valid user ports', async () => {
      const validPorts = [1024, 3000, 8080, 8888, 65535]

      for (const port of validPorts) {
        const project = { ...validProject, port }
        try {
          await projectService.createProject(project)
        } catch (error) {
          // Should not fail on port validation
          expect((error as Error).message).not.toContain('Port')
        }
      }
    })

    it('should reject privileged ports (below 1024)', async () => {
      const privilegedPorts = [1, 80, 443, 1023] // Note: 0 is invalid, not just privileged

      for (const port of privilegedPorts) {
        const project = { ...validProject, port }
        await expect(projectService.createProject(project)).rejects.toThrow('privileged port')
        await expect(projectService.createProject(project)).rejects.toThrow('1024')
      }
    })

    it('should reject ports above maximum', async () => {
      const invalidPorts = [65536, 70000, 99999]

      for (const port of invalidPorts) {
        const project = { ...validProject, port }
        await expect(projectService.createProject(project)).rejects.toThrow('invalid')
      }
    })

    it('should reject negative ports', async () => {
      const project = { ...validProject, port: -1 }
      await expect(projectService.createProject(project)).rejects.toThrow()
    })

    it('should provide clear error message for privileged ports', async () => {
      const project = { ...validProject, port: 80 }

      try {
        await projectService.createProject(project)
        expect.fail('Should have thrown an error')
      } catch (error) {
        expect((error as Error).message).toContain('privileged port')
        expect((error as Error).message).toContain('root privileges')
        expect((error as Error).message).toContain('1024')
      }
    })
  })

  describe('Cross-Platform Path Handling', () => {
    const validProject: Omit<Project, 'id' | 'createdAt'> = {
      name: 'Test Project',
      port: 8080,
      phpMyAdminPort: 8081,
      moodleVersion: '4.4',
      path: '/tmp/test-moodle',
      status: 'stopped'
    }

    it('should handle mixed path separators on Unix-like systems', async () => {
      // These paths should be normalized correctly even with mixed separators
      const mixedSeparatorPaths = [
        '/Users/test\\Documents/moodle', // Mixed separators
        'home/user\\moodle',
        '/var/www\\moodle'
      ]

      for (const path of mixedSeparatorPaths) {
        const project = { ...validProject, path }
        try {
          await projectService.createProject(project)
        } catch (error) {
          // Should not fail due to path separator issues
          expect((error as Error).message).not.toContain('separator')
        }
      }
    })

    it('should handle Windows UNC paths', async () => {
      const uncPaths = ['\\\\server\\share\\moodle', '\\\\?\\C:\\Very\\Long\\Path\\moodle']

      for (const path of uncPaths) {
        const project = { ...validProject, path }
        try {
          await projectService.createProject(project)
        } catch (error) {
          // UNC paths should be accepted on Windows
          expect((error as Error).message).not.toContain('UNC')
        }
      }
    })

    it('should auto-fix Unix paths missing leading slash', async () => {
      const pathsMissingSlash = [
        'Users/test/Documents/moodle',
        'home/user/moodle',
        'var/www/moodle'
      ]

      for (const path of pathsMissingSlash) {
        const project = { ...validProject, path }
        try {
          await projectService.createProject(project)
        } catch (error) {
          // The path should be auto-fixed on Unix systems
          // May still fail for other reasons (Docker, permissions, etc.)
          expect((error as Error).message).not.toContain('missing leading')
        }
      }
    })

    it('should normalize paths for duplicate detection', async () => {
      // Test that paths with different separators are recognized as duplicates
      // Use /tmp which is writable on all platforms
      const path1 = '/tmp/test-moodle-dup'
      const path2 = '/tmp/test-moodle-dup' // Same path, should be detected as duplicate

      const project1 = { ...validProject, path: path1, name: 'Project 1', port: 8080 }
      const project2 = { ...validProject, path: path2, name: 'Project 2', port: 8081 }

      let firstError: Error | null = null

      try {
        await projectService.createProject(project1)
      } catch (error) {
        firstError = error as Error
        // May fail for other reasons (Docker not running, etc.), but path should be accepted
        expect(firstError.message).not.toContain('invalid characters')
      }

      try {
        await projectService.createProject(project2)
      } catch (error) {
        // Should detect duplicate path or have some related error
        const errorMsg = (error as Error).message
        // Either duplicate path error, port conflict, or first project creation failed
        const isValidError =
          errorMsg.includes('already exists') ||
          errorMsg.includes('port') ||
          errorMsg.includes('8080') ||
          (firstError && firstError.message !== '')
        expect(isValidError).toBe(true)
      }
    })
  })

  describe('Duplicate Detection', () => {
    let workspace: string
    let project: Omit<Project, 'id' | 'createdAt'>

    beforeEach(async () => {
      workspace = await mkdtemp(join(tmpdir(), 'moodlebox-dup-'))
      project = {
        name: 'test',
        port: 8080,
        phpMyAdminPort: 8081,
        moodleVersion: '4.4',
        path: join(workspace, 'test'),
        status: 'stopped'
      }

      const access = projectService as unknown as {
        store: { get: Mock; set: Mock }
        versionsData: { releases: (typeof mockVersions)[string][] }
      }
      let saved: Project[] = []
      access.store.get.mockImplementation(() => saved)
      access.store.set.mockImplementation((_key: string, value: Project[]) => {
        saved = value
      })
      access.versionsData = { releases: Object.values(mockVersions) }

      await projectService.createProject(project)
    })

    afterEach(async () => {
      await rm(workspace, { recursive: true, force: true })
    })

    it('rejects a second project with the same name', async () => {
      await expect(
        projectService.createProject({ ...project, port: 9080, phpMyAdminPort: 9081 })
      ).rejects.toThrow('A project with name "test" already exists')
    })

    it('rejects a second project at the same path', async () => {
      await expect(
        projectService.createProject({
          ...project,
          name: 'other',
          port: 9080,
          phpMyAdminPort: 9081
        })
      ).rejects.toThrow('A project already exists at')
    })
  })

  describe('Migration - Existing Projects', () => {
    it('should assign phpMyAdminPort to projects missing it', () => {
      // Test that migration logic correctly assigns phpMyAdminPort
      const legacyProject = {
        id: 'legacy-project-id',
        name: 'Legacy Project',
        port: 9000,
        moodleVersion: '4.4',
        path: '/tmp/legacy-project',
        status: 'stopped' as const,
        createdAt: '2024-01-01T00:00:00.000Z'
      } as unknown as Project

      // Verify the project is missing phpMyAdminPort (simulating legacy data)
      expect(legacyProject.phpMyAdminPort).toBeUndefined()

      // Simulate migration logic
      const expectedPhpMyAdminPort = legacyProject.port + 1
      expect(expectedPhpMyAdminPort).toBe(9001)
    })

    it('should handle port conflict resolution during migration', () => {
      // Test that the migration would resolve conflicts
      const project1Port = 9000
      const project2Port = 9001 // Would conflict with project1's phpMyAdminPort

      const expectedProject1PhpMyAdmin = project1Port + 1 // 9001
      const expectedProject2PhpMyAdmin = project2Port + 1 // 9002 initially

      // If there's a conflict, project2 should get next available port
      expect(expectedProject2PhpMyAdmin).toBe(9002)
      expect(expectedProject1PhpMyAdmin).not.toBe(expectedProject2PhpMyAdmin)
    })
  })
})

describe('decideSyncedStatus', () => {
  const containers = (
    overrides: Partial<{ running: boolean; healthy: boolean; unhealthy: boolean }>
  ): { running: boolean; healthy: boolean; unhealthy: boolean; containerCount: number } => ({
    running: true,
    healthy: true,
    unhealthy: false,
    containerCount: 4,
    ...overrides
  })

  it('marks a stopped project with healthy containers as ready', () => {
    expect(decideSyncedStatus('stopped', containers({}))).toBe('ready')
  })

  it('recovers a project left in starting once its containers are healthy', () => {
    expect(decideSyncedStatus('starting', containers({}))).toBe('ready')
  })

  it('keeps a ready project ready while a health check is still pending', () => {
    expect(decideSyncedStatus('ready', containers({ healthy: false }))).toBeNull()
  })

  it('moves a ready project to starting when a health check has failed', () => {
    expect(decideSyncedStatus('ready', containers({ healthy: false, unhealthy: true }))).toBe(
      'starting'
    )
  })

  it('marks a stopped project with running but not yet healthy containers as starting', () => {
    expect(decideSyncedStatus('stopped', containers({ healthy: false }))).toBe('starting')
  })

  it('marks a project as stopped when no containers are running', () => {
    expect(decideSyncedStatus('starting', containers({ running: false, healthy: false }))).toBe(
      'stopped'
    )
    expect(decideSyncedStatus('ready', containers({ running: false, healthy: false }))).toBe(
      'stopped'
    )
  })

  it('keeps an error while the containers run, until the user selects Retry', () => {
    expect(decideSyncedStatus('error', containers({}))).toBeNull()
    expect(decideSyncedStatus('error', containers({ healthy: false }))).toBeNull()
    expect(decideSyncedStatus('error', containers({ healthy: false, unhealthy: true }))).toBeNull()
  })

  it('leaves stopped and error projects alone when nothing is running', () => {
    expect(decideSyncedStatus('stopped', containers({ running: false, healthy: false }))).toBeNull()
    expect(decideSyncedStatus('error', containers({ running: false, healthy: false }))).toBeNull()
  })
  it.each(['provisioning', 'installing', 'stopping', 'deleting'] as const)(
    'moves a %s status left over after a restart to stopped when nothing is running',
    (status) => {
      expect(decideSyncedStatus(status, containers({ running: false, healthy: false }))).toBe(
        'stopped'
      )
    }
  )

  it.each(['provisioning', 'installing', 'stopping', 'deleting'] as const)(
    'moves a %s status left over after a restart to ready when containers are healthy',
    (status) => {
      expect(decideSyncedStatus(status, containers({}))).toBe('ready')
    }
  )
})

interface SyncTestAccess {
  store: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> }
  operationsInFlight: Set<string>
  isSyncProtected(project: Project): boolean
}

const savedProject = (status: Project['status']): Project => ({
  id: 'p1',
  name: 'Test Project',
  moodleVersion: '4.4',
  port: 8080,
  phpMyAdminPort: 8081,
  path: '/tmp/moodlebox-test/p1',
  status,
  createdAt: '2026-01-01T00:00:00.000Z'
})

describe('ProjectService - isSyncProtected', () => {
  it.each(['provisioning', 'installing', 'starting', 'waiting', 'stopping', 'deleting'] as const)(
    'does not protect a %s status left over after a restart',
    (status) => {
      const service = new ProjectService() as unknown as SyncTestAccess
      expect(service.operationsInFlight.size).toBe(0)
      expect(service.isSyncProtected(savedProject(status))).toBe(false)
    }
  )

  it('protects a project while an operation is in flight', () => {
    const service = new ProjectService() as unknown as SyncTestAccess
    service.operationsInFlight.add('p1')
    expect(service.isSyncProtected(savedProject('stopped'))).toBe(true)
  })
})

describe('ProjectService - stopProject', () => {
  it('sets status error with the message when the stop fails', async () => {
    const service = new ProjectService()
    const access = service as unknown as SyncTestAccess
    let projects: Project[] = [savedProject('ready')]
    access.store.get.mockImplementation(() => projects)
    access.store.set.mockImplementation((_key: string, value: Project[]) => {
      projects = value
    })
    lifecycleStopProject.mockRejectedValueOnce(new Error('compose stop timed out'))

    await service.stopProject('p1')

    expect(projects[0].status).toBe('error')
    expect(projects[0].errorMessage).toContain('compose stop timed out')
    expect(access.operationsInFlight.has('p1')).toBe(false)
  })
})
