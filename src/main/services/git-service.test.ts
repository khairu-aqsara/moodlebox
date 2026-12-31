import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  MOODLE_REPO,
  gitInContainerArgs,
  cloneArgs,
  parseGitProgress,
  overallClonePercent,
  gitErrorMessage,
  isCodePresent,
  cloneMoodle,
  lsRemoteTagsArgs,
  latestStableTag,
  resolveBranch,
  resolveLatestTag,
  resolveLatestTags,
  type GitRunner
} from './git-service'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

describe('gitInContainerArgs', () => {
  it('names the container, so a stopped command can remove it', () => {
    const args = gitInContainerArgs('/sites/demo', ['ls-remote'], 'git-1')
    expect(args[args.indexOf('--name') + 1]).toBe('git-1')
    expect(args.indexOf('--name')).toBeLessThan(args.indexOf('moodle'))
  })

  it("starts outside the site's code, so git never reads the .git/config there", () => {
    const args = gitInContainerArgs('/sites/demo', ['ls-remote'], 'git-1')
    const workdir = args.indexOf('--workdir')
    expect(args[workdir + 1]).toBe('/')
    expect(workdir).toBeLessThan(args.indexOf('moodle'))
  })

  it("runs git in the site's moodle service, never on the host", () => {
    const args = gitInContainerArgs('/sites/demo', ['status'], 'git-1')
    expect(args.slice(0, 6)).toEqual(['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint'])
    expect(args[6]).toBe('git')
    expect(args).toContain('moodle')
    expect(args.indexOf('moodle')).toBeLessThan(args.indexOf('status'))
  })

  it('mounts the project folder at /project', () => {
    const args = gitInContainerArgs('/sites/demo', ['status'], 'git-1')
    expect(args[args.indexOf('-v') + 1]).toBe('/sites/demo:/project')
  })

  it('trusts the code folder whoever owns it (files written as root on Linux)', () => {
    const args = gitInContainerArgs('/sites/demo', ['status'], 'git-1')
    const service = args.indexOf('moodle')
    expect(args.slice(service + 1, service + 3)).toEqual(['-c', 'safe.directory=*'])
  })
})

describe('cloneArgs', () => {
  it('shallow-clones one tag with progress into the partial folder', () => {
    expect(cloneArgs('v5.3.2')).toEqual([
      'clone',
      '--depth',
      '1',
      '--branch',
      'v5.3.2',
      '--progress',
      MOODLE_REPO,
      '/project/moodlecode.partial'
    ])
  })
})

describe('parseGitProgress', () => {
  it('reads the receiving step with size and speed', () => {
    expect(
      parseGitProgress('Receiving objects:  45% (12345/27434), 52.10 MiB | 8.25 MiB/s')
    ).toEqual({ step: 'Receiving objects', percentage: 45, detail: '52.10 MiB | 8.25 MiB/s' })
  })

  it('reads the updating files step', () => {
    expect(parseGitProgress('Updating files:  37% (9000/24321)')).toEqual({
      step: 'Updating files',
      percentage: 37,
      detail: undefined
    })
  })

  it('reads a finished step', () => {
    expect(parseGitProgress('Resolving deltas: 100% (512/512), done.')?.percentage).toBe(100)
  })

  it('ignores lines without a percentage', () => {
    expect(parseGitProgress("Cloning into '/project/moodlecode.partial'...")).toBeUndefined()
    expect(parseGitProgress('remote: Enumerating objects: 27434, done.')).toBeUndefined()
  })
})

describe('overallClonePercent', () => {
  it('maps the three clone steps onto one bar that only moves forward', () => {
    expect(overallClonePercent({ step: 'Receiving objects', percentage: 0 })).toBe(0)
    expect(overallClonePercent({ step: 'Receiving objects', percentage: 100 })).toBe(80)
    expect(overallClonePercent({ step: 'Resolving deltas', percentage: 100 })).toBe(85)
    expect(overallClonePercent({ step: 'Updating files', percentage: 0 })).toBe(85)
    expect(overallClonePercent({ step: 'Updating files', percentage: 100 })).toBe(100)
  })

  it('returns undefined for other steps', () => {
    expect(overallClonePercent({ step: 'Counting objects', percentage: 50 })).toBeUndefined()
  })
})

