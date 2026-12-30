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
  buildRef,
  installedBuild,
  keepBuild,
  alignWithTag,
  leftoverFiles,
  planMoves,
  blockingFiles,
  checkOut,
  clearGitLock,
  currentCommit,
  compareCode,
  ensureTag,
  codeChanges,
  keepCommit,
  ownCode,
  resetCode,
  hasCommit,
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

describe('builds of a branch', () => {
  let path: string
  let moodle: string
  const git = (folder: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e.com', ...args], {
      cwd: folder,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  const run: GitRunner = async (_path, args, onOutput) => {
    const local = args.map((arg) => (arg === MOODLE_REPO ? `file://${moodle}` : arg))
    const output = git(join(path, 'moodlecode'), ...local)
    onOutput?.(output, 'stdout')
  }
  const release = async (text: string, date: string): Promise<string> => {
    await fs.writeFile(join(moodle, 'version.php'), text)
    git(moodle, 'add', '.')
    vi.stubEnv('GIT_COMMITTER_DATE', date)
    git(moodle, 'commit', '--quiet', '-m', text)
    vi.unstubAllEnvs()
    return git(moodle, 'rev-parse', 'HEAD')
  }

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-builds-'))
    moodle = join(path, 'upstream')
    await fs.mkdir(moodle)
    git(moodle, 'init', '--quiet', '--initial-branch=main')
    git(moodle, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    await release('one', '2026-12-01T00:00:00Z')
    git(
      path,
      'clone',
      '--quiet',
      '--depth',
      '1',
      '--branch',
      'main',
      `file://${moodle}`,
      'moodlecode'
    )
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it('updates from the first install to a newer build, and back', async () => {
    const first = await installedBuild(path, 'main', run)
    expect(first).toBe(await currentCommit(path, run))
    const next = buildRef(await release('two', '2026-12-08T00:00:00Z'))
    await release('three', '2026-12-15T00:00:00Z')
    await ensureTag(path, next, run)
    await alignWithTag(path, first, run)
    const before = await currentCommit(path, run)
    await checkOut(path, next, { run })
    expect(await fs.readFile(join(path, 'moodlecode', 'version.php'), 'utf8')).toBe('two')
    expect(buildRef(await installedBuild(path, 'main', run))).toBe(next)
    expect((await compareCode(path, next, run)).edited).toEqual([])
    await checkOut(path, before, { run, force: true })
    expect(await installedBuild(path, 'main', run)).toBe(first)
  })

  it("still finds Moodle's own build under a commit of the user", async () => {
    const code = join(path, 'moodlecode')
    await fs.writeFile(join(code, 'version.php'), 'mine')
    git(code, 'commit', '--quiet', '-am', 'mine')
    const build = await installedBuild(path, 'main', run)
    expect((await compareCode(path, build, run)).edited).toEqual(['version.php'])
  })

  it('follows a git pull of the user', async () => {
    await release('two', '2026-12-08T00:00:00Z')
    git(join(path, 'moodlecode'), 'pull', '--quiet', '--ff-only')
    expect((await compareCode(path, await installedBuild(path, 'main', run), run)).edited).toEqual(
      []
    )
  })

  it('is not confused by an editor that fetches in the background', async () => {
    const code = join(path, 'moodlecode')
    const first = await currentCommit(path, run)
    await release('two', '2026-12-08T00:00:00Z')
    git(code, 'fetch', '--quiet')
    expect(await installedBuild(path, 'main', run)).toBe(first)
    git(code, 'merge', '--quiet', '--ff-only', 'origin/main')
    const pulled = await currentCommit(path, run)
    await release('three', '2026-12-15T00:00:00Z')
    git(code, 'fetch', '--quiet')
    expect(await installedBuild(path, 'main', run)).toBe(pulled)
  })

  it('still knows the older build after the newer one was downloaded and undone', async () => {
    const code = join(path, 'moodlecode')
    const first = await installedBuild(path, 'main', run)
    await keepBuild(path, first, run)
    const next = buildRef(await release('two', '2026-12-08T00:00:00Z'))
    await ensureTag(path, next, run)
    await checkOut(path, next, { run })
    await checkOut(path, first, { run, force: true })
    git(code, 'fetch', '--quiet')
    // The shallow history no longer connects the two.
    expect(() => git(code, 'merge-base', 'HEAD', 'origin/main')).toThrow()
    expect(await installedBuild(path, 'main', run)).toBe(first)
  })

  it('knows a build that the user fetched without its history', async () => {
    const code = join(path, 'moodlecode')
    const pull = async (text: string, date: string): Promise<void> => {
      await release(text, date)
      git(code, 'fetch', '--quiet', '--depth', '1')
    }
    await pull('two', '2026-12-08T00:00:00Z')
    git(code, 'reset', '--quiet', '--hard', 'origin/main')
    const mine = await currentCommit(path, run)
    await pull('three', '2026-12-15T00:00:00Z')
    expect(await installedBuild(path, 'main', run)).toBe(mine)
  })

  it('prefers the build of a git pull over an older one, also without the history', async () => {
    const code = join(path, 'moodlecode')
    await keepBuild(path, await currentCommit(path, run), run)
    await release('two', '2026-12-08T00:00:00Z')
    git(code, 'pull', '--quiet', '--ff-only')
    const pulled = await currentCommit(path, run)
    await release('three', '2026-12-15T00:00:00Z')
    git(code, 'fetch', '--quiet', '--depth', '1')
    expect(await installedBuild(path, 'main', run)).toBe(pulled)
  })

  it('stops for code that is not based on a build', async () => {
    git(join(path, 'moodlecode'), 'checkout', '--quiet', '--orphan', 'other')
    git(join(path, 'moodlecode'), 'commit', '--quiet', '-m', 'other')
    await expect(installedBuild(path, 'main', run)).rejects.toThrow('not based on a build')
  })
})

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
    const diff =
      'M\0public/index.php\0U\0lib/a file.php\0M\0lib/a file.php\0D\0b.php\0A\0mod/x.php\0'
    const git = fakeGit({ diff })
    expect(await compareCode(path, 'v5.3.1', git.run)).toEqual({
      edited: ['public/index.php', 'lib/a file.php'],
      deleted: ['b.php'],
      extra: ['mod/x.php']
    })
    expect(git.commands).toEqual([
      'diff --no-ext-diff --no-textconv --no-renames --name-status -z v5.3.1 --'
    ])
  })

  it('gives an empty list for untouched code', async () => {
    expect(await compareCode(path, 'v5.3.1', fakeGit().run)).toEqual({
      edited: [],
      deleted: [],
      extra: []
    })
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
    expect((await compareCode(path, 'v5.3.1', run)).edited).toEqual(['core.php'])
    git('restore', '--source=v5.3.1', '--staged', '--worktree', 'core.php')
    expect((await compareCode(path, 'v5.3.1', run)).edited).toEqual([])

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
    expect((await compareCode(path, 'v5.3.1', run)).extra).toEqual(['addon.php'])
    git('rm', '-q', '--cached', 'addon.php')
    expect((await compareCode(path, 'v5.3.1', run)).extra).toEqual([])

    await alignWithTag(path, 'v5.3.1', run)
    await checkOut(path, 'v5.3.2', { run })
    await checkOut(path, 'v5.3.1', { run, force: true })
    expect(await fs.readFile(code('addon.php'), 'utf8')).toBe('addon')
  })
})

