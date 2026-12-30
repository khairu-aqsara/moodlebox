import { z } from 'zod'

export const MoodleVersionSchema = z.object({
  version: z.string(),
  type: z.enum(['lts', 'stable', 'development']),
  download: z.string().optional(),
  requirements: z.object({
    php: z.string(),
    mariadb: z.string().optional(),
    mysql: z.string().optional(),
    postgres: z.string()
  }),
  webroot: z.string().optional(),
  router: z.boolean().optional(),
  composer: z.boolean().optional(),
  hidden: z.boolean().optional()
})

export const VersionsDataSchema = z.object({
  latest_update: z.string(),
  releases: z.array(MoodleVersionSchema)
})

export type MoodleVersion = z.infer<typeof MoodleVersionSchema>
export type VersionsData = z.infer<typeof VersionsDataSchema>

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
