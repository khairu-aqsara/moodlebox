import { Project, ProgressInfo, MoodleVersion } from '../types'
import { cloneMoodle, isCodePresent, overallClonePercent, resolveLatestTag } from './git-service'
import { MoodleInstaller } from './moodle-installer'
import { DockerService } from './docker-service'
import log from 'electron-log'
import { getAssetPath } from '../utils/asset-path'
import { HTTP_WAIT, CRON_READY_MARKER } from '../constants'
import { promises as fs } from 'fs'
import { join } from 'path'

/**
 * Report one start step. The short phase becomes the label in the project row,
 * and the message is the longer text in its tooltip.
 */
function reportStep(
  onStatusUpdate: (
    status: Project['status'],
    errorMessage?: string,
    statusDetail?: string,
    progress?: ProgressInfo
  ) => void,
  status: Project['status'],
  phase: string,
  message: string
): void {
  onStatusUpdate(status, undefined, message, { phase, message })
}

/** The first page after an update can be slow, because Moodle rebuilds its caches. */
const REQUEST_TIMEOUT_MS = 10_000

/**
 * 303 is Moodle's redirect. In maintenance mode Moodle answers 503 with a Retry-After header;
 * a site that is broken answers without it.
 */
export function isSiteUp(response: Response): boolean {
  if (response.ok || response.status === 303) return true
  return response.status === 503 && response.headers.has('Retry-After')
}

/** The site's code can put a link in moodledata, so the file is always created new. */
export async function writeCronMarker(path: string): Promise<void> {
  const marker = join(path, 'moodledata', CRON_READY_MARKER)
  await fs.rm(marker, { force: true })
  await fs.writeFile(marker, '', { flag: 'wx' })
}

export class LifecycleManager {
  private installer: MoodleInstaller
  private dockerService: DockerService

  constructor() {
    this.installer = new MoodleInstaller()
    this.dockerService = new DockerService()
  }

  /**
   * Start a project - handles both first run and subsequent runs
   */
  async startProject(
    project: Project,
    version: MoodleVersion,
    onStatusUpdate: (
      status: Project['status'],
      errorMessage?: string,
      statusDetail?: string,
      progress?: ProgressInfo
    ) => void,
    onLog?: (log: string) => void
  ): Promise<void> {
    const isFirstRun = !(await isCodePresent(project.path))
    try {
      if (isFirstRun) {
        await this.firstRunFlow(project, version, onStatusUpdate, onLog)
      } else {
        await this.subsequentRunFlow(project, version, onStatusUpdate, onLog)
      }
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      onStatusUpdate('error', errorMessage)
      onLog?.(`❌ Error: ${errorMessage}`)
      throw err // Re-throw so project-service can handle it
    }
  }

  /**
   * First run: Download, install, configure
   */
  private async firstRunFlow(
    project: Project,
    version: MoodleVersion,
    onStatusUpdate: (
      status: Project['status'],
      errorMessage?: string,
      statusDetail?: string,
      progress?: ProgressInfo
    ) => void,
    onLog?: (log: string) => void
  ): Promise<void> {
    // 1. Provisioning - Download Moodle (skip if already exists)
    const alreadyDownloaded = await isCodePresent(project.path)

    if (!alreadyDownloaded) {
      reportStep(
        onStatusUpdate,
        'provisioning',
        'resolve',
        `Resolving latest Moodle ${version.version} release...`
      )
      onLog?.(`🔍 Resolving latest Moodle ${version.version} release from GitHub...`)
      // Git runs in the site's Moodle container, so this also pulls that image if it's missing.
      const tag = version.branch ?? (await resolveLatestTag(project.path, version.version))
      onLog?.(`✓ Resolved: ${tag}`)

      reportStep(onStatusUpdate, 'provisioning', 'download', 'Downloading Moodle source code...')
      onLog?.(`📥 Cloning Moodle ${tag} with git (inside the Moodle container)...`)

      let lastLogged = -10
      await cloneMoodle(project.path, tag, {
        isBranch: version.branch !== undefined,
        onLog,
        onProgress: (progress) => {
          const percentage = overallClonePercent(progress)
          const message = `${progress.step}: ${progress.percentage}%${progress.detail ? ` (${progress.detail})` : ''}`
          onStatusUpdate('provisioning', undefined, message, {
            phase: 'download',
            percentage,
            message
          })
          if (percentage !== undefined && percentage >= lastLogged + 10) {
            lastLogged = percentage
            onLog?.(`📥 ${message}`)
          }
        }
      })

      onStatusUpdate('provisioning', undefined, 'Download complete', {
        phase: 'download',
        percentage: 100,
        message: 'Download complete'
      })
      onLog?.(`✓ Moodle ${tag} cloned`)
    } else {
      onLog?.('✓ Moodle source already exists, skipping download')
    }

    // 2. Start containers and check installation status
    await this.startAndInstall(project, version, onStatusUpdate, onLog)
  }

