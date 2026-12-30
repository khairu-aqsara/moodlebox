import { promises as fs } from 'fs'
import { join } from 'path'
import { MOODLE_REPO, runSiteGit, type GitRunner } from './git-service'
import { runProjectShell, type ShellRunner } from './snapshot'

/** Moodle calls the first release of a version "5.3", while its tag is v5.3.0. */
export function tagFor(release: string): string {
  const match = /^(\d+\.\d+)(?:\.(\d+))?$/.exec(release)
  if (!match) throw new Error(`Moodle ${release} has no release tag`)
  return `v${match[1]}.${match[2] ?? 0}`
}

async function gitOutput(path: string, args: string[], run: GitRunner): Promise<string> {
  let output = ''
  await run(path, args, (chunk, stream) => {
    if (stream === 'stdout') output += chunk
  })
  return output
}

/**
 * A switch to git that was cut off leaves a .git folder without a commit; it is repeated.
 * Any other problem is an error: switching a git site again would move the user's branch.
 */
export async function isGitSite(path: string, run: GitRunner = runSiteGit): Promise<boolean> {
  try {
    await fs.access(join(path, 'moodlecode', '.git'))
  } catch {
    return false
  }
  try {
    // Unlike rev-parse, this also succeeds in a repository without a commit.
    const worktrees = await gitOutput(path, ['worktree', 'list', '--porcelain'], run)
    return !/^HEAD 0+$/m.test(worktrees)
  } catch (error) {
    if (error instanceof Error && /not a git repository/i.test(error.message)) return false
    throw error
  }
}

/** Downloads one release tag, unless the site already has it. */
export async function ensureTag(
  path: string,
  tag: string,
  run: GitRunner = runSiteGit
): Promise<void> {
  const ref = `refs/tags/${tag}`
  if ((await gitOutput(path, ['for-each-ref', '--format=%(refname)', ref], run)).trim()) return
  // A shallow fetch into a full clone would cut off its history.
  const shallow = await gitOutput(path, ['rev-parse', '--is-shallow-repository'], run)
  await fetchTag(path, tag, shallow.trim() === 'true', run)
}

function fetchTag(path: string, tag: string, shallow: boolean, run: GitRunner): Promise<void> {
  const ref = `refs/tags/${tag}`
  const depth = shallow ? ['--depth', '1'] : []
  return run(path, ['fetch', '--no-tags', '--progress', ...depth, MOODLE_REPO, `${ref}:${ref}`])
}

/** Adds git to a site installed from a ZIP file. The site's files stay as they are. */
export async function switchToGit(
  path: string,
  tag: string,
  run: GitRunner = runSiteGit
): Promise<void> {
  await run(path, ['init', '--quiet'])
  await fetchTag(path, tag, true, run)
  await run(path, ['reset', '--quiet', tag])
}

async function changedFiles(
  path: string,
  tag: string,
  filter: string,
  run: GitRunner
): Promise<string[]> {
  const options = ['--no-ext-diff', '--no-textconv', '--no-renames', '--name-only']
  const args = ['diff', ...options, `--diff-filter=${filter}`, '-z', tag, '--']
  return (await gitOutput(path, args, run)).split('\0').filter(Boolean)
}

/**
 * Core files that differ from the release. Comparing with the release and not with the last
 * commit also finds changes that were committed.
 */
export const editedFiles = (
  path: string,
  tag: string,
  run: GitRunner = runSiteGit
): Promise<string[]> => changedFiles(path, tag, 'a', run)

/** Files in the site's git repository that the release doesn't have; an update removes them. */
export const extraFiles = (
  path: string,
  tag: string,
  run: GitRunner = runSiteGit
): Promise<string[]> => changedFiles(path, tag, 'A', run)

/** Files of the site at paths that the new release adds. Git would refuse to overwrite them. */
export async function blockingFiles(
  path: string,
  from: string,
  to: string,
  run: GitRunner = runSiteGit
): Promise<string[]> {
  const options = ['--no-ext-diff', '--no-renames', '--name-status', '--diff-filter=AD', '-z']
  const fields = (await gitOutput(path, ['diff', ...options, from, to, '--'], run)).split('\0')
  const added: string[] = []
  // In lower case, because macOS and Windows see a file with a new spelling as the same file.
  const removed = new Set<string>()
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] === 'A') added.push(fields[i + 1])
    else removed.add(fields[i + 1].toLowerCase())
  }
  const blocking = new Set<string>()
  const known = new Map<string, boolean>()
  for (const file of added) {
    const found = await inTheWay(join(path, 'moodlecode'), file, known)
    if (found && !removed.has(found.toLowerCase())) blocking.add(found)
  }
  return [...blocking]
}

/** The file itself, or the first part of its path that exists and isn't a folder. */
async function inTheWay(
  root: string,
  file: string,
  known: Map<string, boolean>
): Promise<string | undefined> {
  const parts = file.split('/')
  for (let length = 1; length <= parts.length; length++) {
    const part = parts.slice(0, length).join('/')
    // A new version can add tens of thousands of files in the same folders.
    const isFolder = known.get(part)
    if (isFolder === false) return undefined
    if (isFolder) continue
    try {
      const stats = await fs.lstat(join(root, part))
      if (length === parts.length || !stats.isDirectory()) return part
      known.set(part, true)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      known.set(part, false)
      return undefined
    }
  }
  return undefined
}

