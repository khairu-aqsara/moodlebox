import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import { join, dirname } from 'path'
import { renameSync, existsSync, mkdirSync } from 'fs'
import icon from '../../build/icon.png?asset'
import { ProjectService } from './services/project-service'
import { SettingsService } from './services/settings-service'
import { readInstalledRelease } from './services/installed-release'
import { cancelUpdateCheck } from './services/update-check'
import log from 'electron-log'
import { verifyAssets } from './utils/asset-path'
import {
  validateProjectCreate,
  validateProjectId,
  validateProjectName,
  validatePort,
  validateSettingsUpdate,
  isAllowedExternalUrl,
  isAppNavigation
} from './utils/validation'

// Configure electron-log for production file logging
log.transports.file.level = 'info' // Log info, warn, and error in production
log.transports.console.level = app.isPackaged ? 'warn' : 'debug' // Only show warnings/errors in console for production

// Configure log file settings
log.transports.file.maxSize = 10 * 1024 * 1024 // 10MB max file size
log.transports.file.archiveLogFn = (oldLogFile): string => {
  // Archive old logs with timestamp
  const logPath = typeof oldLogFile === 'string' ? oldLogFile : oldLogFile.path
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const archivePath = join(dirname(logPath), `main-${timestamp}.log`)
  try {
    renameSync(logPath, archivePath)
  } catch {
    // Ignore errors during archiving
  }
  return archivePath
}

/**
 * Configure log file location to use workspace folder
 * This will be called after app is ready and settings are loaded
 */
function configureLogLocation(): void {
  try {
    const settings = settingsService.getSettings()
    const workspaceFolder = settings.workspaceFolder || join(app.getPath('documents'), 'MoodleBox')
    const logsFolder = join(workspaceFolder, '.moodlebox', 'logs')
    const logFile = join(logsFolder, 'main.log')

    // Ensure logs directory exists
    if (!existsSync(logsFolder)) {
      mkdirSync(logsFolder, { recursive: true })
    }

    // Update log file location
    log.transports.file.resolvePathFn = () => logFile

    log.info(`Log file configured: ${logFile}`)
  } catch (error) {
    // If settings not available yet or error, use default location
    log.warn('Could not configure log location from workspace folder, using default:', error)
  }
}

// Log app startup (before workspace folder is configured)
log.info('='.repeat(60))
log.info(`MoodleDocks starting - Version ${app.getVersion()}`)
log.info(`Platform: ${process.platform}, Packaged: ${app.isPackaged}`)

// Fix PATH for macOS packaged apps
// macOS packaged apps don't inherit shell PATH, so we add common paths
if (process.platform === 'darwin' && app.isPackaged) {
  process.env.PATH = [
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    process.env.PATH
  ].join(':')
}

// Keep the data folder from before the MoodleDocks rename, so saved projects and settings stay.
// The services below create their electron-store files in userData when they are constructed.
app.setPath('userData', join(app.getPath('appData'), app.isPackaged ? 'MoodleBox' : 'moodlebox'))

// Initialize services
const settingsService = new SettingsService()
const projectService = new ProjectService(
  () => settingsService.getSettings().showDevelopmentVersions === true
)

// Store reference to main window for proper restoration
let mainWindow: BrowserWindow | null = null

// Verify assets are accessible on startup
verifyAssets()
  .then((success) => {
    if (!success) {
      log.error('Asset verification failed. App may not function correctly.')
    }
  })
  .catch((error) => {
    log.error('Error during asset verification:', error)
  })

import { WINDOW } from './constants'

let quitConfirmed = false

/** Quitting cuts off an update, and the site then has to be restored. */
function confirmQuit(event: Electron.Event): void {
  if (quitConfirmed || !projectService.isUpdating()) return
  const choice = dialog.showMessageBoxSync({
    type: 'warning',
    message: 'MoodleDocks is still working on a site',
    detail:
      'If you quit now, this work stops. A site that was updating or being restored then has to ' +
      'be restored from its snapshot.',
    buttons: ['Keep MoodleDocks open', 'Quit anyway'],
    defaultId: 0,
    cancelId: 0
  })
  if (choice === 1) quitConfirmed = true
  else event.preventDefault()
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: WINDOW.DEFAULT_WIDTH,
    height: WINDOW.DEFAULT_HEIGHT,
    minWidth: WINDOW.MIN_WIDTH,
    minHeight: WINDOW.MIN_HEIGHT,
    show: false,
    resizable: true,
    title: 'MoodleDocks',
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  })

  window.on('ready-to-show', () => {
    window.show()
  })

  // Handle window close - set to null when destroyed
  window.on('closed', () => {
    mainWindow = null
  })

  // Closing the last window quits the app everywhere except on macOS.
  if (process.platform !== 'darwin') window.on('close', confirmQuit)

  window.webContents.setWindowOpenHandler((details) => {
    if (isAllowedExternalUrl(details.url)) {
      shell.openExternal(details.url)
    } else {
      log.warn(`Blocked opening URL with a disallowed scheme: ${details.url}`)
    }
    return { action: 'deny' }
  })

  window.webContents.on('will-navigate', (event, url) => {
    if (!isAppNavigation(url, window.webContents.getURL())) {
      event.preventDefault()
      log.warn(`Blocked navigation away from the app: ${url}`)
    }
  })

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    window.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    window.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return window
}

