import { execFileSync } from 'child_process'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execFile } from 'child_process'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { MOODLE_REPO, siteGitArgs, type GitRunner } from './git-service'
import {
  addOnFolders,
  alignWithTag,
  leftoverFiles,
  planMoves,
  blockingFiles,
  checkOut,
  clearGitLock,
  currentCommit,
  editedFiles,
  ensureTag,
  extraFiles,
  isGitSite,
  switchToGit,
  tagFor
} from './git-update'
import type { ShellRunner } from './snapshot'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

/** Answers each git command by its first words; an Error makes the command fail. */
function fakeGit(answers: Record<string, string | Error> = {}): {
  run: GitRunner
  commands: string[]
} {
  const commands: string[] = []
  const run: GitRunner = async (_path, args, onOutput) => {
    const command = args.join(' ')
    commands.push(command)
    const key = Object.keys(answers).find((start) => command.startsWith(start))
    const answer = key === undefined ? '' : answers[key]
    if (answer instanceof Error) throw answer
    onOutput?.(' Container demo-moodle-run Creating \n', 'stderr')
    if (answer) onOutput?.(answer, 'stdout')
  }
  return { run, commands }
}

describe('siteGitArgs', () => {
  const args = siteGitArgs(['status'], 'git-1')
  const beforeGit = args.slice(0, args.indexOf('moodle'))
  const gitPart = args.slice(args.indexOf('moodle') + 1)

  it("works on the site's code and starts git outside it", () => {
    expect(beforeGit[beforeGit.indexOf('--workdir') + 1]).toBe('/')
    expect(gitPart.slice(0, 2)).toEqual(['-C', '/var/www/html'])
    expect(gitPart.at(-1)).toBe('status')
  })

  it('gives git no access to the rest of the project folder', () => {
    expect(beforeGit).not.toContain('-v')
  })

  it('turns off the settings in .git/config that run other commands', () => {
    expect(gitPart).toContain('core.hooksPath=/dev/null')
    expect(gitPart).toContain('core.fsmonitor=false')
  })

  it('ignores file modes, which Docker reports differently on each system', () => {
    expect(gitPart).toContain('core.fileMode=false')
  })
})

describe('tagFor', () => {
  it.each([
    ['5.3', 'v5.3.0'],
    ['5.3.1', 'v5.3.1'],
    ['4.5.17', 'v4.5.17']
  ])('gives the tag of %s', (release, tag) => {
    expect(tagFor(release)).toBe(tag)
  })

  it.each(['5.3.1+', '6.0dev', '--upload-pack=x'])('refuses %s, which has no tag', (release) => {
    expect(() => tagFor(release)).toThrow()
  })
})

