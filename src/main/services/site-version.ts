import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import { basename, dirname, join } from 'path'
import type { MoodleVersion } from '../types'
import { ComposeGenerator } from './compose-generator'
import { convertCompose, isOldSite } from './old-site'

/** Compares versions by their numbers, so 5.10 comes after 5.9. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => version.split('.').map(Number))
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/** The versions a site can be upgraded to, with the very next one first. */
export function newerVersions(
  releases: MoodleVersion[],
  branch: string,
  installed: string
): MoodleVersion[] {
  return releases
    .filter(
      ({ version, type, hidden, upgradeFrom }) =>
        !hidden &&
        type !== 'development' &&
        compareVersions(version, branch) > 0 &&
        upgradeFrom !== undefined &&
        compareVersions(installed, upgradeFrom) >= 0
    )
    .sort((a, b) => compareVersions(a.version, b.version))
}

/** The stable versions that a development version, such as 6.0dev, can become. */
export function stableVersionsFrom(releases: MoodleVersion[], branch: string): MoodleVersion[] {
  return releases
    .filter(
      ({ version, type, hidden }) =>
        !hidden && type !== 'development' && compareVersions(version, branch) >= 0
    )
    .sort((a, b) => compareVersions(a.version, b.version))
}

/**
 * Sets the PHP and MySQL images of a version in a compose file. Everything else stays, and an
 * image that is already newer does too: MySQL can't read data that a newer version has used.
 */
export function changeImages(
  content: string,
  version: MoodleVersion
): { content: string; images: string[] } {
  const images: string[] = []
  const raise = (text: string, name: string, image: string, wanted = ''): string => {
    let used: string | undefined
    const pattern = new RegExp(`^(\\s*image:\\s*)${image}:(\\d+\\.\\d+)[ \\t]*$`, 'gm')
    const changed = text.replace(pattern, (_line, start: string, current: string) => {
      used = compareVersions(current, wanted) > 0 ? current : wanted
      return `${start}${image}:${used}`
    })
    if (!used) {
      throw new Error(`The docker-compose.yml of this site uses its own ${name} image.`)
    }
    images.push(`${image}:${used}`)
    return changed
  }
  const php = raise(content, 'PHP', 'moodlehq/moodle-php-apache', version.requirements.php)
  return { content: raise(php, 'MySQL', 'mysql', version.requirements.mysql), images }
}

/** Points Apache at the folder in the code that a version serves, such as "public". */
export function changeWebroot(content: string, webroot: string): string {
  const root = `/var/www/html/${webroot}`
  const changed = content
    .replace(/^(\s*DocumentRoot\s+)\/var\/www\/html\/?[ \t]*$/m, `$1${root}`)
    .replace(/^(\s*<Directory\s+)\/var\/www\/html\/?>/m, `$1${root}>`)
  if (!changed.includes(`DocumentRoot ${root}`) || !changed.includes(`<Directory ${root}>`)) {
    throw new Error("The config/apache.conf of this site doesn't use Moodle's folder.")
  }
  return changed
}

