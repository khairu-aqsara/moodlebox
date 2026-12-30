import type { UpdateOutcome } from './services/site-updater'
import type { UpdateCheck } from './services/update-check'

/** How an update ended; a check result when there was nothing to install. */
export type UpdateResult = UpdateOutcome | UpdateCheck | { status: 'error' }

export interface Project {
  id: string
  name: string
  moodleVersion: string
  port: number
  phpMyAdminPort: number // External port for phpMyAdmin access
  dbPort?: number // External port for database access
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
  statusDetail?: string // e.g., "Downloading Moodle...", "Pulling Docker images..."
}

export interface ProgressInfo {
  phase: string // e.g., "download", "docker-pull", "install"
  percentage?: number // 0-100
  current?: number // e.g., current bytes downloaded
  total?: number // e.g., total bytes to download
  message?: string // Human-readable progress message
}

export interface MoodleVersion {
  version: string
  type: 'lts' | 'stable'
  download?: string // URL to download Moodle source (resolved at install time if absent)
  requirements: {
    php: string
    mariadb?: string // MariaDB version requirement
    mysql?: string // MySQL version requirement
    postgres: string
  }
  webroot?: string // e.g., "public" for Moodle 5.1+
  router?: boolean // Whether Moodle's router (r.php) is available — true for 4.5+
  composer?: boolean // Whether Composer is required for this version
  upgradeFrom?: string // Oldest release Moodle can upgrade to this version (admin/environment.xml)
  hidden?: boolean // Hidden from the New project list; existing projects on this version still start
}

export interface VersionsData {
  latest_update: string
  releases: MoodleVersion[]
}
