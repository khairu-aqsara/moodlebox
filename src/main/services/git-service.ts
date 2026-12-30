import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import { join } from 'path'
import { helperName } from './site-helpers'
import log from 'electron-log'

export const MOODLE_REPO = 'https://github.com/moodle/moodle.git'

/** Runs git with these arguments for a project and resolves when git exits with 0. */
export type GitRunner = (
  projectPath: string,
  gitArgs: string[],
  onOutput?: (chunk: string, stream?: 'stdout' | 'stderr') => void,
  signal?: AbortSignal
) => Promise<void>

export interface GitProgress {
  step: string
  percentage: number
  detail?: string
}

/**
 * Git runs inside the site's own moodle service (moodlehq/moodle-php-apache ships git), so
 * the user's computer needs nothing but Docker. The project folder is mounted at /project.
 * The container's default folder is the site's code. Git starts in / instead, because a
 * .git/config changed by code in the site could make git run other commands.
 */
export function gitInContainerArgs(
  projectPath: string,
  gitArgs: string[],
  containerName: string
): string[] {
  return [
    'compose',
    'run',
    '--rm',
    '--no-deps',
    '-T',
    '--entrypoint',
    'git',
    '--name',
    containerName,
    '-v',
    `${projectPath}:/project`,
    '--workdir',
    '/',
    'moodle',
    '-c',
    'safe.directory=*',
    ...gitArgs
  ]
}

/**
 * For git on the site's own code. Hooks and fsmonitor are off, and file modes are ignored,
 * because Docker reports them differently on each system.
 */
export const GIT_SAFETY = [
  'safe.directory=*',
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.fileMode=false',
  'advice.detachedHead=false'
].flatMap((setting) => ['-c', setting])

/**
 * The same, for a git command on the site's own code. It sees only what the site's container
 * sees, because the site's code can change .git/config, and some settings there (filters, for
 * example) run other commands.
 */
export function siteGitArgs(gitArgs: string[], containerName: string): string[] {
  return [
    'compose',
    'run',
    '--rm',
    '--no-deps',
    '-T',
    '--entrypoint',
    'git',
    '--name',
    containerName,
    '--workdir',
    '/',
    'moodle',
    '-C',
    '/var/www/html',
    ...GIT_SAFETY,
    ...gitArgs
  ]
}

/** Where a site's repository keeps the builds of a branch, which have no tag. */
export const BUILDS = 'refs/moodledocks/build/'

export function cloneArgs(tag: string): string[] {
  return [
    'clone',
    '--depth',
    '1',
    '--branch',
    tag,
    '--progress',
    MOODLE_REPO,
    '/project/moodlecode.partial'
  ]
}

/** Lists the remote tags of major.minor branches, without the peeled ^{} lines. */
export function lsRemoteTagsArgs(...versions: string[]): string[] {
  const patterns = versions.map((majorMinor) => `v${majorMinor}.*`)
  return ['ls-remote', '--tags', '--refs', MOODLE_REPO, ...patterns]
}

/**
 * Picks the highest stable vMAJOR.MINOR.PATCH tag from `git ls-remote --tags` output.
 * Stable means the patch is a plain integer, so rc, beta and alpha tags never match.
 */
export function latestStableTag(lsRemoteOutput: string, majorMinor: string): string | undefined {
  const prefix = `refs/tags/v${majorMinor}.`
  let best: string | undefined
  let bestPatch = -1
  for (const line of lsRemoteOutput.split(/\r?\n/)) {
    const ref = line.split('\t')[1]?.trim()
    if (!ref?.startsWith(prefix)) continue
    const suffix = ref.slice(prefix.length)
    if (!/^\d+$/.test(suffix)) continue
    const patch = Number(suffix)
    if (patch > bestPatch) {
      bestPatch = patch
      best = ref.slice('refs/tags/'.length)
    }
  }
  return best
}

/** The latest stable release tag of each version, in one request. */
export async function resolveLatestTags(
  projectPath: string,
  versions: string[],
  run: GitRunner = runGitInContainer
): Promise<Record<string, string>> {
  let output = ''
  await run(projectPath, lsRemoteTagsArgs(...versions), (chunk) => {
    output += chunk
  })
  const tags: Record<string, string> = {}
  for (const version of versions) {
    const tag = latestStableTag(output, version)
    if (tag) tags[version] = tag
  }
  return tags
}

/**
 * Finds the latest stable release tag for a major.minor version, e.g. "5.2" gives "v5.2.6".
 * It uses `git ls-remote` in the site's container, so the GitHub API rate limit does not apply.
 */
export async function resolveLatestTag(
  projectPath: string,
  majorMinor: string,
  run: GitRunner = runGitInContainer
): Promise<string> {
  const tag = (await resolveLatestTags(projectPath, [majorMinor], run))[majorMinor]
  if (!tag) throw new Error(`No stable release found for Moodle ${majorMinor} on GitHub`)
  return tag
}

/** The newest commit of a branch of Moodle. */
export async function resolveBranch(
  projectPath: string,
  branch: string,
  run: GitRunner = runGitInContainer
): Promise<string> {
  let output = ''
  await run(projectPath, ['ls-remote', MOODLE_REPO, `refs/heads/${branch}`], (chunk, stream) => {
    if (stream === 'stdout') output += chunk
  })
  const commit = /^[0-9a-f]{40}(?=\t)/m.exec(output)?.[0]
  if (!commit) throw new Error(`Moodle's ${branch} branch was not found on GitHub`)
  return commit
}

