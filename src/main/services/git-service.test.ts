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
  type GitRunner
} from './git-service'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

describe('gitInContainerArgs', () => {
  it("runs git in the site's moodle service, never on the host", () => {
    const args = gitInContainerArgs('/sites/demo', ['status'])
    expect(args.slice(0, 6)).toEqual(['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint'])
    expect(args[6]).toBe('git')
    expect(args).toContain('moodle')
    expect(args.indexOf('moodle')).toBeLessThan(args.indexOf('status'))
  })

  it('mounts the project folder at /project', () => {
    const args = gitInContainerArgs('/sites/demo', ['status'])
    expect(args[args.indexOf('-v') + 1]).toBe('/sites/demo:/project')
  })

  it('trusts the code folder whoever owns it (files written as root on Linux)', () => {
    const args = gitInContainerArgs('/sites/demo', ['status'])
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
