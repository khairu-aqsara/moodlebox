import { promises as fs } from 'fs'
import { join } from 'path'

export interface InstalledRelease {
  release: string
  buildDate: string // YYYY-MM-DD
}

const RELEASE_LINE = /^\$release\s*=\s*'([^']*?)\s*\(Build:\s*(\d{4})(\d{2})(\d{2})\)'/m

export function parseRelease(versionPhp: string): InstalledRelease | undefined {
  const match = RELEASE_LINE.exec(versionPhp)
  if (!match) return undefined
  const [, release, year, month, day] = match
  return { release, buildDate: `${year}-${month}-${day}` }
}

/**
 * Reads the Moodle release from the project's code on disk, so the panel shows what is
 * actually installed. Moodle 5.1 and later keep version.php in public/; 4.5 keeps it in the root.
 */
export async function readInstalledRelease(
  projectPath: string
): Promise<InstalledRelease | undefined> {
  for (const file of [
    join(projectPath, 'moodlecode', 'public', 'version.php'),
    join(projectPath, 'moodlecode', 'version.php')
  ]) {
    try {
      return parseRelease(await fs.readFile(file, 'utf8'))
    } catch {
      // Not in this layout, or not downloaded yet.
    }
  }
  return undefined
}