  /**
   * Subsequent run: Start and check installation
   */
  private async subsequentRunFlow(
    project: Project,
    version: MoodleVersion,
    onStatusUpdate: (
      status: Project['status'],
      errorMessage?: string,
      statusDetail?: string,
      progress?: ProgressInfo
    ) => void,
    onLog?: (log: string) => void
  ): Promise<void> {
    // Start containers and check installation status
    await this.startAndInstall(project, version, onStatusUpdate, onLog)
  }

  /** Start the containers and wait for the database. */
  async startContainers(
    project: Project,
    onStatusUpdate: (
      status: Project['status'],
      errorMessage?: string,
      statusDetail?: string,
      progress?: ProgressInfo
    ) => void,
    onLog?: (log: string) => void
  ): Promise<void> {
    // Launch containers
    reportStep(onStatusUpdate, 'starting', 'containers', 'Starting Docker containers...')
    onLog?.('🐳 Starting Docker containers...')

    // compose up pulls missing images first. Show that step while Docker prints
    // "Pulling", then go back to "Starting containers" once it creates resources.
    let pullStep: 'none' | 'pulling' | 'done' = 'none'
    const watchComposeOutput = (output: string): void => {
      onLog?.(output)
      if (pullStep === 'none' && /\bPulling\b/.test(output)) {
        pullStep = 'pulling'
        reportStep(onStatusUpdate, 'starting', 'pull', 'Pulling Docker images...')
      } else if (pullStep === 'pulling' && /\b(Creating|Created|Starting|Started)\b/.test(output)) {
        pullStep = 'done'
        reportStep(onStatusUpdate, 'starting', 'containers', 'Starting Docker containers...')
      }
    }

    await this.dockerService.composeUp({
      cwd: project.path,
      onStdout: watchComposeOutput,
      onStderr: watchComposeOutput
    })

    // Wait for database
    reportStep(onStatusUpdate, 'waiting', 'database', 'Waiting for database to be ready...')
    onLog?.('⏳ Waiting for database to be ready...')

    await this.dockerService.waitForHealthy('db', project.path)
    onLog?.('✓ Database is ready')
  }

  /** Let cron run, and wait until the site responds. Moodle must be installed. */
  async finishStart(
    project: Project,
    onStatusUpdate: (
      status: Project['status'],
      errorMessage?: string,
      statusDetail?: string,
      progress?: ProgressInfo
    ) => void,
    onLog?: (log: string) => void
  ): Promise<void> {
    // Let the cron container start running scheduled tasks
    await writeCronMarker(project.path)

    // Wait for HTTP
    reportStep(onStatusUpdate, 'starting', 'webserver', 'Waiting for Moodle web server...')
    onLog?.('⏳ Waiting for Moodle web server...')
    await this.waitForHttp(project.port, onLog)

    onStatusUpdate('ready', undefined, `Ready at http://localhost:${project.port}`)
    onLog?.(`✅ Moodle is ready at http://localhost:${project.port}`)
    onLog?.(`👤 Login with: admin / admin`)
  }