describe('what a snapshot keeps of the code', () => {
  let path: string
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', join(path, 'moodlecode'), ...args], { encoding: 'utf8' })
  const run: GitRunner = async (_path, args, onOutput) => {
    const output = git(...args)
    onOutput?.(output, 'stdout')
  }
  const write = async (file: string, text = 'x'): Promise<void> => {
    await fs.mkdir(join(path, 'moodlecode', file, '..'), { recursive: true })
    await fs.writeFile(join(path, 'moodlecode', file), text)
  }

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-files-to-save-'))
    await write('.gitignore', '/config.php\n/vendor/\nnode_modules/\n')
    for (const file of ['lib/a.php', 'lib/b.php', 'lib/c.php', 'local/readme.txt']) {
      await write(file)
    }
    git('init', '--quiet')
    git('add', '.')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'core')
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it("lists the user's files, edits and deleted files, and not what git can bring back", async () => {
    await write('local/mine/version.php')
    await write('local/mine/node_modules/x.js')
    await write('.htaccess')
    await write('lib/a.php', 'edited')
    await fs.rm(join(path, 'moodlecode', 'lib/b.php'))
    await write('config.php')
    await write('vendor/autoload.php')
    await write('node_modules/tool.js')
    await write('local/staged/version.php')
    git('add', 'local/staged')
    const { save, deleted } = await codeChanges(path, run)
    expect(save.sort()).toEqual([
      '.htaccess',
      'config.php',
      'lib/a.php',
      'local/mine',
      'local/staged/version.php'
    ])
    expect(deleted).toEqual(['lib/b.php'])
  })

  it('finds an add-on that the user listed in .gitignore', async () => {
    await write('local/mine/version.php')
    await write('.gitignore', '/config.php\n/local/mine/\n')
    expect((await codeChanges(path, run)).save.sort()).toEqual(['.gitignore', 'local/mine'])
    // A restore first puts the original .gitignore back, and must then find the same add-on.
    git('checkout', '--force', '--quiet', 'HEAD')
    expect(await ownCode(path, run)).toEqual(['local/mine'])
  })

  it('finds add-ons with a repository of their own, also as a submodule', async () => {
    for (const addOn of ['local/clone', 'local/sub', 'local/gone']) {
      await write(`${addOn}/version.php`)
      git('init', '--quiet', addOn)
      git('-C', addOn, 'add', '.')
      git('-C', addOn, '-c', 'user.name=t', '-c', 'user.email=t@e.com', 'commit', '-qm', 'x')
    }
    git('add', 'local/sub', 'local/gone')
    git('-c', 'user.name=t', '-c', 'user.email=t@e.com', 'commit', '-qm', 'submodules')
    await fs.rm(join(path, 'moodlecode', 'local/gone'), { recursive: true })
    const { save, deleted } = await codeChanges(path, run)
    expect(save.sort()).toEqual(['local/clone', 'local/sub'])
    expect(deleted).toEqual(['local/gone'])
  })

  it('leaves out an add-on with its own repository that is gone from the disk', async () => {
    await write('local/sub/version.php')
    git('init', '--quiet', 'local/sub')
    git('-C', 'local/sub', 'add', '.')
    git('-C', 'local/sub', '-c', 'user.name=t', '-c', 'user.email=t@e.com', 'commit', '-qm', 'x')
    git('add', 'local/sub')
    await fs.rm(join(path, 'moodlecode', 'local/sub'), { recursive: true })
    expect((await codeChanges(path, run)).save).toEqual([])
  })

  it.runIf(process.getuid?.() !== 0)('saves a hidden change that it may not look at', async () => {
    git('update-index', '--skip-worktree', 'lib/b.php')
    await fs.chmod(join(path, 'moodlecode', 'lib'), 0o600)
    const fake: GitRunner = async (_path, args, onOutput) =>
      onOutput?.(args[1] === '-v' ? 'S lib/b.php\0' : '', 'stdout')
    const changes = await codeChanges(path, fake)
    await fs.chmod(join(path, 'moodlecode', 'lib'), 0o700)
    expect(changes).toEqual({ save: ['lib/b.php'], deleted: [] })
  })

  it('can leave a commit that git cannot check out', async () => {
    const first = git('rev-parse', 'HEAD').trim()
    await write('lib/new.php', 'lost')
    git('add', '.')
    git('-c', 'user.name=t', '-c', 'user.email=t@e.com', 'commit', '-qm', 'second')
    const second = git('rev-parse', 'HEAD').trim()
    const blob = git('rev-parse', 'HEAD:lib/new.php').trim()
    await fs.rm(join(path, 'moodlecode', '.git', 'objects', blob.slice(0, 2), blob.slice(2)), {
      force: true
    })
    await write('lib/new.php', 'edited')
    await resetCode(path, second, true, run)
    await resetCode(path, first, false, run)
    expect(await fs.readdir(join(path, 'moodlecode', 'lib'))).toEqual(['a.php', 'b.php', 'c.php'])
  })

  it('keeps config.php when it was only taken out of git', async () => {
    await write('config.php', 'settings')
    git('add', '--force', 'config.php')
    git('-c', 'user.name=t', '-c', 'user.email=t@e.com', 'commit', '-qm', 'config')
    git('rm', '--cached', '--quiet', 'config.php')
    expect((await codeChanges(path, run)).save).toContain('config.php')
  })

  it('finds changes that the user told git to ignore', async () => {
    git('update-index', '--assume-unchanged', 'lib/a.php')
    git('update-index', '--skip-worktree', 'lib/b.php', 'lib/c.php')
    await write('lib/a.php', 'edited')
    await write('lib/b.php', 'edited')
    await fs.rm(join(path, 'moodlecode', 'lib/c.php'))
    const { save, deleted } = await codeChanges(path, run)
    expect(save.sort()).toEqual(['lib/a.php', 'lib/b.php'])
    expect(deleted).toEqual(['lib/c.php'])
  })

  it('resets the code even with ignored changes and files of a cut-off checkout', async () => {
    const first = git('rev-parse', 'HEAD').trim()
    await write('lib/new.php')
    await write('lib/a.php', 'second')
    git('add', '.')
    git('-c', 'user.name=t', '-c', 'user.email=t@e.com', 'commit', '-qm', 'second')
    const second = git('rev-parse', 'HEAD').trim()
    git('update-index', '--skip-worktree', 'lib/a.php')
    await write('lib/a.php', 'hidden edit')
    await write('lib/cut-off.php')
    await resetCode(path, second, true, run)
    expect(await fs.readFile(join(path, 'moodlecode', 'lib/a.php'), 'utf8')).toBe('second')
    expect(await ownCode(path, run)).toEqual(['lib/cut-off.php'])
    await resetCode(path, first, false, run)
    expect(await fs.readdir(join(path, 'moodlecode', 'lib'))).toEqual([
      'a.php',
      'b.php',
      'c.php',
      'cut-off.php'
    ])
  })

  it.each([0, 100])('repairs a damaged index of %i bytes', async (size) => {
    const commit = git('rev-parse', 'HEAD').trim()
    await write('lib/a.php', 'edited')
    await fs.writeFile(join(path, 'moodlecode', '.git', 'index'), Buffer.alloc(size))
    expect(await resetCode(path, commit, true, run, true)).toBe(true)
    expect(git('status', '--porcelain', '--untracked-files=no')).toBe('')
  })

  it('writes every file again on Linux, which repairs permissions', async () => {
    const file = join(path, 'moodlecode', 'lib/a.php')
    await fs.chmod(file, 0o600)
    git('-c', 'core.fileMode=false', 'update-index', '--refresh')
    await resetCode(path, git('rev-parse', 'HEAD').trim(), true, run, false)
    expect((await fs.stat(file)).mode & 0o777).not.toBe(0o600)
  })

  it('leaves files alone that are already right', async () => {
    const commit = git('rev-parse', 'HEAD').trim()
    const file = join(path, 'moodlecode', 'lib/a.php')
    const before = (await fs.stat(file)).mtimeMs
    await write('lib/b.php', 'edited')
    await write('lib/staged.php', 'mine')
    git('add', 'lib/staged.php')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await resetCode(path, commit, true, run, true)
    expect((await fs.stat(file)).mtimeMs).toBe(before)
    expect(git('status', '--porcelain', '--untracked-files=no')).toBe('')
    // What the user had only staged is gone, or counts as their own file, which goes next.
    const own = await ownCode(path, run)
    const files = await fs.readdir(join(path, 'moodlecode', 'lib'))
    expect(files.filter((name) => !own.includes(`lib/${name}`))).toEqual([
      'a.php',
      'b.php',
      'c.php'
    ])
  })

  it('keeps the commit of a snapshot when the branch moves away from it', async () => {
    const commit = git('rev-parse', 'HEAD').trim()
    await keepCommit(path, commit, run)
    expect(git('for-each-ref', '--format=%(objectname)', 'refs/moodledocks/').trim()).toBe(commit)
  })

  it('lists nothing for clean code', async () => {
    expect(await codeChanges(path, run)).toEqual({ save: [], deleted: [] })
  })

  it('knows whether the code of a snapshot is still there', async () => {
    expect(await hasCommit(path, git('rev-parse', 'HEAD').trim(), run)).toBe(true)
    expect(await hasCommit(path, 'a'.repeat(40), run)).toBe(false)
  })
})
