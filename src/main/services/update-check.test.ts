import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { cancelUpdateCheck, compareReleases, checkForUpdate, measuredSize } from './update-check'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

describe('compareReleases', () => {
  it.each([
    ['5.3.1', 'v5.3.2', { latest: '5.3.2', updateAvailable: true }],
    ['5.3.2', 'v5.3.2', { latest: '5.3.2', updateAvailable: false }],
    // 9 sorts after 10 as text
    ['5.1.9', 'v5.1.10', { latest: '5.1.10', updateAvailable: true }],
    // The first release of a version has no patch number in version.php
    ['5.3', 'v5.3.1', { latest: '5.3.1', updateAvailable: true }],
    ['5.3', 'v5.3.0', { latest: '5.3', updateAvailable: false }],
    // A weekly build is newer than its own point release and older than the next one
    ['5.3.1+', 'v5.3.2', { latest: '5.3.2', updateAvailable: true }],
    ['5.3.2+', 'v5.3.2', { latest: '5.3.2', updateAvailable: false }]
  ])('compares %s with %s', (installed, tag, expected) => {
    expect(compareReleases(installed, tag)).toEqual(expected)
  })
})

describe('checkForUpdate', () => {
  let projectPath: string

  const install = async (release: string): Promise<void> => {
    await fs.mkdir(join(projectPath, 'moodlecode', 'public'), { recursive: true })
    await fs.writeFile(
      join(projectPath, 'moodlecode', 'public', 'version.php'),
      `<?php\n$release  = '${release} (Build: 20261112)';\n`
    )
  }
  const dockerUp = async (): Promise<boolean> => true
  const readSite = async (): Promise<{ snapshotBytes: number; switchesToGit: boolean }> => ({
    snapshotBytes: 850_000_000,
    switchesToGit: true
  })

  beforeEach(async () => {
    projectPath = await fs.mkdtemp(join(tmpdir(), 'moodledocks-update-'))
  })

  afterEach(async () => {
    await fs.rm(projectPath, { recursive: true, force: true })
  })

  it('reports an available update for the branch of the installed code', async () => {
    await install('5.3.1')
    const resolveTag = vi.fn(async () => 'v5.3.2')
    expect(await checkForUpdate(projectPath, dockerUp, resolveTag, readSite)).toEqual({
      status: 'available',
      installed: '5.3.1',
      latest: '5.3.2',
      branch: '5.3',
      snapshotBytes: 850_000_000,
      switchesToGit: true
    })
    expect(resolveTag).toHaveBeenCalledWith(projectPath, '5.3', expect.any(AbortSignal))
  })

  it('reports a weekly build with a newer point release, which cannot be updated', async () => {
    await install('5.3.1+')
    const read = vi.fn(readSite)
    expect(await checkForUpdate(projectPath, dockerUp, async () => 'v5.3.2', read)).toEqual({
      status: 'weekly',
      installed: '5.3.1+'
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('reports a site on the latest release as current', async () => {
    await install('5.3.2')
    expect(await checkForUpdate(projectPath, dockerUp, async () => 'v5.3.2')).toEqual({
      status: 'current',
      installed: '5.3.2',
      latest: '5.3.2',
      branch: '5.3'
    })
  })

  it('reports that Docker is not running, without running git', async () => {
    await install('5.3.1')
    const resolveTag = vi.fn(async () => 'v5.3.2')
    expect(await checkForUpdate(projectPath, async () => false, resolveTag)).toEqual({
      status: 'no-docker'
    })
    expect(resolveTag).not.toHaveBeenCalled()
  })

  it('reports that GitHub is unreachable', async () => {
    await install('5.3.1')
    const resolveTag = async (): Promise<string> => {
      throw new Error(
        "git ls-remote failed: fatal: unable to access 'https://github.com/moodle/moodle.git/': Could not resolve host: github.com."
      )
    }
    expect(await checkForUpdate(projectPath, dockerUp, resolveTag)).toEqual({
      status: 'unreachable'
    })
  })

  it.each([
    'SSL certificate problem: unable to get local issuer certificate',
    'The requested URL returned error: 503'
  ])('names the real cause when GitHub was reached but failed: %s', async (cause) => {
    await install('5.3.1')
    const message = `git ls-remote failed: fatal: unable to access 'https://github.com/moodle/moodle.git/': ${cause}.`
    const resolveTag = async (): Promise<string> => {
      throw new Error(message)
    }
    expect(await checkForUpdate(projectPath, dockerUp, resolveTag)).toEqual({
      status: 'failed',
      message
    })
  })

  it('gives up after 60 seconds', async () => {
    await install('5.3.1')
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
    const resolveTag = async (): Promise<string> => {
      throw new Error('git ls-remote stopped before it finished (exit 130).')
    }
    expect(await checkForUpdate(projectPath, dockerUp, resolveTag)).toEqual({
      status: 'failed',
      message: 'No answer within 60 seconds.'
    })
    expect(timeout).toHaveBeenCalledWith(60_000)
    timeout.mockRestore()
  })

  describe('with a check that is still running', () => {
    // Ends only when it is cancelled, like a git command that gets no answer.
    const hang = vi.fn(
      (_path: string, _branch: string, signal: AbortSignal) =>
        new Promise<string>((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('stopped')))
        )
    )
    const cancelled = { status: 'failed', message: 'The check was cancelled.' }

    beforeEach(async () => {
      hang.mockClear()
      await install('5.3.1')
    })

    it('cancels it and waits for it to end', async () => {
      const check = checkForUpdate(projectPath, dockerUp, hang)
      await vi.waitFor(() => expect(hang).toHaveBeenCalled())
      await cancelUpdateCheck(projectPath)
      expect(await check).toEqual(cancelled)
    })

    it('still offers the update when the size of the site cannot be measured', async () => {
      const size = await measuredSize(projectPath, 20, (_path, _script, signal) =>
        hang('', '', signal!)
      )
      expect(size).toBeUndefined()
    })

    it('cancels it while it reads the size of the site', async () => {
      const read = vi.fn((_path: string, signal: AbortSignal) => hang('', '', signal) as never)
      const check = checkForUpdate(projectPath, dockerUp, async () => 'v5.3.2', read)
      await vi.waitFor(() => expect(read).toHaveBeenCalled())
      await cancelUpdateCheck(projectPath)
      expect(await check).toEqual(cancelled)
    })

    it('stops it when a new check starts', async () => {
      const first = checkForUpdate(projectPath, dockerUp, hang)
      await vi.waitFor(() => expect(hang).toHaveBeenCalled())
      const second = checkForUpdate(projectPath, dockerUp, async () => 'v5.3.2', readSite)
      expect(await first).toEqual(cancelled)
      expect(await second).toMatchObject({ status: 'available' })
    })

    it('runs no git when it is cancelled before git starts', async () => {
      const check = checkForUpdate(projectPath, dockerUp, hang)
      await cancelUpdateCheck(projectPath)
      expect(await check).toEqual(cancelled)
      expect(hang).not.toHaveBeenCalled()
    })
  })

  it('passes on any other git error', async () => {
    await install('5.3.1')
    const resolveTag = async (): Promise<string> => {
      throw new Error('git ls-remote stopped before it finished (exit 137).')
    }
    expect(await checkForUpdate(projectPath, dockerUp, resolveTag)).toEqual({
      status: 'failed',
      message: 'git ls-remote stopped before it finished (exit 137).'
    })
  })

  it.each(['6.0dev', '5.3beta'])('fails for %s, which has no point releases', async (release) => {
    await install(release)
    expect(await checkForUpdate(projectPath, dockerUp, async () => 'v5.3.2')).toEqual({
      status: 'failed',
      message: `Moodle ${release} is a development version, which has no point releases.`
    })
  })

  it('fails when the site has no Moodle code', async () => {
    expect(await checkForUpdate(projectPath, dockerUp, async () => 'v5.3.2')).toEqual({
      status: 'failed',
      message: 'The installed Moodle release could not be read.'
    })
  })
})