  /**
   * Common flow: Start containers, check if Moodle is installed, install if needed
   */
  private async startAndInstall(
    project: Project,
    version: MoodleVersion,
    onStatusUpdate: (
      status: Project['status'],
      errorMessage?: string,
      statusDetail?: string,
      progress?: ProgressInfo
    ) => void,
    onLog?: (log: string) => void
  ): Promise<void> {
    await this.startContainers(project, onStatusUpdate, onLog)

    // 1. Check if Moodle is installed (inside running container)
    reportStep(onStatusUpdate, 'waiting', 'database', 'Checking Moodle installation status...')
    onLog?.('🔍 Checking Moodle installation status...')

    const alreadyInstalled = await this.installer.isInstalled(project.path)

    if (!alreadyInstalled) {
      // 2. Installing - Create config and run Moodle CLI install
      reportStep(
        onStatusUpdate,
        'installing',
        'install',
        'Installing Moodle (It may take some time, depending on your computer and internet.)...'
      )
      onLog?.(
        '⚙️  Installing Moodle (It may take some time, depending on your computer and internet.)...'
      )
      onLog?.('📝 Creating config.php...')

      await this.installer.install(project.path, project.name, project.port, version, onLog)
      onLog?.('✓ Moodle installed successfully')

      // 3. Restore sample course
      reportStep(onStatusUpdate, 'installing', 'course', 'Restoring sample course...')
      onLog?.('📚 Restoring sample course...')
      try {
        const courseBackupPath = getAssetPath('courses.mbz')

        log.info(`Loading course backup from: ${courseBackupPath}`)

        await this.installer.restoreCourse(project.path, courseBackupPath)
        onLog?.('✓ Sample course restored')
      } catch (err) {
        onLog?.(`⚠️  Warning: Could not restore sample course: ${err}`)
      }
    } else {
      onLog?.('✓ Moodle already installed, skipping installation')
    }

    await this.finishStart(project, onStatusUpdate, onLog)
  }

  /**
   * Stop a project
   */
  async stopProject(project: Project, onLog?: (log: string) => void): Promise<void> {
    onLog?.('Stopping containers...')

    await this.dockerService.composeStop({
      cwd: project.path,
      onStdout: onLog,
      onStderr: onLog
    })

    onLog?.('✓ Containers stopped')
  }

  /**
   * Wait for HTTP endpoint to respond
   */
  private async waitForHttp(
    port: number,
    onLog?: (log: string) => void,
    timeoutMs = HTTP_WAIT.TIMEOUT_MS
  ): Promise<void> {
    const startTime = Date.now()
    const url = `http://localhost:${port}`
    let attempts = 0
    let timeoutId: NodeJS.Timeout | null = null

    try {
      while (Date.now() - startTime < timeoutMs) {
        attempts++
        try {
          // Use AbortController for proper timeout handling
          const controller = new AbortController()
          timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

          const response = await fetch(url, {
            signal: controller.signal,
            headers: {
              'User-Agent': 'MoodleDocks/1.0'
            }
          })

          if (timeoutId) {
            clearTimeout(timeoutId)
            timeoutId = null
          }

          onLog?.(`  Attempt ${attempts}: Got HTTP ${response.status}`)

          if (isSiteUp(response)) return
        } catch (err: unknown) {
          if (timeoutId) {
            clearTimeout(timeoutId)
            timeoutId = null
          }

          const error = err as Error & { code?: string }
          if (error.name === 'AbortError') {
            onLog?.(`  Attempt ${attempts}: Timeout`)
          } else {
            onLog?.(
              `  Attempt ${attempts}: ${error?.code || error?.message || 'Connection failed'}`
            )
          }
        }

        // Wait before next check
        await new Promise((resolve) => setTimeout(resolve, HTTP_WAIT.RETRY_INTERVAL_MS))
      }

      throw new Error(`Timeout waiting for Moodle to respond at ${url} after ${attempts} attempts`)
    } finally {
      // Clean up any pending timeout
      if (timeoutId) {
        clearTimeout(timeoutId)
      }
    }
  }
}
