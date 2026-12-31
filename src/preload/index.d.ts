declare global {
  interface Window {
    api: {
      projects: {
        getAll: () => Promise<Project[]>
        create: (project: Omit<Project, 'id' | 'createdAt'>) => Promise<Project>
        start: (id: string) => Promise<void>
        stop: (id: string) => Promise<void>
        delete: (id: string) => Promise<void>
        duplicate: (id: string, newName: string, newPort: number) => Promise<Project>
        openFolder: (id: string) => Promise<void>
        openBrowser: (port: number) => Promise<void>
        getDefaultPath: () => Promise<string>
        onLog: (callback: (data: { id: string; log: string }) => void) => () => void
        onProjectUpdate: (
          callback: (data: { id: string; updates: Partial<Project> }) => void
        ) => () => void
        checkDocker: () => Promise<boolean>
        syncStates: () => Promise<void>
        getLogs: (id: string) => Promise<string>
        getInstalledRelease: (
          id: string
        ) => Promise<{ release: string; buildDate: string } | undefined>
        checkForUpdate: (id: string) => Promise<UpdateCheck>
        cancelUpdateCheck: (id: string) => Promise<void>
        update: (id: string, version?: string) => Promise<UpdateResult>
        getSnapshot: (id: string) => Promise<SnapshotInfo>
        takeSnapshot: (id: string) => Promise<void>
        restoreSnapshot: (id: string) => Promise<void>
        deleteSnapshot: (id: string) => Promise<void>
        clearUpdateResult: (id: string) => Promise<void>
      }
      app: {
        getLogPath: () => Promise<string>
        getVersion: () => Promise<string>
        openLogFolder: () => Promise<void>
      }
      settings: {
        get: () => Promise<AppSettings>
        update: (settings: Partial<AppSettings>) => Promise<AppSettings>
        selectFolder: () => Promise<string | null>
      }
    }
  }
}

export interface AppSettings {
  theme: 'light' | 'dark'
  workspaceFolder: string
  showDevelopmentVersions?: boolean
}

export interface Project {
  id: string
  name: string
  moodleVersion: string
  port: number
  phpMyAdminPort: number
  status:
    | 'provisioning'
    | 'installing'
    | 'starting'
    | 'waiting'
    | 'ready'
    | 'stopped'
    | 'stopping'
    | 'updating'
    | 'deleting'
    | 'error'
  path: string
  createdAt: string
  lastUsed?: string
  updateResult?: UpdateResult // How the last update ended, until the user has seen it
  errorMessage?: string
  progress?: ProgressInfo
  statusDetail?: string
}

export interface SnapshotInfo {
  snapshot?: { release: string; createdAt: string; bytes?: number; complete: boolean }
  needed: boolean
  newBytes?: number
  enoughSpace: boolean
}

export type UpdateCheck =
  | {
      status: 'available'
      installed: string
      latest: string
      branch: string
      snapshotBytes?: number
      switchesToGit: boolean
      replaces?: string
    }
  | {
      status: 'current'
      installed: string
      latest: string
      branch: string
      upgrades?: {
        versions: { version: string; release: string; lts: boolean }[]
        snapshotBytes?: number
        switchesToGit: boolean
        replaces?: string
        addOns?: string[]
        updatesDocker?: boolean
      }
    }
  | { status: 'weekly'; installed: string }
  | { status: 'no-docker' | 'unreachable' }
  | { status: 'failed'; message: string }

/** How an update ended; a check result when there was nothing to install. */
export type UpdateResult =
  | { status: 'updated' }
  | { status: 'edited'; files: string[] }
  | { status: 'extra'; files: string[] }
  | { status: 'blocked'; latest: string; files: string[] }
  | { status: 'not-started'; installed: string; message: string }
  | { status: 'restored'; installed: string }
  | { status: 'error' }
  | UpdateCheck

export interface ProgressInfo {
  phase: string
  percentage?: number
  current?: number
  total?: number
  message?: string
}
