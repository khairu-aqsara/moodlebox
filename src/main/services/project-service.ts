import { Project, VersionsData, ProgressInfo, MoodleVersion } from '../types'
import { promises as fs, createWriteStream, existsSync, WriteStream } from 'fs'
import { spawn, ChildProcess } from 'child_process'
import { DockerService, ContainerStatusSummary } from './docker-service'
import { ComposeGenerator, HOST_BIND_ADDRESS, bindPortsToLocalhost } from './compose-generator'
import { BrowserWindow } from 'electron'
import Store from 'electron-store'
import log from 'electron-log'
import { getAssetPath } from '../utils/asset-path'
import { join, sep, resolve, dirname } from 'path'
import { MAIN_VERSION, PROJECT_SYNC, PORTS } from '../constants'
import type { SnapshotInfo, UpdateResult } from '../types'
import { stopHelpers } from './site-helpers'
import {
  interruptedUpdate,
  restoreInterrupted,
  updateFile,
  updateSite,
  type InterruptedUpdate,
  type UpdateRequest
} from './site-updater'
import { readInstalledRelease } from './installed-release'
import { prepareRestore, SiteDownError, takeSnapshot } from './site-snapshot'
import { newerVersions, stableVersionsFrom } from './site-version'
import { codeArchive, deleteSnapshot, readSnapshot, undoSnapshotCompose } from './snapshot'
import { readSnapshotInfo } from './snapshot-info'
import { checkForUpdate, type DevelopmentOptions, type UpdateCheck } from './update-check'

const interruptedMessage = (update: InterruptedUpdate): string =>
  `The ${update.restoring ? 'restore' : 'update'} was interrupted. Select Retry to restore the site to ${update.from}.`

interface ProjectStoreSchema {
  projects: Project[]
}

// Type-safe wrapper for electron-store to handle type definition issues
type TypedStore = Store<ProjectStoreSchema> & {
  get<K extends keyof ProjectStoreSchema>(key: K): ProjectStoreSchema[K]
  set<K extends keyof ProjectStoreSchema>(key: K, value: ProjectStoreSchema[K]): void
}

/**
 * Decide what a background sync should change a project's status to, given its
 * containers. Returns null when the status should be left alone.
 *
 * A project already marked ready stays ready while a container's first health check
 * is still pending ("starting"); only a failed health check moves it back. Without
 * this, a sync that ran a few seconds after the containers started (for example when
 * the window regained focus after "Open browser") flipped a working site to starting.
 *
 * An error stays until the user selects Retry. Containers can be healthy while Moodle
 * itself can't be reached, so their state doesn't show that the problem is solved.
 */
export function decideSyncedStatus(
  current: Project['status'],
  containers: ContainerStatusSummary
): Project['status'] | null {
  if (current === 'error') return null
  if (containers.running && containers.healthy) {
    return current === 'ready' ? null : 'ready'
  }
  if (containers.running) {
    if (current === 'ready' && !containers.unhealthy) return null
    if (current === 'starting' || current === 'waiting') return null
    return 'starting'
  }
  if (current === 'stopped') return null
  return 'stopped'
}

// The log of the last start, kept in the project folder so the logs dialog can show
// why a start or an installation failed after the app sends its lines to the window.
const START_LOG_DIR = '.moodledocks'
const START_LOG_FILE = join(START_LOG_DIR, 'start.log')

/**
 * Open a new start log for the project. Returns null when the project folder is missing,
 * so the start can still report "Project folder not found" instead of creating the folder.
 */
async function openStartLog(projectPath: string): Promise<WriteStream | null> {
  try {
    await fs.mkdir(join(projectPath, START_LOG_DIR))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null
  }
  const stream = createWriteStream(join(projectPath, START_LOG_FILE))
  stream.on('error', (error) => log.warn('Could not write the start log:', error))
  return stream
}

export class ProjectService {
  private store: TypedStore
  private composeGenerator: ComposeGenerator
  private dockerService: DockerService
  private versionsData: VersionsData | null = null
  private syncDebounceTimer: NodeJS.Timeout | null = null
  private lastDockerStatus: boolean | null = null
  private lastSyncTime: number = 0

  /**
   * Projects with a start/stop/delete call currently running in this process.
   * Sync never touches these. The saved status alone does not protect a project:
   * a busy status with no operation in flight is left over from a previous sync,
   * a failed operation or an app quit, so sync re-checks it against Docker.
   * A new process has no operations in flight, so startup checks every project.
   */
  private readonly operationsInFlight = new Set<string>()
  private readonly SYNC_DEBOUNCE_MS = PROJECT_SYNC.DEBOUNCE_MS
  private readonly SYNC_COOLDOWN_MS = PROJECT_SYNC.COOLDOWN_MS

  /** Projects that are updating or being restored. Nothing else may touch these. */
  private readonly updating = new Set<string>()

  /** Projects being deleted. A start that is cut off by this must not change them any more. */
  private readonly deleting = new Set<string>()

  /** True while a site is updating or being restored; quitting now would cut that off. */
  isUpdating(): boolean {
    return this.updating.size > 0
  }

  private assertNotUpdating(id: string): void {
    if (this.updating.has(id)) throw new Error('Another operation is still running for this site.')
  }

  private isSyncProtected(project: Project): boolean {
    return this.operationsInFlight.has(project.id)
  }

  /** `showDevelopmentVersions` is the user's setting; a site that is on main works without it. */
  constructor(private readonly showDevelopmentVersions: () => boolean = () => false) {
    const rawStore = new Store<ProjectStoreSchema>({
      defaults: {
        projects: []
      }
    })
    // Type assertion with runtime validation
    this.store = rawStore as TypedStore
    this.composeGenerator = new ComposeGenerator()
    this.dockerService = new DockerService()

    // Migrate existing projects to add phpMyAdminPort if missing
    this.migrateExistingProjects()

    // Bind the published ports of existing projects to localhost
    void this.migrateComposePortBindings()
  }

  /**
   * Bind the published ports in existing docker-compose.yml files to localhost.
   *
   * Earlier versions published the Moodle, MySQL and phpMyAdmin ports on all
   * network interfaces. phpMyAdmin logs in as root automatically, so other machines
   * on the network got full database access. Files that are already migrated have
   * no port without a host address, so later runs change nothing.
   * Running containers keep the old binding until the next start.
   */
  private async migrateComposePortBindings(): Promise<void> {
    for (const project of this.store.get('projects')) {
      const composePath = join(project.path, 'docker-compose.yml')
      try {
        const original = await fs.readFile(composePath, 'utf-8')
        const { content, changed } = bindPortsToLocalhost(original)
        if (changed.length === 0) continue

        await fs.writeFile(composePath, content)
        log.info(
          `Bound ports of project "${project.name}" to ${HOST_BIND_ADDRESS} in ${composePath}: ${changed.join(', ')}`
        )
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        log.warn(
          `Could not bind ports of project "${project.name}" to ${HOST_BIND_ADDRESS}:`,
          error
        )
      }
    }
  }

