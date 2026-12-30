import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { MoodleBuild } from './moodle-build'
import { cancelUpdateCheck, compareReleases, checkForUpdate, optional } from './update-check'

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
    const resolveTag = vi.fn(async () => ({ '5.3': 'v5.3.2' }))
    expect(await checkForUpdate(projectPath, dockerUp, resolveTag, readSite)).toEqual({
      status: 'available',
      installed: '5.3.1',
      latest: '5.3.2',
      branch: '5.3',
      snapshotBytes: 850_000_000,
      switchesToGit: true
    })
    expect(resolveTag).toHaveBeenCalledWith(projectPath, ['5.3'], expect.any(AbortSignal))
  })

  describe('with development versions', () => {
    const build = (version: number, day = String(version)): MoodleBuild => ({
      version: Number(`${version}00`),
      release: `6.0dev (Build: ${day})`
    })
    const installMain = async (version: number, release = '6.0dev'): Promise<void> => {
      await install(release)
      const file = join(projectPath, 'moodlecode', 'public', 'version.php')
      await fs.writeFile(
        file,
        `<?php\n$version  = ${version}00.00;\n$release  = '${release} (Build: ${version})';\n`
      )
    }
    const check = (
      options: { installed: boolean; stable?: string[]; tag?: number; main?: number | Error },
      tags: Record<string, string> = {}
    ): ReturnType<typeof checkForUpdate> => {
      const main = options.main ?? 20261215
      return checkForUpdate(
        projectPath,
        dockerUp,
        async () => tags,
        readSite,
        () => [],
        {
          version: 'main',
          branch: 'main',
          upgradeFrom: '4.4',
          installed: options.installed,
          stableFrom: () => (options.stable ?? []).map((version) => ({ version, lts: false }))
        },
        {
          latest: async () => {
            if (main instanceof Error) throw main
            return { commit: 'abc', ...build(main) }
          },
          ofTag: async () => build(options.tag ?? 0)
        }
      )
    }

    it('offers a newer build to a site on main', async () => {
      await installMain(20261208)
      expect(await check({ installed: true })).toEqual({
        status: 'available',
        installed: '6.0dev (Build: 20261208)',
        latest: '6.0dev (Build: 20261215)',
        branch: 'main',
        commit: 'abc',
        snapshotBytes: 850_000_000,
        switchesToGit: true
      })
    })

    it('reports a site on the latest build as current', async () => {
      await installMain(20261215)
      expect(await check({ installed: true })).toEqual({
        status: 'current',
        installed: '6.0dev (Build: 20261215)',
        latest: '6.0dev (Build: 20261215)',
        branch: 'main'
      })
    })

    it('offers a stable version first, because a newer build of main can close the way', async () => {
      await installMain(20270412)
      const options = { installed: true, stable: ['6.0'], tag: 20270419, main: 20270503 }
      expect(await check(options, { '6.0': 'v6.0.0' })).toMatchObject({
        status: 'current',
        upgrades: {
          versions: [
            { version: '6.0', release: '6.0' },
            { version: 'main', release: '6.0dev (Build: 20270503)', commit: 'abc' }
          ]
        }
      })
    })

    it('does not offer a stable version that is older than the site', async () => {
      // Right after a release, main carries a stable name for some time.
      await installMain(20270426, '6.0+')
      const options = { installed: true, stable: ['6.0'], tag: 20270419, main: 20270503 }
      expect(await check(options, { '6.0': 'v6.0.0' })).toMatchObject({ status: 'available' })
    })

    it('reports that GitHub is unreachable', async () => {
      await installMain(20261208)
      const main = new Error('Failed to connect to GitHub: ENOTFOUND')
      expect(await check({ installed: true, main })).toEqual({ status: 'unreachable' })
    })

    it('offers main to a site on the latest stable release', async () => {
      await installMain(20261005, '5.3.2')
      expect(await check({ installed: false }, { '5.3': 'v5.3.2' })).toMatchObject({
        status: 'current',
        branch: '5.3',
        upgrades: {
          versions: [{ version: 'main', release: '6.0dev (Build: 20261215)', commit: 'abc' }]
        }
      })
    })

    it.each([
      ['a site that is too old', '4.3.9', {}],
      ['a weekly build', '5.3.2+', {}],
      ['a failed lookup', '5.3.2', { main: new Error('GitHub answered 500') }]
    ])('does not offer main for %s', async (_case, release, options) => {
      await installMain(20261005, release)
      const branch = release.slice(0, 3)
      const tags = { [branch]: `v${release.replace('+', '')}` }
      const result = await check({ installed: false, ...options }, tags)
      expect(result).toMatchObject({ status: 'current', branch })
      expect(result).not.toHaveProperty('upgrades')
    })
  })

  it('reports a weekly build with a newer point release, which cannot be updated', async () => {
    await install('5.3.1+')
    const read = vi.fn(readSite)
    expect(
      await checkForUpdate(projectPath, dockerUp, async () => ({ '5.3': 'v5.3.2' }), read)
    ).toEqual({
      status: 'weekly',
      installed: '5.3.1+'
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('reports a site on the latest release as current', async () => {
    await install('5.3.2')
    expect(await checkForUpdate(projectPath, dockerUp, async () => ({ '5.3': 'v5.3.2' }))).toEqual({
      status: 'current',
      installed: '5.3.2',
      latest: '5.3.2',
      branch: '5.3'
    })
  })

  it('reports that Docker is not running, without running git', async () => {
    await install('5.3.1')
    const resolveTag = vi.fn(async () => ({ '5.3': 'v5.3.2' }))
    expect(await checkForUpdate(projectPath, async () => false, resolveTag)).toEqual({
      status: 'no-docker'
    })
    expect(resolveTag).not.toHaveBeenCalled()
  })

  it('reports that GitHub is unreachable', async () => {
    await install('5.3.1')
    const resolveTag = async (): Promise<never> => {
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
    const resolveTag = async (): Promise<never> => {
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
    const resolveTag = async (): Promise<never> => {
      throw new Error('git ls-remote stopped before it finished (exit 130).')
    }
    expect(await checkForUpdate(projectPath, dockerUp, resolveTag)).toEqual({
      status: 'failed',
      message: 'No answer within 60 seconds.'
    })
    expect(timeout).toHaveBeenCalledWith(60_000)
    timeout.mockRestore()
  })

  describe('on the highest point release', () => {
    const newer = (branch: string): { version: string; lts: boolean }[] =>
      branch === '4.5'
        ? [
            { version: '5.1', lts: false },
            { version: '5.3', lts: true }
          ]
        : []
    const tags: Record<string, string> = { '4.5': 'v4.5.17', '5.1': 'v5.1.10', '5.3': 'v5.3.0' }
    const resolve = vi.fn(async () => tags)
    const site = async (): Promise<{ snapshotBytes: number; switchesToGit: boolean }> => ({
      snapshotBytes: 5,
      switchesToGit: false
    })

    it('offers newer versions, each at its latest point release', async () => {
      await install('4.5.17')
      expect(await checkForUpdate(projectPath, dockerUp, resolve, site, newer)).toEqual({
        status: 'current',
        installed: '4.5.17',
        latest: '4.5.17',
        branch: '4.5',
        upgrades: {
          versions: [
            { version: '5.1', release: '5.1.10', lts: false },
            { version: '5.3', release: '5.3', lts: true }
          ],
          snapshotBytes: 5,
          switchesToGit: false
        }
      })
      // One request, so a version can't be missing because its own request failed
      expect(resolve.mock.calls).toEqual([
        [projectPath, ['4.5', '5.1', '5.3'], expect.any(AbortSignal)]
      ])
    })

    it('marks a site that still has the Docker settings of an old MoodleDocks', async () => {
      await install('4.5.17')
      const file = join(projectPath, 'docker-compose.yml')
      await fs.writeFile(file, 'services:')
      const check = (): Promise<unknown> =>
        checkForUpdate(projectPath, dockerUp, resolve, site, newer)
      expect(await check()).toHaveProperty('upgrades.updatesDocker', true)
      await fs.writeFile(file, '- ./config/apache.conf:/etc/apache2/x.conf')
      expect(await check()).not.toHaveProperty('upgrades.updatesDocker')
    })

    it('leaves out a version that has no release yet', async () => {
      await install('4.5.17')
      const early = async (): Promise<Record<string, string>> => ({
        '4.5': 'v4.5.17',
        '5.1': 'v5.1.0'
      })
      expect(await checkForUpdate(projectPath, dockerUp, early, site, newer)).toMatchObject({
        upgrades: { versions: [{ version: '5.1', release: '5.1', lts: false }] }
      })
    })

    it('reads the add-ons only for an upgrade, which is where the dialog shows them', async () => {
      const read = vi.fn(site)
      await install('4.5.17')
      await checkForUpdate(projectPath, dockerUp, resolve, read, newer)
      await install('4.5.16')
      await checkForUpdate(projectPath, dockerUp, resolve, read, newer)
      expect(read.mock.calls.map((call: unknown[]) => call[2])).toEqual([true, false])
    })

    it('still offers the upgrade when the add-ons cannot be listed', async () => {
      const list = async (): Promise<string[]> => {
        throw new Error('too slow')
      }
      expect(await optional(projectPath, 20, list)).toBeUndefined()
    })

    it('still offers the upgrade when time runs out while it reads the details', async () => {
      await install('4.5.17')
      const limit = new AbortController()
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal)
      const slow = async (): ReturnType<typeof site> => {
        limit.abort()
        return site()
      }
      const result = await checkForUpdate(projectPath, dockerUp, resolve, slow, newer)
      timeout.mockRestore()
      expect(result).toHaveProperty('upgrades')
    })

    it('is cancelled while it reads the details', async () => {
      await install('4.5.17')
      const read = async (): ReturnType<typeof site> => {
        void cancelUpdateCheck(projectPath)
        return site()
      }
      expect(await checkForUpdate(projectPath, dockerUp, resolve, read, newer)).toEqual({
        status: 'failed',
        message: 'The check was cancelled.'
      })
    })

    it('offers only the point release while the site is behind', async () => {
      await install('4.5.16')
      const result = await checkForUpdate(projectPath, dockerUp, resolve, site, newer)
      expect(result.status).toBe('available')
      expect(result).not.toHaveProperty('upgrades')
    })

    it('offers nothing for a weekly build, which has no tag', async () => {
      await install('4.5.17+')
      const result = await checkForUpdate(projectPath, dockerUp, resolve, site, newer)
      expect(result).not.toHaveProperty('upgrades')
    })
  })

  describe('with a check that is still running', () => {
    // Ends only when it is cancelled, like a git command that gets no answer.
    const hang = vi.fn(
      (_path: string, _branches: unknown, signal: AbortSignal) =>
        new Promise<never>((_, reject) =>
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
      const size = await optional(projectPath, 20, (signal) => hang('', '', signal))
      expect(size).toBeUndefined()
    })

    it('cancels it while it reads the size of the site', async () => {
      const read = vi.fn((_path: string, signal: AbortSignal) => hang('', '', signal) as never)
      const check = checkForUpdate(projectPath, dockerUp, async () => ({ '5.3': 'v5.3.2' }), read)
      await vi.waitFor(() => expect(read).toHaveBeenCalled())
      await cancelUpdateCheck(projectPath)
      expect(await check).toEqual(cancelled)
    })

    it('stops it when a new check starts', async () => {
      const first = checkForUpdate(projectPath, dockerUp, hang)
      await vi.waitFor(() => expect(hang).toHaveBeenCalled())
      const second = checkForUpdate(
        projectPath,
        dockerUp,
        async () => ({ '5.3': 'v5.3.2' }),
        readSite
      )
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
    const resolveTag = async (): Promise<never> => {
      throw new Error('git ls-remote stopped before it finished (exit 137).')
    }
    expect(await checkForUpdate(projectPath, dockerUp, resolveTag)).toEqual({
      status: 'failed',
      message: 'git ls-remote stopped before it finished (exit 137).'
    })
  })

  it.each(['6.0dev', '5.3beta'])('fails for %s, which has no point releases', async (release) => {
    await install(release)
    expect(await checkForUpdate(projectPath, dockerUp, async () => ({ '5.3': 'v5.3.2' }))).toEqual({
      status: 'failed',
      message: `Moodle ${release} is a development version, which has no point releases.`
    })
  })

  it('fails when the site has no Moodle code', async () => {
    expect(await checkForUpdate(projectPath, dockerUp, async () => ({ '5.3': 'v5.3.2' }))).toEqual({
      status: 'failed',
      message: 'The installed Moodle release could not be read.'
    })
  })
})