// IPC Handlers
function setupIPCHandlers(): void {
  // Get all projects
  ipcMain.handle('projects:getAll', () => {
    return projectService.getAllProjects()
  })

  // Create project
  ipcMain.handle('projects:create', async (_, project: unknown) => {
    const validated = validateProjectCreate(project)
    return await projectService.createProject(validated)
  })

  // Start project
  ipcMain.handle('projects:start', async (event, id: unknown) => {
    const validatedId = validateProjectId(id)
    await projectService.startProject(validatedId, (log) => {
      // The start carries on when the window is closed.
      if (!event.sender.isDestroyed()) event.sender.send('project:log', { id: validatedId, log })
    })
  })

  // Stop project
  ipcMain.handle('projects:stop', async (_, id: unknown) => {
    const validatedId = validateProjectId(id)
    await projectService.stopProject(validatedId)
  })

  // Delete project
  ipcMain.handle('projects:delete', async (_, id: unknown) => {
    const validatedId = validateProjectId(id)
    // A check still running could recreate the folder after it is deleted.
    const project = projectService.getProject(validatedId)
    if (project) await cancelUpdateCheck(project.path)
    await projectService.deleteProject(validatedId)
  })

  // Duplicate project
  ipcMain.handle(
    'projects:duplicate',
    async (_, id: unknown, newName: unknown, newPort: unknown) => {
      const validatedId = validateProjectId(id)
      const validatedName = validateProjectName(newName)
      const validatedPort = validatePort(newPort)
      return await projectService.duplicateProject(validatedId, validatedName, validatedPort)
    }
  )

  // Open project folder
  ipcMain.handle('projects:openFolder', async (_, id: unknown) => {
    const project = projectService.getProject(validateProjectId(id))
    if (!project) {
      throw new Error('Project not found')
    }
    await shell.openPath(project.path)
  })

  // Open in browser
  ipcMain.handle('projects:openBrowser', (_, port: number) => {
    shell.openExternal(`http://localhost:${port}`)
  })

  // Get default projects path
  ipcMain.handle('projects:getDefaultPath', () => {
    return join(app.getPath('documents'), 'MoodleBox')
  })

  // Check Docker status
  ipcMain.handle('projects:checkDocker', async () => {
    return await projectService.checkDocker()
  })

  // Sync project states (can be called manually from renderer)
  ipcMain.handle('projects:syncStates', async () => {
    await projectService.syncProjectStates()
  })

  // Moodle release installed in the project's code (undefined until the code is downloaded)
  ipcMain.handle('projects:getInstalledRelease', async (_, id: unknown) => {
    const project = projectService.getProject(validateProjectId(id))
    return project ? await readInstalledRelease(project.path) : undefined
  })

  // Latest point release for the project's Moodle version (read-only)
  ipcMain.handle('projects:checkForUpdate', async (_, id: unknown) => {
    return await projectService.checkForUpdate(validateProjectId(id))
  })

  ipcMain.handle('projects:cancelUpdateCheck', async (_, id: unknown) => {
    const project = projectService.getProject(validateProjectId(id))
    if (project) await cancelUpdateCheck(project.path)
  })

  // Update to the latest point release, or to a newer version. The main process looks the
  // release up itself, and checks that the version is one it offers.
  ipcMain.handle('projects:update', async (event, id: unknown, version: unknown) => {
    const validatedId = validateProjectId(id)
    if (version !== undefined && typeof version !== 'string') throw new Error('Invalid version')
    const sendLog = (log: string): void => {
      // The update carries on when the window is closed.
      if (!event.sender.isDestroyed()) event.sender.send('project:log', { id: validatedId, log })
    }
    return await projectService.updateSite(validatedId, sendLog, version)
  })

  ipcMain.handle('projects:getSnapshot', async (_, id: unknown) => {
    return await projectService.getSnapshot(validateProjectId(id))
  })

  ipcMain.handle('projects:takeSnapshot', async (event, id: unknown) => {
    const validatedId = validateProjectId(id)
    await projectService.takeSnapshot(validatedId, (log) => {
      if (!event.sender.isDestroyed()) event.sender.send('project:log', { id: validatedId, log })
    })
  })

  ipcMain.handle('projects:restoreSnapshot', async (event, id: unknown) => {
    const validatedId = validateProjectId(id)
    await projectService.restoreSnapshot(validatedId, (log) => {
      if (!event.sender.isDestroyed()) event.sender.send('project:log', { id: validatedId, log })
    })
  })

  ipcMain.handle('projects:deleteSnapshot', async (_, id: unknown) => {
    await projectService.deleteSnapshot(validateProjectId(id))
  })

  ipcMain.handle('projects:clearUpdateResult', (_, id: unknown) => {
    projectService.clearUpdateResult(validateProjectId(id))
  })

  // Get project logs
  ipcMain.handle('projects:getLogs', async (_, id: unknown) => {
    return await projectService.getProjectLogs(validateProjectId(id))
  })

  // Get log file path (for debugging/support)
  ipcMain.handle('app:getLogPath', () => {
    return log.transports.file.getFile().path
  })

  ipcMain.handle('app:getVersion', () => app.getVersion())

  // Open log file location in file manager
  ipcMain.handle('app:openLogFolder', () => {
    const logPath = log.transports.file.getFile().path
    const logDir = dirname(logPath)
    shell.openPath(logDir)
  })

  // Settings handlers
  ipcMain.handle('settings:get', () => {
    return settingsService.getSettings()
  })

  ipcMain.handle('settings:update', (_, input: unknown) => {
    const updates = validateSettingsUpdate(input)
    const newSettings = settingsService.updateSettings(updates)
    // If workspace folder changed, reconfigure log location
    if (updates.workspaceFolder) {
      configureLogLocation()
      log.info(`Log location updated to workspace folder: ${updates.workspaceFolder}`)
    }
    return newSettings
  })

  ipcMain.handle('settings:selectFolder', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Workspace Folder',
      buttonLabel: 'Select Folder'
    })

    if (!result.canceled && result.filePaths.length > 0) {
      return result.filePaths[0]
    }
    return null
  })
}

