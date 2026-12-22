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
    | 'deleting'
    | 'error'
  path: string
  createdAt: string
  lastUsed?: string
  errorMessage?: string
  progress?: ProgressInfo
  statusDetail?: string
}

export type UpdateCheck =
  | { status: 'available' | 'current'; installed: string; latest: string; branch: string }
  | { status: 'no-docker' | 'unreachable' }
  | { status: 'failed'; message: string }

export interface ProgressInfo {
  phase: string
  percentage?: number
  current?: number
  total?: number
  message?: string
}