describe('git steps of an update', () => {
  let path: string

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-git-update-'))
    await fs.mkdir(join(path, 'moodlecode', '.git'), { recursive: true })
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it('sees a site without a .git folder as a ZIP site, without running git', async () => {
    await fs.rm(join(path, 'moodlecode', '.git'), { recursive: true })
    const git = fakeGit()
    expect(await isGitSite(path, git.run)).toBe(false)
    expect(git.commands).toEqual([])
  })

  it('sees a site with an unfinished switch to git as a ZIP site', async () => {
    const git = fakeGit({ worktree: `worktree /var/www/html\nHEAD ${'0'.repeat(40)}\n` })
    expect(await isGitSite(path, git.run)).toBe(false)
  })

  it('sees a site with a commit as a git site', async () => {
    const git = fakeGit({ worktree: `worktree /var/www/html\nHEAD ${'a'.repeat(40)}\n` })
    expect(await isGitSite(path, git.run)).toBe(true)
  })

  it('stops when git cannot answer, so a git site is never taken for a ZIP site', async () => {
    const broken = fakeGit({ worktree: new Error('no Docker'), 'for-each-ref': new Error('no') })
    await expect(isGitSite(path, broken.run)).rejects.toThrow('no Docker')
    await expect(ensureTag(path, 'v5.3.2', broken.run)).rejects.toThrow('no')
  })

  it('downloads a tag from the Moodle repository by its full address', async () => {
    const git = fakeGit({ 'rev-parse --is-shallow': 'true\n' })
    await ensureTag(path, 'v5.3.2', git.run)
    expect(git.commands.at(-1)).toBe(
      `fetch --no-tags --progress --depth 1 ${MOODLE_REPO} refs/tags/v5.3.2:refs/tags/v5.3.2`
    )
  })

  it('keeps the history of a site with a full Moodle clone', async () => {
    const git = fakeGit({ 'rev-parse --is-shallow': 'false\n' })
    await ensureTag(path, 'v5.3.2', git.run)
    expect(git.commands.at(-1)).not.toContain('--depth')
  })

  it('skips the download for a tag that is already there', async () => {
    const git = fakeGit({ 'for-each-ref': 'refs/tags/v5.3.2\n' })
    await ensureTag(path, 'v5.3.2', git.run)
    expect(git.commands).toHaveLength(1)
  })

  it('switches a ZIP site to git without changing its files', async () => {
    const git = fakeGit()
    await switchToGit(path, 'v5.3.1', git.run)
    expect(git.commands[0]).toBe('init --quiet')
    expect(git.commands[1]).toContain('fetch --no-tags --progress --depth 1')
    expect(git.commands.at(-1)).toBe('reset --quiet v5.3.1')
    expect(git.commands.join()).not.toContain('--hard')
  })

  it('lists edited core files against the installed release, so committed edits count', async () => {
    const git = fakeGit({ diff: 'public/index.php\0lib/a file.php\0' })
    expect(await editedFiles(path, 'v5.3.1', git.run)).toEqual([
      'public/index.php',
      'lib/a file.php'
    ])
    expect(git.commands).toEqual([
      'diff --no-ext-diff --no-textconv --no-renames --name-only --diff-filter=a -z v5.3.1 --'
    ])
  })

  it('gives an empty list for untouched code', async () => {
    expect(await editedFiles(path, 'v5.3.1', fakeGit().run)).toEqual([])
  })

  it('finds files of the site that have the name of a new core file', async () => {
    await fs.writeFile(join(path, 'moodlecode', 'mine.php'), '')
    const git = fakeGit({ diff: 'A\0mine.php\0A\0lib/new.php\0' })
    expect(await blockingFiles(path, 'v5.3.1', 'v5.3.2', git.run)).toEqual(['mine.php'])
    expect(git.commands[0]).toContain('--name-status --diff-filter=AD -z v5.3.1 v5.3.2 --')
  })

  it('finds a file or link of the site where the new release needs a folder', async () => {
    await fs.mkdir(join(path, 'moodlecode', 'local'))
    await fs.writeFile(join(path, 'moodlecode', 'local', 'foo'), 'mine')
    await fs.symlink('/nowhere', join(path, 'moodlecode', 'local', 'link'))
    const git = fakeGit({ diff: 'A\0local/foo/a.php\0A\0local/foo/b.php\0A\0local/link/a.php\0' })
    expect(await blockingFiles(path, 'v5.3.1', 'v5.3.2', git.run)).toEqual([
      'local/foo',
      'local/link'
    ])
  })

  it('accepts core files that the release replaces or renames', async () => {
    await fs.writeFile(join(path, 'moodlecode', 'old'), '')
    await fs.writeFile(join(path, 'moodlecode', 'Name.php'), '')
    const git = fakeGit({ diff: 'D\0old\0A\0old/new.php\0D\0Name.php\0A\0name.php\0' })
    expect(await blockingFiles(path, 'v5.3.1', 'v5.3.2', git.run)).toEqual([])
  })

  it('finds files in git that are not part of the release, such as add-ons', async () => {
    const git = fakeGit({ diff: 'mod/addon/version.php\0' })
    expect(await extraFiles(path, 'v5.3.1', git.run)).toEqual(['mod/addon/version.php'])
    expect(git.commands[0]).toContain('--diff-filter=A -z v5.3.1 --')
    await editedFiles(path, 'v5.3.1', git.run)
    expect(git.commands[1]).toContain('--diff-filter=a -z v5.3.1 --')
  })

  it('reads the current commit without the lines Docker prints', async () => {
    const commit = 'a'.repeat(40)
    expect(await currentCommit(path, fakeGit({ 'rev-parse': `${commit}\n` }).run)).toBe(commit)
  })

  it('checks out a version, and overwrites changed core files only when asked', async () => {
    const git = fakeGit()
    await checkOut(path, 'v5.3.2', { run: git.run })
    await checkOut(path, 'abc', { run: git.run, force: true })
    expect(git.commands).toEqual([
      'checkout --quiet --detach v5.3.2',
      'checkout --quiet --detach --force abc'
    ])
  })

  it('removes the lock file of a git command that was cut off', async () => {
    const lock = join(path, 'moodlecode', '.git', 'index.lock')
    await fs.writeFile(lock, '')
    const run: ShellRunner = async (cwd, script) =>
      (await promisify(execFile)('/bin/sh', ['-c', script], { cwd })).stdout
    await clearGitLock(path, run)
    await expect(fs.access(lock)).rejects.toThrow()
    await expect(clearGitLock(path, run)).resolves.toBeUndefined()
  })

  it.runIf(process.platform === 'darwin')(
    "leaves lock files outside the site alone when the site's .git is a link",
    async () => {
      const outside = await fs.mkdtemp(join(tmpdir(), 'moodledocks-outside-'))
      await fs.writeFile(join(outside, 'yarn.lock'), '')
      await fs.rm(join(path, 'moodlecode', '.git'), { recursive: true, force: true })
      await fs.symlink(outside, join(path, 'moodlecode', '.git'))
      await clearGitLock(path)
      expect(await fs.readdir(outside)).toEqual(['yarn.lock'])
      await fs.rm(outside, { recursive: true, force: true })
    }
  )
})