describe('gitErrorMessage', () => {
  it("uses git's own error lines and leaves out progress", () => {
    const output =
      'Receiving objects:  26% (1/2), 13.69 MiB | 9.10 MiB/s\r' +
      "fatal: unable to access 'https://github.com/moodle/moodle.git/': Could not resolve host: github.com\n"
    expect(gitErrorMessage('clone', 128, output)).toBe(
      "git clone failed: fatal: unable to access 'https://github.com/moodle/moodle.git/': Could not resolve host: github.com. Select Retry to try again."
    )
  })

  it('leaves out the remote progress lines that GitHub sends', () => {
    const output =
      'remote: Compressing objects: 100% (36511/36511), done.\n' +
      'Receiving objects:  27% (1/2), 17.29 MiB | 8.61 MiB/s\r' +
      'fatal: early EOF\n'
    expect(gitErrorMessage('clone', 128, output)).toBe(
      'git clone failed: fatal: early EOF. Select Retry to try again.'
    )
  })

  it('says the download stopped when git printed no error', () => {
    const output =
      'remote: Compressing objects: 100% (36511/36511), done.\n' +
      'Receiving objects:  27% (1/2), 17.29 MiB | 8.61 MiB/s\r'
    expect(gitErrorMessage('clone', 137, output)).toBe(
      'git clone stopped before it finished (exit 137). Select Retry to try again.'
    )
  })
})

describe('isCodePresent and cloneMoodle', () => {
  let projectPath: string

  beforeEach(async () => {
    projectPath = await fs.mkdtemp(join(tmpdir(), 'moodledocks-git-'))
  })

  afterEach(async () => {
    await fs.rm(projectPath, { recursive: true, force: true })
  })

  // Pretends to be git in the container: writes the clone into the partial folder.
  const fakeClone =
    (fail = false): GitRunner =>
    async (_cwd, gitArgs, onOutput) => {
      onOutput?.('Receiving objects:  50% (1/2), 1.00 MiB | 1.00 MiB/s\r')
      const partial = join(projectPath, 'moodlecode.partial')
      await fs.mkdir(partial, { recursive: true })
      await fs.writeFile(join(partial, 'config-dist.php'), '<?php')
      if (fail) throw new Error('fatal: early EOF')
      expect(gitArgs[0]).toBe('clone')
    }

  it('is false before the code is cloned', async () => {
    expect(await isCodePresent(projectPath)).toBe(false)
  })

  it('remembers the build of a branch before the code is in its place', async () => {
    const clone = fakeClone()
    const commands: string[] = []
    const run: GitRunner = async (path, args, onOutput) => {
      commands.push(args.join(' '))
      if (args[0] === 'clone') return clone(path, args, onOutput)
      await fs.access(join(path, 'moodlecode.partial'))
    }
    await cloneMoodle(projectPath, 'main', { run, isBranch: true })
    expect(commands[0]).toContain('--branch main')
    expect(commands.slice(1)).toEqual([
      '-C /project/moodlecode.partial update-ref refs/moodledocks/build/installed HEAD'
    ])
  })

  it('moves a finished clone into moodlecode/', async () => {
    await cloneMoodle(projectPath, 'v5.3.2', { run: fakeClone() })
    expect(await isCodePresent(projectPath)).toBe(true)
    await expect(fs.access(join(projectPath, 'moodlecode.partial'))).rejects.toThrow()
  })

  it('replaces the empty moodlecode/ that Docker creates for the bind mount', async () => {
    await fs.mkdir(join(projectPath, 'moodlecode'))
    await cloneMoodle(projectPath, 'v5.3.2', { run: fakeClone() })
    expect(await isCodePresent(projectPath)).toBe(true)
  })

  it('keeps a moodlecode/ that has files in it and stops with an error', async () => {
    await fs.mkdir(join(projectPath, 'moodlecode'))
    await fs.writeFile(join(projectPath, 'moodlecode', 'config.php'), '<?php')
    await expect(cloneMoodle(projectPath, 'v5.3.2', { run: fakeClone() })).rejects.toThrow()
    expect(await fs.readFile(join(projectPath, 'moodlecode', 'config.php'), 'utf8')).toBe('<?php')
    await expect(fs.access(join(projectPath, 'moodlecode.partial'))).rejects.toThrow()
  })

  it('reports progress from git output', async () => {
    const progress = vi.fn()
    await cloneMoodle(projectPath, 'v5.3.2', { run: fakeClone(), onProgress: progress })
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ percentage: 50 }))
  })

  it('removes the partial clone and rethrows when the clone fails', async () => {
    await expect(cloneMoodle(projectPath, 'v5.3.2', { run: fakeClone(true) })).rejects.toThrow(
      'early EOF'
    )
    await expect(fs.access(join(projectPath, 'moodlecode.partial'))).rejects.toThrow()
    expect(await isCodePresent(projectPath)).toBe(false)
  })

  it('clears a partial clone left by an earlier attempt before cloning', async () => {
    await fs.mkdir(join(projectPath, 'moodlecode.partial'))
    await fs.writeFile(join(projectPath, 'moodlecode.partial', 'leftover'), '')
    await cloneMoodle(projectPath, 'v5.3.2', { run: fakeClone() })
    await expect(fs.access(join(projectPath, 'moodlecode', 'leftover'))).rejects.toThrow()
  })
})