/** A folder that Docker mounts inside the code can't be moved to the new layout. */
function refuseMounts(compose: string, webroot: string): void {
  for (const line of compose.split('\n')) {
    const mount = /^[^#]*(?::|target:\s*["']?)(\/var\/www\/html\/[^\s:"']+)/.exec(line)?.[1]
    if (mount && !mount.startsWith(`/var/www/html/${webroot}/`)) {
      throw new Error(
        `The docker-compose.yml of this site mounts ${mount}. The new version needs it in ` +
          `/var/www/html/${webroot}. Copy the folder into moodlecode and remove that line first.`
      )
    }
  }
}

interface SiteFile {
  path: string
  content: string
}

/** The files that give a site from MoodleDocks 1.2.6 or earlier the current Docker settings. */
async function convertedFiles(
  path: string,
  compose: SiteFile,
  version: MoodleVersion
): Promise<SiteFile[]> {
  // First, because its message says what to do with a mounted add-on.
  if (version.webroot) refuseMounts(compose.content, version.webroot)
  const content = convertCompose(compose.content)
  const port = Number(/"[\d.]+:(\d+):80"/.exec(content)?.[1])
  const files = Object.entries(new ComposeGenerator().generateConfigFiles(version, port)).map(
    ([name, text]) => ({ path: join(path, 'config', name), content: text })
  )
  for (const file of files) {
    const exists = await fs.lstat(file.path).then(
      () => true,
      (error) => {
        if (error.code === 'ENOENT') return false
        throw error
      }
    )
    if (exists) {
      const name = `config/${basename(file.path)}`
      throw new Error(`The upgrade needs to create ${name}, but this site already has it. Move it.`)
    }
  }
  // The compose file needs the others, so it comes last.
  return [...files, { path: compose.path, content }]
}

async function changedFiles(
  path: string,
  version: MoodleVersion
): Promise<{ files: SiteFile[]; images: string[] }> {
  const compose = join(path, 'docker-compose.yml')
  const { content, images } = changeImages(await fs.readFile(compose, 'utf8'), version)
  if (isOldSite(content)) {
    const files = await convertedFiles(path, { path: compose, content }, version)
    return { files, images: [...images, 'phpmyadmin:5'] }
  }
  const files = [{ path: compose, content }]
  if (version.webroot) {
    const apache = join(path, 'config', 'apache.conf')
    const current = await fs.readFile(apache, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error
      throw new Error("This site's config/apache.conf is missing, so it can't be upgraded.")
    })
    const changed = changeWebroot(current, version.webroot)
    if (changed !== current) refuseMounts(content, version.webroot)
    files.push({ path: apache, content: changed })
  }
  return { files, images }
}

/** Finds problems with the site's files and downloads its new images; it changes nothing. */
export async function prepareVersion(
  path: string,
  version: MoodleVersion,
  onLog: (line: string) => void
): Promise<void> {
  const { images } = await changedFiles(path, version)
  for (const image of images) {
    if (await docker(['image', 'inspect', image], () => {}).then(Boolean, () => false)) continue
    onLog(`🐳 Downloading ${image}...`)
    await docker(['pull', image], onLog)
  }
}

/** Each file is replaced in one step: Docker needs a whole compose file to restore the site. */
export async function changeVersion(path: string, version: MoodleVersion): Promise<void> {
  for (const file of (await changedFiles(path, version)).files) {
    await fs.mkdir(dirname(file.path), { recursive: true })
    const mode = await fs.stat(file.path).then(
      (stats) => stats.mode,
      () => undefined
    )
    try {
      await fs.writeFile(`${file.path}.partial`, file.content, { mode })
      await fs.rename(`${file.path}.partial`, file.path)
    } finally {
      await fs.rm(`${file.path}.partial`, { force: true })
    }
  }
}

// docker pull prints nothing while it downloads a layer, which can be 200 MB.
const PULL_IDLE_TIMEOUT_MS = 60 * 60 * 1000

function docker(args: string[], onLog: (line: string) => void): Promise<true> {
  return new Promise((resolve, reject) => {
    const proc = spawn('docker', args, { windowsHide: true, env: process.env })
    let errors = ''
    let timer = setTimeout(() => proc.kill(), PULL_IDLE_TIMEOUT_MS)
    const print = (data: Buffer): void => {
      clearTimeout(timer)
      timer = setTimeout(() => proc.kill(), PULL_IDLE_TIMEOUT_MS)
      onLog(data.toString())
    }
    proc.stdout.on('data', print)
    proc.stderr.on('data', (data: Buffer) => {
      errors = (errors + data.toString()).slice(-2000)
      print(data)
    })
    proc.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(true)
      else reject(new Error(errors.trim() || `docker ${args[0]} stopped (exit ${code})`))
    })
  })
}