describe('add-ons', () => {
  let path: string
  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-addons-'))
    await fs.mkdir(join(path, 'moodlecode', 'local', 'mine'), { recursive: true })
    await fs.writeFile(join(path, 'moodlecode', 'local', 'mine', 'version.php'), '')
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it('plans to move everything that is not part of Moodle, except hidden files', async () => {
    const git = fakeGit({
      'ls-files': 'local/mine/\0theme/boost/pix/logo.png\0.claude/\0',
      diff: 'public/index.php\0public/local/readme.txt\0'
    })
    expect(await planMoves(path, 'v4.5.17', 'v5.1.10', git.run)).toEqual({
      moves: ['local/mine', 'theme/boost/pix/logo.png'],
      conflicts: []
    })
    // Not --exclude-standard: people list their add-ons in .git/info/exclude
    expect(git.commands[0]).toBe(
      'ls-files --others --directory --no-empty-directory --exclude-per-directory=.gitignore -z'
    )
  })

  it.each([
    ['an add-on that is part of Moodle now', 'mod/board/', 'public/mod/board/lib.php'],
    ["the site's own public folder", 'public/', 'public/index.php'],
    ['a file inside its own public folder', 'public/x.php', 'public/index.php']
  ])('reports %s instead of moving it', async (_case, own, added) => {
    const git = fakeGit({ 'ls-files': `${own}\0`, diff: `${added}\0` })
    const { moves, conflicts } = await planMoves(path, 'v4.5.17', 'v5.1.10', git.run)
    expect(moves).toEqual([])
    expect(conflicts).toEqual([own.replace(/\/$/, '')])
  })

  const removed =
    'D\0mod/chat/version.php\0D\0mod/page/version.php\0D\0blocks/gone/version.php\0' +
    'D\0auth/cas/version.php\0D\0mod/quiz/report/x/version.php\0A\0public/mod/page/version.php\0'

  it('finds files in activities and blocks that the new version removes', async () => {
    const git = fakeGit({ diff: removed, 'ls-files': 'mod/chat/lang/ja/chat.php\0' })
    expect(await leftoverFiles(path, 'v4.5.17', 'v5.1.10', true, git.run)).toEqual([
      'mod/chat/lang/ja/chat.php'
    ])
    // Ignored files stay behind in the old layout, where Moodle doesn't look
    expect(git.commands[1]).toBe(
      'ls-files --others --exclude-per-directory=.gitignore -z -- mod/chat blocks/gone'
    )
  })

  it('also finds ignored files, such as .DS_Store, when the layout stays the same', async () => {
    const git = fakeGit({
      diff: 'D\0public/blocks/gone/version.php\0',
      'ls-files': 'public/blocks/gone/.DS_Store\0'
    })
    expect(await leftoverFiles(path, 'v5.1.10', 'v5.3.2', false, git.run)).toEqual([
      'public/blocks/gone/.DS_Store'
    ])
    expect(git.commands[1]).toBe('ls-files --others -z -- public/blocks/gone')
  })

  it('looks for nothing when no activity or block is removed', async () => {
    const git = fakeGit({ diff: 'A\0public/mod/new/version.php\0' })
    expect(await leftoverFiles(path, 'v5.1.10', 'v5.2.6', false, git.run)).toEqual([])
    expect(git.commands).toHaveLength(1)
  })

  it("leaves the user's files next to config.php, which can load them", async () => {
    const git = fakeGit({ 'ls-files': 'config-local.php\0notes/\0local/mine/\0' })
    expect(await planMoves(path, 'v4.5.17', 'v5.1.10', git.run)).toEqual({
      moves: ['local/mine'],
      conflicts: []
    })
  })

  it('names the folders that are add-ons', async () => {
    const git = fakeGit({ 'ls-files': 'local/mine/\0notes/\0a.txt\0' })
    expect(await addOnFolders(path, git.run)).toEqual(['local/mine'])
  })
})