// App lifecycle
app.whenReady().then(async () => {
  log.info('MoodleDocks starting...')

  try {
    // Set app name for macOS menu bar
    app.name = 'MoodleDocks'

    // Set app user model id for windows
    if (process.platform === 'win32') {
      app.setAppUserModelId('com.moodledocks')
    }

    // Configure log location to use workspace folder (must be done early)
    configureLogLocation()
    log.info(`Log file location: ${log.transports.file.getFile().path}`)
    log.info('='.repeat(60))

    // App window optimizations for macOS - handle Cmd+Q
    app.on('browser-window-created', (_, window): void => {
      if (process.platform === 'darwin') {
        const handleBeforeInput = (_event: Electron.Event, input: Electron.Input): void => {
          if (input.meta && input.key.toLowerCase() === 'q') {
            app.quit()
          }
        }
        window.webContents.on('before-input-event', handleBeforeInput)

        // Cleanup event listener when window is destroyed to prevent memory leaks
        window.on('closed', () => {
          // Only attempt to remove listener if webContents is still available
          // This prevents "Object has been destroyed" errors on app quit
          try {
            if (window.webContents && !window.webContents.isDestroyed()) {
              window.webContents.removeListener('before-input-event', handleBeforeInput)
            }
          } catch {
            // Ignore errors during cleanup - object may already be destroyed
          }
        })
      }
    })

    // Load versions data
    log.info('Loading versions data...')
    await projectService.loadVersionsData()
    log.info('Versions data loaded successfully')

    setupIPCHandlers()

    log.info('Creating window...')
    mainWindow = createWindow()
    log.info('Window created successfully')

    // Sync project states with Docker reality in the background, so a slow or hung
    // Docker cannot keep the window from opening. The window gets the new states
    // through project:updated. Use force=true to bypass debounce on startup.
    log.info('Syncing project states...')
    projectService
      .syncProjectStates(true)
      .then(() => log.info('Project states synced'))
      .catch((error) => log.error('Failed to sync project states:', error))

    // Handle app activation (e.g., clicking dock icon on macOS)
    app.on('activate', function () {
      // On macOS, re-create window if none exist
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow()
      } else if (mainWindow && !mainWindow.isDestroyed()) {
        // If window exists but is minimized or hidden, restore it
        if (mainWindow.isMinimized()) {
          mainWindow.restore()
        }
        if (!mainWindow.isVisible()) {
          mainWindow.show()
        }
        // Bring window to front
        mainWindow.focus()
      }
    })
  } catch (error) {
    log.error('Critical error during app initialization:', error)
    // Show error dialog to user
    dialog.showErrorBox(
      'MoodleDocks Initialization Error',
      `Failed to start MoodleDocks:\n\n${error instanceof Error ? error.message : String(error)}\n\nCheck logs at: ${log.transports.file.getFile().path}`
    )
    app.quit()
  }
})

app.on('before-quit', confirmQuit)

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
