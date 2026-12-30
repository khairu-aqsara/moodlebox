import { VersionsData, VersionsDataSchema } from '../types'
import versionsData from '../../../../assets/versions.json'

/** Moodle's development branch, which is also a version in versions.json */
export const MAIN_VERSION = 'main'

export const MAIN_NOTE =
  "Main is Moodle's development version. It changes every week and can break. A site on main " +
  'stays there until a later stable version is available.'

class VersionManager {
  private data: VersionsData

  constructor() {
    // Validate the JSON data at runtime
    const result = VersionsDataSchema.safeParse(versionsData)

    if (!result.success) {
      // Invalid versions.json - this is a critical error
      // Throw error to prevent app from running with invalid data
      throw new Error(`Failed to load versions.json: ${result.error.message}`)
    }

    this.data = result.data
  }

  getAllVersions(): VersionsData['releases'] {
    return this.data.releases
  }

  /** Versions offered when creating a new project (excludes hidden ones) */
  getSelectableVersions(withDevelopment: boolean): VersionsData['releases'] {
    return this.data.releases.filter(
      (r) => !r.hidden && (withDevelopment || r.type !== 'development')
    )
  }

  getVersionByNumber(version: string): VersionsData['releases'][0] | undefined {
    return this.data.releases.find((r) => r.version === version)
  }

  getLatestVersion(): VersionsData['releases'][0] {
    return this.data.releases[0]
  }

  getLastUpdate(): string {
    return this.data.latest_update
  }
}

export const versionManager = new VersionManager()