  /**
   * Migrate existing projects to add phpMyAdminPort field
   *
   * This ensures backward compatibility for projects created before
   * the phpMyAdminPort field was added. For existing projects:
   * - Assigns phpMyAdminPort = port + 1 (legacy behavior)
   * - Handles port conflicts by finding next available port
   * - Updates docker-compose.yml if it exists
   *
   * This method is idempotent - safe to run multiple times.
   */
  private migrateExistingProjects(): void {
    const projects = this.getAllProjects()
    let migrationNeeded = false

    const migratedProjects = projects.map((project) => {
      // Check if project already has phpMyAdminPort
      if (project.phpMyAdminPort !== undefined) {
        return project
      }

      migrationNeeded = true
      log.info(`Migrating project "${project.name}" to add phpMyAdminPort`)

      // Assign phpMyAdminPort = port + 1 (legacy behavior)
      let phpMyAdminPort = project.port + 1

      // Check for conflicts with other projects
      const existingPorts = projects
        .filter((p) => p.id !== project.id && p.phpMyAdminPort !== undefined)
        .map((p) => p.phpMyAdminPort)

      // Find next available port if there's a conflict
      while (existingPorts.includes(phpMyAdminPort)) {
        phpMyAdminPort++
        // Safety check to prevent infinite loop
        if (phpMyAdminPort > PORTS.MAX_PORT) {
          log.warn(
            `Could not find available phpMyAdmin port for project "${project.name}", using ${project.port + 1}`
          )
          phpMyAdminPort = project.port + 1
          break
        }
      }

      log.info(`Assigned phpMyAdminPort ${phpMyAdminPort} to project "${project.name}"`)

      return {
        ...project,
        phpMyAdminPort
      }
    })

    // Save migrated projects back to store if any migrations were needed
    if (migrationNeeded) {
      this.store.set('projects', migratedProjects)
      log.info(
        `Migration completed: ${migratedProjects.filter((p) => p.phpMyAdminPort !== undefined).length} projects updated`
      )
    }
  }

  /**
   * Load Moodle version data from assets/versions.json
   *
   * This method reads the bundled versions.json file which contains:
   * - Supported Moodle versions
   * - PHP and MySQL requirements for each version
   * - Download URLs
   * - Special configuration flags (webroot, composer requirements)
   *
   * @throws {Error} If versions.json cannot be read or parsed
   *
   * @example
   * ```typescript
   * await projectService.loadVersionsData()
   * const versions = projectService.getAllVersions() // Now available
   * ```
   */
  async loadVersionsData(): Promise<void> {
    // Use standardized asset path resolution
    const versionsPath = getAssetPath('versions.json')

    log.info(`Loading versions from: ${versionsPath}`)

    try {
      const data = await fs.readFile(versionsPath, 'utf-8')
      this.versionsData = JSON.parse(data)
      log.info(`Successfully loaded ${this.versionsData?.releases?.length || 0} Moodle versions`)
    } catch (error) {
      log.error(`Failed to load versions.json from ${versionsPath}:`, error)
      throw error
    }
  }