// Sample output of `git ls-remote --tags --refs https://github.com/moodle/moodle.git 'v5.2.*'`.
const LS_REMOTE = [
  '1111111111111111111111111111111111111111\trefs/tags/v5.2.0',
  '2222222222222222222222222222222222222222\trefs/tags/v5.2.0-beta',
  '3333333333333333333333333333333333333333\trefs/tags/v5.2.0-rc1',
  '4444444444444444444444444444444444444444\trefs/tags/v5.2.1',
  '5555555555555555555555555555555555555555\trefs/tags/v5.2.10',
  '6666666666666666666666666666666666666666\trefs/tags/v5.2.6',
  '7777777777777777777777777777777777777777\trefs/tags/v5.2.11-rc1',
  '8888888888888888888888888888888888888888\trefs/tags/v5.20.1',
  ''
].join('\n')

describe('lsRemoteTagsArgs', () => {
  it('lists only the tags of one major.minor version from the Moodle repository', () => {
    expect(lsRemoteTagsArgs('5.2')).toEqual([
      'ls-remote',
      '--tags',
      '--refs',
      MOODLE_REPO,
      'v5.2.*'
    ])
  })
})

describe('latestStableTag', () => {
  it('picks the highest patch by number, not by text order', () => {
    expect(latestStableTag(LS_REMOTE, '5.2')).toBe('v5.2.10')
  })

  it('skips rc and beta tags even when their patch is higher', () => {
    expect(latestStableTag(LS_REMOTE, '5.2')).not.toBe('v5.2.11-rc1')
  })

  it('does not take tags of another minor version that shares the prefix', () => {
    expect(latestStableTag(LS_REMOTE, '5.20')).toBe('v5.20.1')
  })

  it('reads Windows line endings', () => {
    expect(latestStableTag(LS_REMOTE.replace(/\n/g, '\r\n'), '5.2')).toBe('v5.2.10')
  })

  it('gives undefined when no stable tag exists', () => {
    expect(latestStableTag('abc\trefs/tags/v5.3.0-rc1\n', '5.3')).toBeUndefined()
    expect(latestStableTag('', '5.3')).toBeUndefined()
  })
})

describe('resolveLatestTags', () => {
  it('asks for several versions at once and leaves out one without a release', async () => {
    const run = vi.fn<GitRunner>(async (_cwd, _args, onOutput) => onOutput?.(LS_REMOTE))
    expect(await resolveLatestTags('/sites/demo', ['5.2', '9.9'], run)).toEqual({
      '5.2': 'v5.2.10'
    })
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][1].slice(-2)).toEqual(['v5.2.*', 'v9.9.*'])
  })
})

describe('resolveBranch', () => {
  const commit = 'a8cfae9d7aa3eab9c4771e5f667eef0f60c92b2c'

  it('returns the newest commit of the branch', async () => {
    const run = vi.fn<GitRunner>(async (_path, _args, onOutput) => {
      onOutput?.(' Container demo Creating\n', 'stderr')
      onOutput?.(`${commit}\trefs/heads/main\n`, 'stdout')
    })
    expect(await resolveBranch('/p', 'main', run)).toBe(commit)
    expect(run.mock.calls[0][1]).toEqual(['ls-remote', MOODLE_REPO, 'refs/heads/main'])
  })

  it('fails when the branch does not exist', async () => {
    await expect(resolveBranch('/p', 'main', async () => {})).rejects.toThrow('not found')
  })
})

describe('resolveLatestTag', () => {
  it('runs git ls-remote in the container and returns the latest stable tag', async () => {
    const run = vi.fn<GitRunner>(async (_cwd, _args, onOutput) => {
      // Output can arrive split across chunks.
      onOutput?.(LS_REMOTE.slice(0, 100))
      onOutput?.(LS_REMOTE.slice(100))
    })
    expect(await resolveLatestTag('/sites/demo', '5.2', run)).toBe('v5.2.10')
    expect(run).toHaveBeenCalledWith('/sites/demo', lsRemoteTagsArgs('5.2'), expect.any(Function))
  })

  it('fails with a clear message when no stable release exists', async () => {
    const run: GitRunner = async () => {}
    await expect(resolveLatestTag('/sites/demo', '9.9', run)).rejects.toThrow(
      'No stable release found for Moodle 9.9'
    )
  })

  it('passes on the git error', async () => {
    const run: GitRunner = async () => {
      throw new Error('git ls-remote failed: fatal: unable to access.')
    }
    await expect(resolveLatestTag('/sites/demo', '5.2', run)).rejects.toThrow('unable to access')
  })
})