const PROGRESS_LINE =
  /^([A-Za-z ]+):\s+(\d{1,3})%\s+\([^)]*\)(?:,\s*([^,]*?\|[^,]*?))?(?:,\s*done\.)?$/

export function parseGitProgress(line: string): GitProgress | undefined {
  const match = PROGRESS_LINE.exec(line.trim())
  if (!match) return undefined
  return { step: match[1].trim(), percentage: Number(match[2]), detail: match[3]?.trim() }
}

// Share of the progress bar for each clone step; receiving the objects takes most of the time.
const CLONE_STEPS: Record<string, [number, number]> = {
  'Receiving objects': [0, 80],
  'Resolving deltas': [80, 85],
  'Updating files': [85, 100]
}

export function overallClonePercent(progress: GitProgress): number | undefined {
  const range = CLONE_STEPS[progress.step]
  if (!range) return undefined
  const [start, end] = range
  return Math.round(start + ((end - start) * progress.percentage) / 100)
}

/** A readable error from git's output: only its error lines, without any progress. */
export function gitErrorMessage(command: string, code: number | null, output: string): string {
  const retry = command === 'clone' ? ' Select Retry to try again.' : ''
  const errors = output
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => /^(fatal|error):/i.test(line))
  if (errors.length > 0) return `git ${command} failed: ${errors.slice(-2).join(' ')}.${retry}`
  return `git ${command} stopped before it finished (exit ${code}).${retry}`
}

export const runGitInContainer: GitRunner = (projectPath, gitArgs, onOutput, signal) => {
  const name = helperName('git', projectPath)
  const dockerArgs = gitInContainerArgs(projectPath, gitArgs, name)
  return runGit(projectPath, gitArgs[0], dockerArgs, name, onOutput, signal)
}

/** Runs git on the site's own code. */
export const runSiteGit: GitRunner = (projectPath, gitArgs, onOutput, signal) => {
  const name = helperName('git', projectPath)
  return runGit(projectPath, gitArgs[0], siteGitArgs(gitArgs, name), name, onOutput, signal)
}

export function runGit(
  projectPath: string,
  command: string,
  dockerArgs: string[],
  name: string,
  onOutput: Parameters<GitRunner>[2],
  signal?: AbortSignal,
  encoding: BufferEncoding = 'utf8'
): Promise<void> {
  return new Promise((resolve, reject) => {
    const options = { cwd: projectPath, windowsHide: true, env: process.env }
    const proc = spawn('docker', dockerArgs, options)
    const stop = (): void => void proc.kill()
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
    let tail = ''
    const collect =
      (stream: 'stdout' | 'stderr') =>
      (text: string): void => {
        tail = (tail + text).slice(-2000)
        onOutput?.(text, stream)
      }
    // Keeps a character whole when it is split between two chunks
    proc.stdout.setEncoding(encoding)
    proc.stdout.on('data', collect('stdout'))
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', collect('stderr'))
    proc.on('error', reject)
    proc.on('close', (code) => {
      signal?.removeEventListener('abort', stop)
      if (code === 0) return resolve()
      const fail = (): void => reject(new Error(gitErrorMessage(command, code, tail)))
      if (!signal?.aborted) return fail()
      // Compose exits without stopping the container, so remove it before reporting back.
      const remove = spawn('docker', ['rm', '--force', name], options)
      remove.on('error', fail)
      remove.on('close', fail)
    })
  })
}

/** The site has Moodle code once config-dist.php exists (it ships in every release). */
export async function isCodePresent(projectPath: string): Promise<boolean> {
  try {
    await fs.access(join(projectPath, 'moodlecode', 'config-dist.php'))
    return true
  } catch {
    return false
  }
}

/**
 * Shallow-clones a Moodle tag or branch into moodlecode/. The clone goes to moodlecode.partial/ first,
 * so a failed clone never leaves a half-filled moodlecode/.
 */
export async function cloneMoodle(
  projectPath: string,
  ref: string,
  options: {
    run?: GitRunner
    onProgress?: (progress: GitProgress) => void
    onLog?: (line: string) => void
    isBranch?: boolean
  } = {}
): Promise<void> {
  const run = options.run ?? runGitInContainer
  const partial = join(projectPath, 'moodlecode.partial')
  const target = join(projectPath, 'moodlecode')

  await fs.rm(partial, { recursive: true, force: true })

  // Git rewrites its progress line with \r; report each version of it.
  let pending = ''
  const onOutput = (chunk: string): void => {
    pending += chunk
    const lines = pending.split(/[\r\n]/)
    pending = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const progress = parseGitProgress(line)
      if (progress) options.onProgress?.(progress)
      else options.onLog?.(line)
    }
  }

  try {
    await run(projectPath, cloneArgs(ref), onOutput)
    if (options.isBranch) {
      // A branch moves on, so this remembers which build the site has.
      const code = ['-C', '/project/moodlecode.partial']
      await run(projectPath, [...code, 'update-ref', `${BUILDS}installed`, 'HEAD'])
    }
  } catch (err) {
    await fs.rm(partial, { recursive: true, force: true })
    throw err
  }

  // Docker creates an empty moodlecode/ for the bind mount when it runs the container.
  // rmdir only removes an empty folder, so code that is already there is never deleted.
  try {
    await fs.rmdir(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      await fs.rm(partial, { recursive: true, force: true })
      throw new Error(`${target} already has files in it; the clone was not moved in`)
    }
  }
  await fs.rename(partial, target)
  log.info(`Cloned Moodle ${ref} into ${target}`)
}