/**
 * Points HEAD and the index at the installed release, whose files the site has. Without this,
 * a commit or a staged change of the user stops the checkout, although the files are right.
 * The user's branch stays as it is.
 */
export async function alignWithTag(
  path: string,
  tag: string,
  run: GitRunner = runSiteGit
): Promise<void> {
  await run(path, ['update-ref', '--no-deref', 'HEAD', `refs/tags/${tag}^{commit}`])
  await run(path, ['reset', '--quiet'])
}

export async function currentCommit(path: string, run: GitRunner = runSiteGit): Promise<string> {
  return (await gitOutput(path, ['rev-parse', 'HEAD'], run)).trim()
}

export async function checkOut(
  path: string,
  ref: string,
  options: { run?: GitRunner; force?: boolean } = {}
): Promise<void> {
  const force = options.force ? ['--force'] : []
  await (options.run ?? runSiteGit)(path, ['checkout', '--quiet', '--detach', ...force, ref])
}

/** Everything in the code folder that isn't in git: add-ons and other files of the user. */
async function ownFiles(path: string, run: GitRunner): Promise<string[]> {
  const options = ['--others', '--directory', '--no-empty-directory']
  // Only Moodle's own ignore file counts: people list their add-ons in .git/info/exclude.
  const args = ['ls-files', ...options, '--exclude-per-directory=.gitignore', '-z']
  return (await gitOutput(path, args, run))
    .split('\0')
    .filter((file) => file && !file.startsWith('.'))
    .map((file) => file.replace(/\/$/, ''))
}

/** The site's own folders that are Moodle add-ons. */
export async function addOnFolders(path: string, run: GitRunner = runSiteGit): Promise<string[]> {
  const found: string[] = []
  for (const folder of await ownFiles(path, run)) {
    const isAddOn = await fs.access(join(path, 'moodlecode', folder, 'version.php')).then(
      () => true,
      () => false
    )
    if (isAddOn) found.push(folder)
  }
  return found
}

/**
 * Moodle 5.1 moved its code into the folder public/. Git moves the core files, and this lists
 * the site's own files, which have to move with them. A conflict is something that Moodle
 * itself now has in the new place. Files and folders next to config.php stay: they are never
 * add-ons, and config.php can load them.
 */
export async function planMoves(
  path: string,
  from: string,
  to: string,
  run: GitRunner = runSiteGit
): Promise<{ moves: string[]; conflicts: string[] }> {
  const own = await ownFiles(path, run)
  const options = ['--no-ext-diff', '--no-renames', '--name-only', '--diff-filter=A', '-z']
  const added = new Set<string>()
  for (const file of (await gitOutput(path, ['diff', ...options, from, to, '--'], run)).split(
    '\0'
  )) {
    // The file and all its folders
    for (let end = file.length; end > 0; end = file.lastIndexOf('/', end - 1)) {
      added.add(file.slice(0, end))
    }
  }
  const isConflict = (file: string): boolean =>
    file === 'public' || file.startsWith('public/') || added.has(`public/${file}`)
  return {
    moves: own.filter((file) => file.includes('/') && !isConflict(file)),
    conflicts: own.filter(isConflict)
  }
}

/**
 * The site's own files in activities and blocks that the new release no longer has. They would
 * keep the folder in place, and Moodle stops at an activity or block without a version.php.
 */
export async function leftoverFiles(
  path: string,
  from: string,
  to: string,
  newLayout: boolean,
  run: GitRunner = runSiteGit
): Promise<string[]> {
  const options = ['--no-ext-diff', '--no-renames', '--name-status', '--diff-filter=AD', '-z']
  const fields = (await gitOutput(path, ['diff', ...options, from, to, '--'], run)).split('\0')
  const added = new Set<string>()
  const removed: string[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] === 'A') added.add(fields[i + 1])
    else if (/^(public\/)?(mod|blocks)\/[^/]+\/version\.php$/.test(fields[i + 1])) {
      removed.push(fields[i + 1])
    }
  }
  const folders = removed
    .filter((file) => !(newLayout && added.has(`public/${file}`)))
    .map((file) => file.replace(/\/version\.php$/, ''))
  if (folders.length === 0) return []
  // Ignored files don't move to the new layout, and Moodle no longer looks in the old one.
  const ignore = newLayout ? ['--exclude-per-directory=.gitignore'] : []
  const args = ['ls-files', '--others', ...ignore, '-z', '--', ...folders]
  return (await gitOutput(path, args, run)).split('\0').filter(Boolean)
}

/** Git refuses to work while the lock file of a command that was cut off is still there. */
export async function clearGitLock(
  path: string,
  run: ShellRunner = runProjectShell
): Promise<void> {
  // The site's code can replace .git with a link to a folder outside the site.
  await run(path, '[ -L moodlecode/.git ] || rm -f moodlecode/.git/*.lock')
}