  /**
   * Sync all projects with actual Docker container states (debounced)
   *
   * This method ensures the in-memory project states match the actual Docker container states.
   * It's automatically debounced to avoid excessive Docker queries and only syncs when Docker
   * state actually changes.
   *
   * **When to call:**
   * - On app startup (with force=true)
   * - When window gains focus (debounced automatically)
   * - After Docker state changes
   *
   * **What it does:**
   * - Checks if Docker is available
   * - For each project, checks container status via `docker compose ps`
   * - Updates project status to match reality (ready/stopped/starting/error)
   * - Handles projects that were started/stopped outside the app
   *
   * **Important:** Projects in active operation statuses (provisioning, installing, starting,
   * waiting, stopping, deleting) are skipped during sync to avoid interrupting running processes.
   * This ensures downloads, installations, and container operations complete without interference.
   *
   * @param force - If true, bypass debounce and cooldown checks (use on startup)
   *
   * @example
   * ```typescript
   * // On startup
   * await projectService.syncProjectStates(true)
   *
   * // On window focus (automatically debounced)
   * await projectService.syncProjectStates()
   * ```
   */
  async syncProjectStates(force: boolean = false): Promise<void> {
    const now = Date.now()

    // Check cooldown period (unless forced)
    if (!force && now - this.lastSyncTime < this.SYNC_COOLDOWN_MS) {
      log.debug(`Sync skipped - cooldown period (${this.SYNC_COOLDOWN_MS}ms) not elapsed`)
      return
    }

    // Clear existing debounce timer
    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer)
      this.syncDebounceTimer = null
    }

    // If not forced, debounce the sync
    if (!force) {
      return new Promise<void>((resolve) => {
        this.syncDebounceTimer = setTimeout(async () => {
          this.syncDebounceTimer = null
          await this.performSync()
          resolve()
        }, this.SYNC_DEBOUNCE_MS)
      })
    }

    // Force immediate sync
    await this.performSync()
  }

  /**
   * Internal method that performs the actual sync operation
   */
  private async performSync(): Promise<void> {
    this.lastSyncTime = Date.now()
    await this.markInterruptedUpdates()
    const projects = this.getAllProjects()

    if (projects.length === 0) {
      log.info('No projects to sync')
      return
    }

    // Check if Docker is available first
    const dockerAvailable = await this.dockerService.checkDockerInstalled()

    // Only sync if Docker status changed or if Docker is now available
    if (this.lastDockerStatus === dockerAvailable && !dockerAvailable) {
      log.debug('Docker status unchanged and not available - skipping sync')
      return
    }

    this.lastDockerStatus = dockerAvailable

    if (!dockerAvailable) {
      log.warn('Docker not available during sync - marking all projects as stopped')
      // If Docker is not running, mark all projects as stopped
      // But skip projects in active operations to avoid interrupting running processes
      for (const project of projects) {
        if (this.isSyncProtected(project)) {
          log.debug(
            `Skipping sync for project ${project.name} - status is ${project.status} (active operation, Docker check skipped)`
          )
          continue
        }

        if (project.status !== 'stopped' && project.status !== 'error') {
          this.updateProject(project.id, {
            status: 'stopped',
            statusDetail: 'Docker not running',
            errorMessage: undefined,
            progress: undefined
          })
        }
      }
      return
    }

    log.info(`Syncing ${projects.length} project(s) with Docker container states...`)

    // Parallelize Docker status checks for better performance
    const syncPromises = projects.map(async (project) => {
      try {
        // CRITICAL: Skip syncing projects that are in active operations FIRST
        // This must be checked BEFORE any file system operations to prevent interference
        // These operations should not be interrupted by sync, as they represent running processes
        // (downloads, installations, container operations, etc.)
        if (this.isSyncProtected(project)) {
          log.debug(
            `Skipping sync for project ${project.name} - status is ${project.status} (active operation)`
          )
          return
        }

        // Now safe to check project folder (after confirming no active operations)
        try {
          await fs.access(project.path)
        } catch {
          // Project folder doesn't exist, mark as stopped
          log.warn(`Project folder not found: ${project.path}`)
          if (project.status !== 'stopped') {
            this.updateProject(project.id, { status: 'stopped' })
          }
          return
        }

        // Check if docker-compose.yml exists before running Docker commands
        // This prevents Docker from accessing files in directories where extraction might be happening
        // CRITICAL: If docker-compose.yml doesn't exist, containers cannot exist, so skip entirely
        const composePath = join(project.path, 'docker-compose.yml')
        let composeExists = false
        try {
          await fs.access(composePath)
          composeExists = true
        } catch {
          // docker-compose.yml doesn't exist - project might be in early setup phase
          // Since containers cannot exist without docker-compose.yml, skip all Docker operations
          // This prevents Docker from reading the directory structure during extraction
          log.debug(
            `Skipping Docker sync for project ${project.name} - docker-compose.yml not found (project may be in setup, no containers possible)`
          )
          return
        }

        // Only proceed with Docker operations if docker-compose.yml exists
        // This ensures Docker won't interfere with file operations
        if (!composeExists) {
          return
        }

        // Check actual container status
        // At this point, we've confirmed:
        // 1. No start/stop/delete is in flight for this project, so no download,
        //    extraction or install is writing to its folder
        // 2. docker-compose.yml exists
        // It should be safe to run Docker commands
        log.debug(`Checking container status for project ${project.name} at path: ${project.path}`)
        const containerStatus = await this.dockerService.getProjectContainerStatus(project.path)
        log.debug(
          `Container status for ${project.name}: running=${containerStatus.running}, healthy=${containerStatus.healthy}, count=${containerStatus.containerCount}`
        )

        // Re-read the project: a start/stop may have begun while Docker was being queried,
        // and this sync must not overwrite the status that operation has set since.
        const latest = this.getProject(project.id)
        if (!latest || this.isSyncProtected(latest)) {
          log.debug(`Project ${project.name} changed during sync - leaving status as is`)
          return
        }

        const nextStatus = decideSyncedStatus(latest.status, containerStatus)
        if (nextStatus === null) {
          log.debug(`Project ${project.name} status ${latest.status} unchanged`)
        } else if (nextStatus === 'ready') {
          log.info(`Project ${project.name} has healthy containers - updating status to ready`)
          this.updateProject(project.id, {
            status: 'ready',
            statusDetail: `Ready at http://localhost:${latest.port}`,
            errorMessage: undefined,
            progress: undefined
          })
        } else if (nextStatus === 'starting') {
          log.info(`Project ${project.name} containers running but not healthy - updating status`)
          this.updateProject(project.id, {
            status: 'starting',
            statusDetail: 'Containers starting...',
            errorMessage: undefined,
            progress: undefined
          })
        } else {
          log.info(
            `Project ${project.name} has no running containers (count=${containerStatus.containerCount}) - updating status to stopped`
          )
          this.updateProject(project.id, {
            status: 'stopped',
            statusDetail: undefined,
            errorMessage: undefined,
            progress: undefined
          })
        }
      } catch (error) {
        log.error(`Error syncing project ${project.id}:`, error)
        // On error, mark as stopped to be safe
        // But don't interrupt active operations - they should complete on their own
        if (
          project.status !== 'stopped' &&
          project.status !== 'error' &&
          !this.isSyncProtected(project)
        ) {
          this.updateProject(project.id, { status: 'stopped' })
        } else if (this.isSyncProtected(project)) {
          log.debug(
            `Skipping error sync for project ${project.name} - status is ${project.status} (active operation)`
          )
        }
      }
    })

    // Wait for all sync operations to complete
    await Promise.all(syncPromises)

    log.info('Project state sync completed')
  }

  /**
   * An update that was cut off can leave healthy containers with a half-upgraded site, so
   * these sites get an error, which stays until the user selects Retry.
   */
  private async markInterruptedUpdates(): Promise<void> {
    for (const project of this.getAllProjects()) {
      if (this.isSyncProtected(project) || project.status === 'error') continue
      const update = await interruptedUpdate(project.path).catch((error) => {
        log.warn(`Could not check ${project.path} for an interrupted update:`, error)
        return undefined
      })
      if (!update || this.isSyncProtected(project)) continue
      this.showError(project.id, interruptedMessage(update))
    }
  }

  getAllProjects(): Project[] {
    return this.store.get('projects') || []
  }

  getProject(id: string): Project | undefined {
    const projects = this.getAllProjects()
    return projects.find((p) => p.id === id)
  }

  /**
   * Validate port number is in valid range and not reserved
   *
   * Validates that a port number:
   * - Is an integer between 1 and 65535
   * - Is not a privileged port (below 1024)
   * - Warns if it's a commonly reserved port
   *
   * @param port - Port number to validate
   * @throws {Error} If port is invalid or privileged
   *
   * @example
   * ```typescript
   * this.validatePort(8080) // OK
   * this.validatePort(80) // Throws: privileged port
   * this.validatePort(70000) // Throws: invalid range
   * ```
   */
  private validatePort(port: number): void {
    // Check valid port range
    if (!Number.isInteger(port) || port < 1 || port > PORTS.MAX_PORT) {
      throw new Error(`Port ${port} is invalid. Ports must be between 1 and ${PORTS.MAX_PORT}.`)
    }

    // Warn about well-known ports (0-1023) that require root privileges
    if (port < PORTS.MIN_PORT) {
      throw new Error(
        `Port ${port} is a privileged port (below ${PORTS.MIN_PORT}) and requires root privileges.\n\n` +
          `Please use a port between ${PORTS.MIN_PORT} and ${PORTS.MAX_PORT}.`
      )
    }

    // Common reserved ports to avoid
    if (PORTS.RESERVED_PORTS.includes(port)) {
      log.warn(
        `Port ${port} is a commonly used port. Consider using a different port to avoid conflicts.`
      )
    }
  }

  /**
   * Create a new Moodle project
   *
   * Creates a new project with the following steps:
   * 1. Validates project name, port, and path
   * 2. Checks for duplicate names/paths/ports
   * 3. Validates port availability on the system
   * 4. Generates a unique database port
   * 5. Creates project directory
   * 6. Generates docker-compose.yml with appropriate configuration
   * 7. Saves project metadata to persistent storage
   *
   * **Note:** This only creates the project structure. To actually start Moodle,
   * call `startProject()` after creation.
   *
   * @param project - Project configuration (without id and createdAt)
   * @returns The created project with generated id and createdAt timestamp
   * @throws {Error} If validation fails, port conflicts exist, or creation fails
   *
   * @example
   * ```typescript
   * const project = await projectService.createProject({
   *   name: 'My Moodle Site',
   *   moodleVersion: '5.1',
   *   port: 8080,
   *   status: 'stopped',
   *   path: '/path/to/project'
   * })
   * ```
   */
  async createProject(project: Omit<Project, 'id' | 'createdAt'>): Promise<Project> {
    // Validate port range and reserved ports
    this.validatePort(project.port)
    this.validatePort(project.phpMyAdminPort)

    // Validate and sanitize project path to prevent path traversal
    // Reject paths with traversal attempts to protect against security vulnerabilities
    if (project.path.includes('..') || project.path.includes('~')) {
      throw new Error(
        `Project path contains invalid characters.\n\n` +
          `The path "${project.path}" contains '..' or '~' which is not allowed for security reasons.\n\n` +
          `Please provide a valid absolute path without path traversal components.`
      )
    }

    // Ensure path uses proper separators (cross-platform)
    // Normalize path separators - path.join() handles this, but normalize input first
    if (!project.path || project.path.trim() === '') {
      throw new Error('Project path cannot be empty')
    }

    // Normalize path separators for cross-platform compatibility
    // Convert any path separators to the platform-specific separator. The leading ones stay,
    // because they make the path absolute; resolve() below removes any duplicates.
    let normalizedPath = project.path.split(/[/\\]/).join(sep)

    // Auto-fix paths that look absolute but are missing the leading slash/drive letter
    const isUnixLike = sep === '/'

    if (isUnixLike) {
      // On Unix-like systems, if path doesn't start with / but looks like an absolute path
      // (e.g., "Users/...", "home/...", "var/..."), add the leading slash
      if (
        !normalizedPath.startsWith('/') &&
        (normalizedPath.startsWith('Users/') ||
          normalizedPath.startsWith('home/') ||
          normalizedPath.startsWith('var/') ||
          normalizedPath.startsWith('opt/') ||
          normalizedPath.startsWith('usr/'))
      ) {
        log.warn(
          `Auto-fixing path missing leading slash: "${normalizedPath}" -> "/${normalizedPath}"`
        )
        normalizedPath = '/' + normalizedPath
      }
    } else {
      // On Windows, if path doesn't have drive letter or UNC, try to resolve it
      if (!/^[a-zA-Z]:/.test(normalizedPath) && !normalizedPath.startsWith('\\\\')) {
        // Path might be relative - resolve will make it absolute from cwd
        // But log a warning since this might not be what user intended
        log.warn(
          `Path appears to be relative, resolving from current directory: "${normalizedPath}"`
        )
      }
    }

    // Resolve the path to handle any remaining relative components (like . or ..)
    // This ensures we have a clean, absolute path
    normalizedPath = resolve(normalizedPath)

    // Final validation: ensure the resolved path is absolute
    const isAbsolute = isUnixLike
      ? normalizedPath.startsWith('/')
      : /^([a-zA-Z]:\\|\\\\)/.test(normalizedPath)

    if (!isAbsolute) {
      throw new Error(
        `Project path must be an absolute path.\n\n` +
          `Received: "${project.path}"\n` +
          `After normalization: "${normalizedPath}"\n\n` +
          `Please ensure your workspace folder is configured correctly in settings.`
      )
    }

    // Normalize path for comparison (cross-platform)
    const normalizedProjectPath = normalizedPath

    // Check for existing project with same name/path
    const existingProjects = this.getAllProjects()
    const duplicateName = existingProjects.find((p) => p.name === project.name)
    if (duplicateName) {
      throw new Error(`A project with name "${project.name}" already exists.`)
    }

    // Windows paths are case-insensitive, so compare them lowercased there
    const pathKey = (p: string): string =>
      process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p)
    const projectPathKey = pathKey(normalizedProjectPath)
    const duplicatePath = existingProjects.find((p) => pathKey(p.path) === projectPathKey)
    if (duplicatePath) {
      throw new Error(
        `A project already exists at "${normalizedProjectPath}".\n\n` +
          `Please choose a different project name or delete the existing project first.`
      )
    }

    // Check for port conflicts with existing projects
    const portConflict = existingProjects.find((p) => p.port === project.port)
    if (portConflict) {
      throw new Error(
        `Port ${project.port} is already in use by project "${portConflict.name}".\n\n` +
          `Please choose a different port (e.g., ${project.port + 1}) or stop/delete the existing project.`
      )
    }

    // Check for phpMyAdmin port conflicts with existing projects
    const phpMyAdminPortConflict = existingProjects.find(
      (p) => p.phpMyAdminPort === project.phpMyAdminPort
    )
    if (phpMyAdminPortConflict) {
      throw new Error(
        `phpMyAdmin port ${project.phpMyAdminPort} is already in use by project "${phpMyAdminPortConflict.name}".\n\n` +
          `Please choose a different port (e.g., ${project.phpMyAdminPort + 1}) or stop/delete the existing project.`
      )
    }

    // Check if phpMyAdmin port conflicts with Moodle port
    if (project.phpMyAdminPort === project.port) {
      throw new Error(
        `phpMyAdmin port ${project.phpMyAdminPort} cannot be the same as Moodle port ${project.port}.\n\n` +
          `Please choose a different port for phpMyAdmin.`
      )
    }

    // Check if port is available on the system
    const portAvailable = await this.dockerService.checkPort(project.port)
    if (!portAvailable) {
      throw new Error(
        `Port ${project.port} is already in use by another application.\n\n` +
          `Please choose a different port or stop the application using port ${project.port}.`
      )
    }

    // Check if phpMyAdmin port is available on the system
    const phpMyAdminPortAvailable = await this.dockerService.checkPort(project.phpMyAdminPort)
    if (!phpMyAdminPortAvailable) {
      throw new Error(
        `phpMyAdmin port ${project.phpMyAdminPort} is already in use by another application.\n\n` +
          `Please choose a different port or stop the application using port ${project.phpMyAdminPort}.`
      )
    }

    // Generate random port for database (10000-60000) and ensure it's unique
    // Validate database port as well
    let dbPort = Math.floor(
      Math.random() * (PORTS.DB_PORT_MAX - PORTS.DB_PORT_MIN + 1) + PORTS.DB_PORT_MIN
    )
    let attempts = 0
    while (existingProjects.some((p) => p.dbPort === dbPort) && attempts < 10) {
      dbPort = Math.floor(
        Math.random() * (PORTS.DB_PORT_MAX - PORTS.DB_PORT_MIN + 1) + PORTS.DB_PORT_MIN
      )
      attempts++
    }

    // Validate database port range
    if (dbPort < PORTS.MIN_PORT || dbPort > PORTS.MAX_PORT) {
      dbPort =
        PORTS.DB_PORT_MIN + Math.floor(Math.random() * (PORTS.DB_PORT_MAX - PORTS.DB_PORT_MIN)) // Ensure valid range
    }

    // Check if database port is available on the system
    const dbPortAvailable = await this.dockerService.checkPort(dbPort)
    if (!dbPortAvailable) {
      // Try a few more times to find an available port
      for (let i = 0; i < 10; i++) {
        dbPort = Math.floor(
          Math.random() * (PORTS.DB_PORT_MAX - PORTS.DB_PORT_MIN + 1) + PORTS.DB_PORT_MIN
        )
        const available = await this.dockerService.checkPort(dbPort)
        if (available && !existingProjects.some((p) => p.dbPort === dbPort)) {
          break
        }
      }
      // Final check - if still not available, warn but continue (Docker will handle it)
      const finalCheck = await this.dockerService.checkPort(dbPort)
      if (!finalCheck) {
        log.warn(`Database port ${dbPort} may be in use, but continuing with project creation`)
      }
    }

    const newProject: Project = {
      ...project,
      path: normalizedProjectPath, // Use normalized path
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      dbPort
    }

    // Check if project directory already exists and has containers
    // This handles the case where a previous project creation failed but containers were created
    const dockerAvailable = await this.dockerService.checkDockerInstalled()
    if (dockerAvailable) {
      try {
        // Check if project directory exists
        const dirExists = await fs
          .access(normalizedProjectPath)
          .then(() => true)
          .catch(() => false)

        if (dirExists) {
          // Check if docker-compose.yml exists (indicates containers might exist)
          const composePath = join(normalizedProjectPath, 'docker-compose.yml')
          const composeExists = await fs
            .access(composePath)
            .then(() => true)
            .catch(() => false)

          if (composeExists) {
            // Check if containers actually exist
            const containerStatus =
              await this.dockerService.getProjectContainerStatus(normalizedProjectPath)
            if (containerStatus.containerCount > 0) {
              throw new Error(
                `Docker containers already exist for this project path.\n\n` +
                  `Found ${containerStatus.containerCount} container(s) at "${normalizedProjectPath}".\n\n` +
                  `This usually means:\n` +
                  `- A previous project creation was interrupted\n` +
                  `- Containers were created manually\n` +
                  `- Another project is using this path\n\n` +
                  `Please either:\n` +
                  `1. Choose a different project name/path\n` +
                  `2. Delete the existing containers manually: docker compose down -v\n` +
                  `3. Delete the project folder and try again`
              )
            }
          }
        }
      } catch (error: unknown) {
        // If error is our custom error, re-throw it
        if (error instanceof Error && error.message?.includes('Docker containers already exist')) {
          throw error
        }
        // Otherwise, log and continue (might be a permission issue or Docker not accessible)
        log.warn(
          `Could not check for existing containers: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }

    // Create project directory (will not fail if it already exists due to recursive: true)
    await fs.mkdir(normalizedProjectPath, { recursive: true })

    // Get version data
    const version = this.versionsData?.releases.find((r) => r.version === project.moodleVersion)
    if (!version) {
      throw new Error(`Version ${project.moodleVersion} not found`)
    }

    // Generate docker-compose.yml
    const composeContent = this.composeGenerator.generate(newProject, version)
    await fs.writeFile(join(normalizedProjectPath, 'docker-compose.yml'), composeContent)

    // Create config directory and default config files
    await this.createConfigFiles(normalizedProjectPath, version, newProject.port)

    // Save to store
    const projects = this.getAllProjects()
    this.store.set('projects', [...projects, newProject])

    return newProject
  }

  updateProject(id: string, updates: Partial<Project>): void {
    if (this.deleting.has(id)) return
    const projects = this.getAllProjects()
    const updatedProjects = projects.map((p) => (p.id === id ? { ...p, ...updates } : p))
    this.store.set('projects', updatedProjects)

    // Notify renderer of project update
    const allWindows = BrowserWindow.getAllWindows()
    allWindows.forEach((window) => {
      window.webContents.send('project:updated', { id, updates })
    })
  }

  /**
   * Duplicate an existing project with a new name and port
   *
   * Creates a copy of an existing project with:
   * - New project name
   * - New port (validated and checked for conflicts)
   * - Same Moodle version
   * - Copied docker-compose.yml (with updated ports)
   *
   * **Note:** This creates a new project structure but does NOT copy:
   * - Moodle source code (will be downloaded on first start)
   * - Database data
   * - Moodledata files
   *
   * @param id - ID of the source project to duplicate
   * @param newName - Name for the new project (must be unique)
   * @param newPort - Port for the new project (must be available)
   * @returns The newly created duplicated project
   * @throws {Error} If source project not found, name/port conflicts, or duplication fails
   *
   * @example
   * ```typescript
   * const duplicated = await projectService.duplicateProject(
   *   'project-id-123',
   *   'My Moodle Site Copy',
   *   8081
   * )
   * ```
   */
  async duplicateProject(id: string, newName: string, newPort: number): Promise<Project> {
    const sourceProject = this.getProject(id)
    if (!sourceProject) throw new Error('Source project not found')

    // Validate new name and port
    const existingProjects = this.getAllProjects()
    const duplicateName = existingProjects.find((p) => p.name === newName && p.id !== id)
    if (duplicateName) {
      throw new Error(`A project with name "${newName}" already exists.`)
    }

    this.validatePort(newPort)

    const portConflict = existingProjects.find((p) => p.port === newPort)
    if (portConflict) {
      throw new Error(`Port ${newPort} is already in use by project "${portConflict.name}".`)
    }

    const portAvailable = await this.dockerService.checkPort(newPort)
    if (!portAvailable) {
      throw new Error(`Port ${newPort} is already in use by another application.`)
    }

    // Generate new project path (cross-platform)
    const projectSlug = newName.toLowerCase().replace(/\s+/g, '-')
    const newPath = join(dirname(sourceProject.path), projectSlug)

    // Check if path already exists
    const duplicatePath = existingProjects.find((p) => p.path === newPath)
    if (duplicatePath) {
      throw new Error(`A project already exists at "${newPath}".`)
    }

    // Generate phpMyAdmin port (newPort + 1, but ensure it's available)
    let phpMyAdminPort = newPort + 1
    const phpMyAdminPortConflict = existingProjects.find((p) => p.phpMyAdminPort === phpMyAdminPort)
    if (phpMyAdminPortConflict) {
      // Find next available port
      phpMyAdminPort = newPort + 2
      while (
        existingProjects.some(
          (p) => p.phpMyAdminPort === phpMyAdminPort || p.port === phpMyAdminPort
        )
      ) {
        phpMyAdminPort++
      }
    }

    // Create new project with same configuration but new name/port
    const duplicatedProject: Omit<Project, 'id' | 'createdAt'> = {
      name: newName,
      moodleVersion: sourceProject.moodleVersion,
      port: newPort,
      phpMyAdminPort,
      status: 'stopped',
      path: newPath
    }

    // Create project directory
    await fs.mkdir(newPath, { recursive: true })

    // Create the project in the store. This generates docker-compose.yml for the new port.
    const newProject = await this.createProject(duplicatedProject)

    log.info(`Project "${sourceProject.name}" duplicated as "${newName}"`)
    return newProject
  }

  async deleteProject(id: string): Promise<void> {
    const project = this.getProject(id)
    if (!project) return
    this.assertNotUpdating(id)
    if (this.deleting.has(id)) return

    this.updateProject(id, { status: 'deleting' })
    this.operationsInFlight.add(id)
    this.deleting.add(id)
    try {
      // A copy from before the app was closed could still be writing to the folder.
      await stopHelpers(project.path).catch((error) => log.warn('Could not stop helpers:', error))

      // Stop and remove containers, volumes, and networks.
      // Without the folder there is no docker-compose.yml, so compose down cannot run.
      const folderStats = await fs.stat(project.path).catch(() => null)
      if (!folderStats) {
        log.warn(`Project folder not found, skipping Docker cleanup: ${project.path}`)
      } else {
        try {
          await this.dockerService.composeDown({
            cwd: project.path,
            removeVolumes: true
          })
        } catch (error) {
          log.error('Error cleaning up Docker resources:', error)
          // Continue with deletion even if Docker cleanup fails
        }
      }

      // Delete project directory
      try {
        await fs.rm(project.path, { recursive: true, force: true })
      } catch (error) {
        log.error('Error deleting project directory:', error)
        // Continue with database deletion even if directory deletion fails
      }

      // Remove from database
      const projects = this.getAllProjects()
      this.store.set(
        'projects',
        projects.filter((p) => p.id !== id)
      )
    } finally {
      this.deleting.delete(id)
      this.operationsInFlight.delete(id)
    }
  }

  /**
   * Start a Moodle project
   *
   * Starts a project by:
   * 1. Checking Docker availability
   * 2. Downloading Moodle source (if first run)
   * 3. Starting Docker containers
   * 4. Waiting for MySQL to be healthy
   * 5. Installing Moodle (if first run)
   * 6. Configuring Moodle (disabling password policy, restoring sample course)
   * 7. Waiting for HTTP server to respond
   *
   * Progress updates are sent via the `sendLog` callback and project status updates.
   * Each log line is also written to `.moodledocks/start.log` in the project folder.
   *
   * @param id - Project ID to start
   * @param sendLog - Optional callback for log messages during startup
   * @throws {Error} If Docker not available, project not found, or startup fails
   *
   * @example
   * ```typescript
   * await projectService.startProject('project-id', (log) => {
   *   console.log(log) // "📥 Downloading Moodle source code..."
   * })
   * ```
   */
  async startProject(id: string, sendLog?: (log: string) => void): Promise<void> {
    const project = this.getProject(id)
    if (!project) throw new Error('Project not found')
    if (this.operationsInFlight.has(id)) {
      throw new Error('Another operation is still running for this site.')
    }
    this.operationsInFlight.add(id)
    // Checked before anything else can run, so Stop and Delete can't get in before the restore.
    if (existsSync(updateFile(project.path))) this.updating.add(id)
    const startLog = await openStartLog(project.path)
    const onLog = (line: string): void => {
      startLog?.write(line.endsWith('\n') ? line : `${line}\n`)
      sendLog?.(line)
    }
    try {
      this.findVersion(project)

      // Check Docker daemon
      const dockerAvailable = await this.dockerService.checkDockerInstalled()
      if (!dockerAvailable) {
        const errorMsg =
          'Docker is not installed or not running.\n\n' +
          'Please:\n' +
          '1. Install Docker Desktop from https://docker.com\n' +
          '2. Start Docker Desktop\n' +
          '3. Wait for Docker to be ready (check the Docker icon)\n' +
          '4. Try starting the project again'
        this.updateProject(id, {
          status: 'error',
          errorMessage: errorMsg,
          lastUsed: new Date().toISOString()
        })
        onLog?.(`❌ ${errorMsg}`)
        return
      }

      // A copy from before the app was closed could still be reading or replacing the site's data.
      await stopHelpers(project.path).catch((error) => log.warn('Could not stop helpers:', error))
      if (!(await this.restoreIfInterrupted(project, onLog))) return

      try {
        // Update status callback
        const onStatusUpdate = (
          status: Project['status'],
          errorMessage?: string,
          statusDetail?: string,
          progress?: ProgressInfo
        ): void => {
          const updates: Partial<Project> = { status, lastUsed: new Date().toISOString() }

          if (status === 'error' && errorMessage) {
            updates.errorMessage = errorMessage
            updates.statusDetail = undefined
            updates.progress = undefined
          } else if (status !== 'error') {
            updates.errorMessage = undefined
            updates.statusDetail = statusDetail
            updates.progress = progress
          }

          this.updateProject(id, updates)
        }

        // Use lifecycle manager for complete workflow
        const { LifecycleManager } = await import('./lifecycle-manager')
        const lifecycleManager = new LifecycleManager()

        // A restored snapshot can have another version of Moodle.
        const current = this.findVersion(this.getProject(id) ?? project)
        await lifecycleManager.startProject(project, current, onStatusUpdate, onLog)
      } catch (err: unknown) {
        // Error already handled by lifecycle manager, but ensure state is updated
        const errorMessage = err instanceof Error ? err.message : String(err)
        onLog?.(`❌ Failed to start project: ${errorMessage}`)
      }
    } finally {
      startLog?.end()
      this.updating.delete(id)
      if (!this.deleting.has(id)) this.operationsInFlight.delete(id)
    }
  }

  /** Version data, for both "5.2" (new) and "5.2.0" (legacy) stored formats */
  private findVersion(project: Project): MoodleVersion {
    const version = this.versionsData?.releases.find(
      (r) =>
        r.version === project.moodleVersion || project.moodleVersion.startsWith(r.version + '.')
    )
    if (!version) throw new Error(`Version ${project.moodleVersion} not found`)
    return version
  }

  private readonly newerVersions = (
    branch: string,
    installed: string
  ): { version: string; lts: boolean }[] =>
    newerVersions(this.versionsData?.releases ?? [], branch, installed).map((release) => ({
      version: release.version,
      lts: release.type === 'lts'
    }))

  private developmentOptions(project: Project): DevelopmentOptions | undefined {
    const releases = this.versionsData?.releases ?? []
    const main = releases.find(({ version }) => version === MAIN_VERSION)
    const installed = project.moodleVersion === MAIN_VERSION
    if (!main?.branch || !(installed || this.showDevelopmentVersions())) return undefined
    return {
      version: main.version,
      branch: main.branch,
      upgradeFrom: main.upgradeFrom,
      installed,
      stableFrom: (branch) =>
        stableVersionsFrom(releases, branch).map(({ version, type }) => ({
          version,
          lts: type === 'lts'
        }))
    }
  }

  /** Looks for a newer point release, or for newer versions when there is none. */
  async checkForUpdate(id: string): Promise<UpdateCheck> {
    const project = this.getProject(id)
    if (!project) throw new Error('Project not found')
    return checkForUpdate(
      project.path,
      () => this.checkDocker(),
      undefined,
      undefined,
      this.newerVersions,
      this.developmentOptions(project)
    )
  }

  private showUpdateStep(id: string, progress: ProgressInfo): void {
    this.updateProject(id, {
      status: 'updating',
      statusDetail: progress.message,
      errorMessage: undefined,
      progress
    })
  }

  private showError(id: string, error: unknown): void {
    this.updateProject(id, {
      status: 'error',
      errorMessage: error instanceof Error ? error.message : String(error),
      statusDetail: undefined,
      progress: undefined
    })
  }

  private async updateSteps(
    project: Project,
    onLog: (line: string) => void,
    version?: MoodleVersion
  ): Promise<Parameters<typeof updateSite>[1]> {
    const { createUpdateSteps } = await import('./update-steps')
    return createUpdateSteps(
      project,
      (step) => this.showUpdateStep(project.id, step),
      onLog,
      version
    )
  }

  /** Returns false when the site had an interrupted update and could not be restored. */
  private async restoreIfInterrupted(
    project: Project,
    onLog: (line: string) => void
  ): Promise<boolean> {
    try {
      if (!(await interruptedUpdate(project.path))) {
        await undoSnapshotCompose(project.path)
        return true
      }
      const onStep: UpdateRequest['onStep'] = (phase, message) =>
        this.showUpdateStep(project.id, { phase, message })
      onStep('restore', 'Restoring the site...')
      await restoreInterrupted(
        { path: project.path, onStep, onLog },
        await this.updateSteps(project, onLog)
      )
      await this.matchVersion(project)
      this.updating.delete(project.id)
      return true
    } catch (error) {
      this.showError(project.id, error)
      return false
    }
  }

  /**
   * Update a site to the latest point release of its Moodle version, or to a newer version
   *
   * The site ends up updated and running, or as it was before. Only when the site could not
   * be restored does it get the status error; Retry then restores it again.
   *
   * @param id - Project ID to update
   * @param sendLog - Optional callback for log messages during the update
   * @param target - A newer version, such as "5.1"; only for a site on its latest point release
   * @returns How the update ended
   * @throws {Error} If the site is missing, busy or in error
   */
  async updateSite(
    id: string,
    sendLog?: (log: string) => void,
    target?: string
  ): Promise<UpdateResult> {
    const project = this.getProject(id)
    if (!project) throw new Error('Project not found')
    if (this.operationsInFlight.has(id)) {
      throw new Error('Another operation is still running for this site.')
    }
    const before = project.status
    if (before !== 'ready' && before !== 'stopped') {
      throw new Error('Only a running or stopped site can be updated.')
    }
    const version = this.findVersion(project)

    this.operationsInFlight.add(id)
    this.updating.add(id)
    try {
      const interrupted = await interruptedUpdate(project.path)
      // An update would replace the snapshot that this site still needs.
      if (interrupted) throw new Error(interruptedMessage(interrupted))
      await undoSnapshotCompose(project.path)
    } catch (error) {
      this.updating.delete(id)
      this.operationsInFlight.delete(id)
      throw error
    }
    let updateLog: WriteStream | null = null
    try {
      this.showUpdateStep(id, { phase: 'prepare', message: 'Preparing the update...' })
      const check = await checkForUpdate(
        project.path,
        () => this.checkDocker(),
        undefined,
        // Only the dialog needs these.
        async () => ({ switchesToGit: false }),
        this.newerVersions,
        this.developmentOptions(project)
      )
      // A site goes to its latest point release first, and then to a version that is offered.
      const upgrade =
        target && check.status === 'current'
          ? check.upgrades?.versions.find((offered) => offered.version === target)
          : undefined
      // A new build of main can need other images, so it is handled as an upgrade.
      const isNewBuild = !target && check.status === 'available' && !!check.commit
      const newVersion = isNewBuild ? MAIN_VERSION : upgrade?.version
      const to = this.versionsData?.releases.find((release) => release.version === newVersion)
      const isCurrent = check.status === 'current'
      if ((!isCurrent && check.status !== 'available') || (target ? !to : isCurrent)) {
        // For example when GitHub did not answer this time; the check alone would not say so.
        const result: UpdateResult =
          target && isCurrent
            ? {
                status: 'not-started',
                installed: check.installed,
                message: `Moodle ${target} is not available at the moment. Try again later.`
              }
            : check
        this.showSettled(id, before, result)
        return result
      }

      updateLog = await openStartLog(project.path)
      const onLog = (line: string): void => {
        updateLog?.write(line.endsWith('\n') ? line : `${line}\n`)
        sendLog?.(line)
      }
      const newRelease = upgrade?.release ?? check.latest
      // The code can be newer than the project says, when the user upgraded it by hand.
      const installed =
        this.versionsData?.releases.find((release) => release.version === check.branch) ?? version
      const onMain = project.moodleVersion === MAIN_VERSION
      const outcome = await updateSite(
        {
          path: project.path,
          from: check.installed,
          to: newRelease,
          fromBranch: onMain ? check.branch : undefined,
          commit: isNewBuild ? check.commit : upgrade?.commit,
          composer: !!(to ?? installed).composer,
          newVersion: !!to,
          newLayout: !!to?.webroot && !installed.webroot,
          wasRunning: before === 'ready',
          onStep: (phase, message) => this.showUpdateStep(id, { phase, message }),
          onLog
        },
        await this.updateSteps(project, onLog, to)
      )

      if (to && outcome.status === 'updated') this.updateProject(id, { moodleVersion: to.version })
      const ran = outcome.status === 'updated' || outcome.status === 'restored'
      this.showSettled(id, ran ? 'ready' : before, outcome)
      return outcome
    } catch (error) {
      log.error(`Update of project ${project.name} failed:`, error)
      this.showError(id, error)
      return { status: 'error' }
    } finally {
      updateLog?.end()
      this.updating.delete(id)
      this.operationsInFlight.delete(id)
    }
  }

  /** After a restore, the site can be on another version than the one that is stored. */
  private async matchVersion(project: Project): Promise<void> {
    if ((await readSnapshot(project.path))?.onMain) {
      this.updateProject(project.id, { moodleVersion: MAIN_VERSION })
      return
    }
    const release = (await readInstalledRelease(project.path))?.release
    const branch = /^\d+\.\d+/.exec(release ?? '')?.[0]
    const known = this.versionsData?.releases.some(({ version }) => version === branch)
    if (branch && known) this.updateProject(project.id, { moodleVersion: branch })
  }

  async getSnapshot(id: string): Promise<SnapshotInfo> {
    const project = this.getProject(id)
    if (!project) throw new Error('Project not found')
    return readSnapshotInfo(project.path)
  }

  /**
   * Runs one snapshot action on a site that nothing else is working on. When the action fails
   * before it changed the site, the site gets its status back and the error goes to the caller.
   */
  private async snapshotAction(
    id: string,
    allowed: Project['status'][],
    sendLog: ((log: string) => void) | undefined,
    action: (project: Project, onLog: (line: string) => void) => Promise<Project['status']>
  ): Promise<void> {
    const project = this.getProject(id)
    if (!project) throw new Error('Project not found')
    if (this.operationsInFlight.has(id)) {
      throw new Error('Another operation is still running for this site.')
    }
    if (!allowed.includes(project.status)) {
      throw new Error('This is not possible while the site has its current status.')
    }
    this.operationsInFlight.add(id)
    this.updating.add(id)
    let actionLog: WriteStream | null = null
    try {
      // The site needs its snapshot to recover, so nothing may replace or remove it.
      const interrupted = await interruptedUpdate(project.path)
      if (interrupted) throw new Error(interruptedMessage(interrupted))
      await undoSnapshotCompose(project.path)
      if (!(await this.checkDocker())) {
        throw new Error('Docker is not running. Start Docker and try again.')
      }
      actionLog = await openStartLog(project.path)
      const status = await action(project, (line) => {
        actionLog?.write(line.endsWith('\n') ? line : `${line}\n`)
        sendLog?.(line)
      })
      if (status === 'ready' || status === 'stopped') {
        this.showSettled(id, status, { status: 'updated' })
      }
    } catch (error) {
      log.error(`Snapshot action on ${project.name} failed:`, error)
      if (error instanceof SiteDownError) {
        this.showError(id, error)
        return
      }
      const { status, statusDetail, errorMessage } = project
      this.updateProject(id, { status, statusDetail, errorMessage, progress: undefined })
      throw error
    } finally {
      actionLog?.end()
      this.updating.delete(id)
      this.operationsInFlight.delete(id)
    }
  }

  private showStep(id: string): UpdateRequest['onStep'] {
    return (phase, message) => this.showUpdateStep(id, { phase, message })
  }

  /** Saves a snapshot, which replaces the one the site has. */
  async takeSnapshot(id: string, sendLog?: (log: string) => void): Promise<void> {
    await this.snapshotAction(id, ['ready', 'stopped'], sendLog, async (project, onLog) => {
      const installed = await readInstalledRelease(project.path)
      if (!installed) throw new Error('The installed Moodle release could not be read.')
      const onMain = project.moodleVersion === MAIN_VERSION
      // Every build of main has the same release name.
      const release = onMain
        ? `${installed.release} (Build: ${installed.buildDate.replaceAll('-', '')})`
        : installed.release
      const wasRunning = project.status === 'ready'
      const { path } = project
      const request = { path, release, wasRunning, onStep: this.showStep(id), onLog }
      await takeSnapshot(request, await this.updateSteps(project, onLog))
      return project.status
    })
  }

  /** Puts the whole site back to its snapshot and starts it. */
  async restoreSnapshot(id: string, sendLog?: (log: string) => void): Promise<void> {
    const allowed: Project['status'][] = ['ready', 'stopped', 'error']
    await this.snapshotAction(id, allowed, sendLog, async (project, onLog) => {
      const snapshot = await readSnapshot(project.path)
      if (!snapshot) throw new Error('This site has no snapshot.')
      if (!existsSync(codeArchive(project.path))) {
        throw new Error("This snapshot has no copy of the site's add-ons. Take a new snapshot.")
      }
      const steps = await this.updateSteps(project, onLog)
      const request = { path: project.path, onStep: this.showStep(id), onLog }
      await prepareRestore(request, snapshot, steps)
      try {
        await restoreInterrupted(request, steps)
        await this.matchVersion(project)
      } catch (error) {
        throw new SiteDownError(error instanceof Error ? error.message : String(error))
      }
      try {
        await steps.startContainers()
        await steps.finishStart()
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new SiteDownError(
          `The site was restored to ${snapshot.release}, but it could not start: ${reason}`
        )
      }
      onLog(`✅ The site was restored to Moodle ${snapshot.release}`)
      return 'ready'
    })
  }

  async deleteSnapshot(id: string): Promise<void> {
    const project = this.getProject(id)
    if (!project) throw new Error('Project not found')
    if (this.operationsInFlight.has(id)) {
      throw new Error('Another operation is still running for this site.')
    }
    this.operationsInFlight.add(id)
    try {
      const interrupted = await interruptedUpdate(project.path)
      if (interrupted) throw new Error(interruptedMessage(interrupted))
      // A copy from before the app was closed could still be writing to a new snapshot.
      await stopHelpers(project.path).catch((error) => log.warn('Could not stop helpers:', error))
      await deleteSnapshot(project.path)
    } finally {
      this.operationsInFlight.delete(id)
    }
  }

  clearUpdateResult(id: string): void {
    this.updateProject(id, { updateResult: undefined })
  }

  private showSettled(id: string, status: 'ready' | 'stopped', result: UpdateResult): void {
    const port = this.getProject(id)?.port
    this.updateProject(id, {
      status,
      statusDetail: status === 'ready' ? `Ready at http://localhost:${port}` : undefined,
      errorMessage: undefined,
      progress: undefined,
      // The card itself shows that a site was updated.
      updateResult: result.status === 'updated' ? undefined : result,
      lastUsed: new Date().toISOString()
    })
  }

  async stopProject(id: string): Promise<void> {
    const project = this.getProject(id)
    if (!project) throw new Error('Project not found')
    this.assertNotUpdating(id)
    if (this.operationsInFlight.has(id)) {
      throw new Error('Another operation is still running for this site.')
    }
    this.operationsInFlight.add(id)
    try {
      // Set status to stopping
      this.updateProject(id, { status: 'stopping' })

      const { LifecycleManager } = await import('./lifecycle-manager')
      const lifecycleManager = new LifecycleManager()

      await lifecycleManager.stopProject(project)
      const interrupted = await interruptedUpdate(project.path).catch(() => undefined)
      if (interrupted) this.showError(id, interruptedMessage(interrupted))
      else this.updateProject(id, { status: 'stopped' })
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      log.error(`Failed to stop project ${project.name}:`, err)
      this.updateProject(id, {
        status: 'error',
        errorMessage: `Failed to stop project: ${errorMessage}`,
        statusDetail: undefined,
        progress: undefined
      })
    } finally {
      this.operationsInFlight.delete(id)
    }
  }

  async checkDocker(): Promise<boolean> {
    return this.dockerService.checkDockerInstalled()
  }

  /**
   * Get the logs for a project
   *
   * Returns the log of the last start, then the last 500 lines of logs from all
   * containers in the project's docker-compose setup. When Docker cannot return the
   * container logs, the result holds the reason instead, so the start log still shows.
   *
   * @param id - Project ID to get logs for
   * @returns The start log and the container log output
   * @throws {Error} If project not found
   *
   * @example
   * ```typescript
   * const logs = await projectService.getProjectLogs('project-id')
   * console.log(logs) // Container log output
   * ```
   */
  async getProjectLogs(id: string): Promise<string> {
    const project = this.getProject(id)
    if (!project) throw new Error('Project not found')

    const startLog = await fs.readFile(join(project.path, START_LOG_FILE), 'utf-8').catch(() => '')

    const containerLogs = await new Promise<string>((resolve, reject) => {
      // Use cross-platform spawn options
      const spawnOptions: {
        cwd: string
        env: NodeJS.ProcessEnv
        shell: boolean
        windowsHide?: boolean
      } = {
        cwd: project.path,
        env: process.env,
        shell: false
      }
      // windowsHide only on Windows
      if (process.platform === 'win32') {
        spawnOptions.windowsHide = true
      }

      const proc: ChildProcess = spawn('docker', ['compose', 'logs', '--tail', '500'], spawnOptions)

      let output = ''
      let errorOutput = ''

      proc.stdout?.on('data', (data: Buffer) => {
        output += data.toString()
      })

      proc.stderr?.on('data', (data: Buffer) => {
        errorOutput += data.toString()
      })

      proc.on('close', (code: number) => {
        if (code === 0) {
          resolve(output || 'No logs available')
        } else {
          reject(new Error(`Failed to get logs: ${errorOutput || 'Unknown error'}`))
        }
      })

      proc.on('error', (err: Error) => {
        reject(err)
      })
    }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)))

    if (!startLog) return containerLogs
    return `=== Last start or update ===\n${startLog}\n=== Container logs ===\n${containerLogs}`
  }

  private async createConfigFiles(
    projectPath: string,
    version: MoodleVersion,
    hostPort: number
  ): Promise<void> {
    const configDir = join(projectPath, 'config')
    await fs.mkdir(configDir, { recursive: true })
    const files = this.composeGenerator.generateConfigFiles(version, hostPort)
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(join(configDir, name), content)
    }
  }
}
