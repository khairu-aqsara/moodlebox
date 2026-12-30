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
export async function ownFiles(path: string, run: GitRunner = runSiteGit): Promise<string[]> {
  const options = ['--others', '--directory', '--no-empty-directory']
  // Only Moodle's own ignore file counts: people list their add-ons in .git/info/exclude.
  const args = ['ls-files', ...options, '--exclude-per-directory=.gitignore', '-z']
  return (await gitOutput(path, args, run))
    .split('\0')
    .filter((file) => file && !file.startsWith('.'))
    .map((file) => file.replace(/\/$/, ''))
}

// The Composer files have their own place in a snapshot. Developer tools can be very large, so
// a snapshot leaves them out and a restore leaves them alone.
const NOT_OWN = ['vendor', 'node_modules']

/** Add-ons that the user added to the site's git repository as repositories of their own. */
async function submodules(path: string, run: GitRunner): Promise<string[]> {
  return (await gitOutput(path, ['ls-files', '--stage', '-z'], run))
    .split('\0')
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
}

/** Files that are not in git, also what a .gitignore hides: it can list an add-on. */
async function ownFilesOnDisk(path: string, run: GitRunner): Promise<string[]> {
  const args = ['ls-files', '--others', '--directory', '--no-empty-directory', '-z']
  return (await gitOutput(path, args, run))
    .split('\0')
    .map((file) => file.replace(/\/$/, ''))
    .filter((file) => file && !NOT_OWN.includes(file))
}

/** Everything in the code folder that git can't bring back. */
export const ownCode = async (path: string, run: GitRunner): Promise<string[]> => [
  ...(await ownFilesOnDisk(path, run)),
  ...(await submodules(path, run))
]

/** Files whose changes git doesn't report, because the user told it to ignore them. */
async function flaggedFiles(path: string, run: GitRunner): Promise<string[]> {
  return (await gitOutput(path, ['ls-files', '-v', '-z'], run))
    .split('\0')
    .filter((entry) => /^[a-zS] /.test(entry))
    .map((entry) => entry.slice(2))
}

/** The name has one character for each byte; see codeGit. */
async function isMissing(path: string, file: string): Promise<boolean> {
  const name = Buffer.from(file, 'latin1')
  try {
    await fs.lstat(Buffer.concat([Buffer.from(join(path, 'moodlecode', '/')), name]))
    return false
  } catch (error) {
    // A file that the user may not look at does exist, and tar runs as root.
    return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
  }
}

/**
 * How the code differs from its commit: what to save, and what the user deleted. A path can be
 * in both, for example a file that the user replaced with a folder: a restore first deletes
 * and then extracts.
 */
export async function codeChanges(
  path: string,
  run: GitRunner
): Promise<{ save: string[]; deleted: string[] }> {
  const own = await ownFilesOnDisk(path, run)
  const edited = await changedFiles(path, 'HEAD', 'd', run)
  const deleted = new Set(await changedFiles(path, 'HEAD', 'D', run))
  const flagged: string[] = []
  for (const file of await flaggedFiles(path, run)) {
    if (await isMissing(path, file)) deleted.add(file)
    else flagged.push(file)
  }
  // A submodule that the user deleted is still listed.
  const present: string[] = []
  for (const file of await submodules(path, run)) {
    if (!(await isMissing(path, file))) present.push(file)
  }
  return { save: [...new Set([...own, ...edited, ...flagged, ...present])], deleted: [...deleted] }
}

/** Keeps the commit of a snapshot in the repository when the user's branch moves away from it. */
export const keepCommit = (path: string, commit: string, run: GitRunner): Promise<void> =>
  run(path, ['update-ref', '--no-deref', 'refs/moodledocks/snapshot', commit])

/**
 * Makes the code exactly as in a commit. With a new index, files that the user told git to
 * ignore can't stop it, and files that a cut-off checkout left behind count as not in git.
 */
export async function resetCode(
  path: string,
  commit: string,
  newIndex: boolean,
  run: GitRunner
): Promise<void> {
  if (!newIndex) return checkOut(path, commit, { run, force: true })
  await run(path, ['read-tree', '--empty'])
  try {
    await checkOut(path, commit, { run, force: true })
  } catch {
    // The repository can be damaged. The list of files is enough to remove them later.
    await run(path, ['read-tree', commit])
  }
}

export async function hasCommit(
  path: string,
  commit: string,
  run: GitRunner = runSiteGit
): Promise<boolean> {
  return run(path, ['cat-file', '-e', `${commit}^{commit}`]).then(
    () => true,
    () => false
  )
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
