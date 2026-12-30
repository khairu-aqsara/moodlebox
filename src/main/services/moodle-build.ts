import { net } from 'electron'
import { promises as fs } from 'fs'
import { join } from 'path'

/** One state of Moodle's code, from its version.php. */
export interface MoodleBuild {
  /** Moodle's own number, such as 2026121500.03; only a higher one is an upgrade */
  version: number
  /** Such as "6.0dev (Build: 20261215)" */
  release: string
}

export function parseBuild(versionPhp: string): MoodleBuild | undefined {
  const version = /^\$version\s*=\s*(\d{10}(?:\.\d+)?)\s*;/m.exec(versionPhp)?.[1]
  const release = /^\$release\s*=\s*'([^']+)'/m.exec(versionPhp)?.[1]
  return version && release ? { version: Number(version), release } : undefined
}

export async function readInstalledBuild(projectPath: string): Promise<MoodleBuild | undefined> {
  for (const folder of ['public', '.']) {
    try {
      const file = join(projectPath, 'moodlecode', folder, 'version.php')
      return parseBuild(await fs.readFile(file, 'utf8'))
    } catch {
      // Not in this layout
    }
  }
  return undefined
}

// Certificate problems are not here: checking the internet connection doesn't help with those.
const NO_CONNECTION =
  /ERR_(INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|(CONNECTION|PROXY_CONNECTION)_\w+|TIMED_OUT)/

/** Reads the version.php of a commit or tag of Moodle 5.1 or later from GitHub. */
export async function fetchBuild(ref: string, signal: AbortSignal): Promise<MoodleBuild> {
  const url = `https://raw.githubusercontent.com/moodle/moodle/${ref}/public/version.php`
  let response: Response
  try {
    // Electron's own fetch, because Node's doesn't use the proxy of the system.
    response = await net.fetch(url, { signal })
  } catch (error) {
    signal.throwIfAborted()
    const reason = error instanceof Error ? error.message : String(error)
    const problem = NO_CONNECTION.test(reason) ? 'Failed to connect to' : 'Could not read from'
    throw new Error(`${problem} GitHub: ${reason}`)
  }
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for Moodle's version.php`)
  const build = parseBuild(await response.text())
  if (!build) throw new Error("Moodle's version.php on GitHub could not be read")
  return build
}

/** Two builds of the same day have the same release text, so then the number tells them apart. */
export function buildLabels(installed: MoodleBuild, latest: MoodleBuild): [string, string] {
  if (installed.release !== latest.release || installed.version === latest.version) {
    return [installed.release, latest.release]
  }
  const label = ({ version, release }: MoodleBuild): string =>
    `${release.replace(/\s*\(.*/, '')} (${version.toFixed(2)})`
  return [label(installed), label(latest)]
}
