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
  for (const file of added) {
    const found = await inTheWay(join(path, 'moodlecode'), file)
    if (found && !removed.has(found.toLowerCase())) blocking.add(found)
  }
  return [...blocking]
}

/** The file itself, or the first part of its path that exists and isn't a folder. */
async function inTheWay(root: string, file: string): Promise<string | undefined> {
  const parts = file.split('/')
  for (let length = 1; length <= parts.length; length++) {
    const part = parts.slice(0, length).join('/')
    try {
      const stats = await fs.lstat(join(root, part))
      if (length === parts.length || !stats.isDirectory()) return part
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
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

/** Git refuses to work while the lock file of a command that was cut off is still there. */
export async function clearGitLock(
  path: string,
  run: ShellRunner = runProjectShell
): Promise<void> {
  // The site's code can replace .git with a link to a folder outside the site.
  await run(path, '[ -L moodlecode/.git ] || rm -f moodlecode/.git/*.lock')
}