describe('with real git', () => {
  let path: string
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', join(path, 'moodlecode'), ...args], { encoding: 'utf8' })
  const run: GitRunner = async (_path, args, onOutput) => {
    const output = git(...args)
    onOutput?.(output, 'stdout')
  }
  const code = (file: string): string => join(path, 'moodlecode', file)
  const commit = (message: string): string =>
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', message)

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-real-git-'))
    await fs.mkdir(join(path, 'moodlecode'))
    git('init', '-q', '-b', 'mine')
    for (const release of ['1', '2']) {
      await fs.writeFile(code('core.php'), release)
      git('add', '.')
      commit(release)
      // Annotated, like Moodle's own tags
      git(
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        'tag',
        '-am',
        'r',
        `v5.3.${release}`
      )
    }
    git('reset', '-q', '--hard', 'v5.3.1')
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it('updates a site after a committed edit was undone in its files', async () => {
    await fs.writeFile(code('core.php'), 'edited')
    commit('my edit')
    const mine = git('rev-parse', 'mine')
    expect(await editedFiles(path, 'v5.3.1', run)).toEqual(['core.php'])
    git('restore', '--source=v5.3.1', '--staged', '--worktree', 'core.php')
    expect(await editedFiles(path, 'v5.3.1', run)).toEqual([])

    await alignWithTag(path, 'v5.3.1', run)
    expect(await currentCommit(path, run)).toBe(git('rev-parse', 'v5.3.1^{commit}').trim())
    await checkOut(path, 'v5.3.2', { run })
    expect(await fs.readFile(code('core.php'), 'utf8')).toBe('2')
    expect(git('rev-parse', 'mine')).toBe(mine)
  })

  it('keeps an add-on that was taken out of git, without a commit', async () => {
    await fs.writeFile(code('addon.php'), 'addon')
    git('add', '.')
    commit('addon')
    expect(await extraFiles(path, 'v5.3.1', run)).toEqual(['addon.php'])
    git('rm', '-q', '--cached', 'addon.php')
    expect(await extraFiles(path, 'v5.3.1', run)).toEqual([])

    await alignWithTag(path, 'v5.3.1', run)
    await checkOut(path, 'v5.3.2', { run })
    await checkOut(path, 'v5.3.1', { run, force: true })
    expect(await fs.readFile(code('addon.php'), 'utf8')).toBe('addon')
  })
})
