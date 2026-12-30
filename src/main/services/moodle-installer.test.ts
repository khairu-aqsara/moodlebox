import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import { composerInstallArgs, FINALISE_SITE_PHP, MoodleInstaller } from './moodle-installer'

vi.mock('child_process', () => ({ spawn: vi.fn() }))
vi.mock('fs', () => ({ promises: { readFile: vi.fn() } }))

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))
vi.mock('../utils/asset-path', () => ({ getAssetPath: vi.fn() }))

describe('FINALISE_SITE_PHP', () => {
  it('runs as the admin user so every settings page is in the admin tree', () => {
    expect(FINALISE_SITE_PHP).toContain('\\core\\session\\manager::set_user(get_admin());')
    expect(FINALISE_SITE_PHP.indexOf('set_user(get_admin())')).toBeLessThan(
      FINALISE_SITE_PHP.indexOf('admin_apply_default_settings')
    )
  })

  it('applies defaults only to settings that have no value yet', () => {
    expect(FINALISE_SITE_PHP).toContain(
      'admin_apply_default_settings(admin_get_root(true, true), false);'
    )
  })

  it("enables the Moodle app through Moodle's own setting", () => {
    expect(FINALISE_SITE_PHP).toContain(
      "(new admin_setting_enablemobileservice('enablemobilewebservice', '', '', 0))->write_setting('1');"
    )
  })

  it('purges caches after changing settings', () => {
    expect(FINALISE_SITE_PHP.indexOf('purge_all_caches();')).toBeGreaterThan(
      FINALISE_SITE_PHP.indexOf('write_setting')
    )
  })
})

type FakeResult = { code: number; stdout?: string } | { error: Error }

function fakeProcess(result: FakeResult): EventEmitter {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter()
  })
  setImmediate(() => {
    if ('error' in result) {
      proc.emit('error', result.error)
      return
    }
    if (result.stdout) proc.stdout.emit('data', Buffer.from(result.stdout))
    proc.emit('close', result.code)
  })
  return proc
}

describe('MoodleInstaller.isInstalled', () => {
  const spawnMock = vi.mocked(spawn)

  function queueResults(...results: FakeResult[]): void {
    for (const result of results) {
      spawnMock.mockImplementationOnce(() => fakeProcess(result) as never)
    }
  }

  beforeEach(() => {
    // Skip the retry delay.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn()
      return 0
    }) as never)
    spawnMock.mockReset()
    vi.mocked(fs.readFile).mockResolvedValue('MYSQL_PASSWORD: secret\n' as never)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns true when the query finds mdl_config', async () => {
    queueResults({ code: 0, stdout: 'Tables_in_moodle (mdl_config)\nmdl_config\n' })

    await expect(new MoodleInstaller().isInstalled('/site')).resolves.toBe(true)
    expect(spawnMock).toHaveBeenCalledTimes(1)
  })

  it('returns false when the query works and finds no table', async () => {
    queueResults({ code: 0, stdout: '' })

    await expect(new MoodleInstaller().isInstalled('/site')).resolves.toBe(false)
    expect(spawnMock).toHaveBeenCalledTimes(1)
  })

  it('retries a failed query and uses the first answer that works', async () => {
    queueResults({ code: 1 }, { code: 0, stdout: 'mdl_config\n' })

    await expect(new MoodleInstaller().isInstalled('/site')).resolves.toBe(true)
    expect(spawnMock).toHaveBeenCalledTimes(2)
  })

  it('throws instead of returning false when every query fails', async () => {
    queueResults({ code: 1 }, { error: new Error('spawn docker ENOENT') }, { code: 2 })

    await expect(new MoodleInstaller().isInstalled('/site')).rejects.toThrow(
      /Could not check whether Moodle is installed/
    )
    expect(spawnMock).toHaveBeenCalledTimes(3)
  })

  it('throws when docker-compose.yml cannot be read', async () => {
    vi.mocked(fs.readFile).mockRejectedValueOnce(new Error('ENOENT'))

    await expect(new MoodleInstaller().isInstalled('/site')).rejects.toThrow('ENOENT')
    expect(spawnMock).not.toHaveBeenCalled()
  })
})

describe('updating a site', () => {
  it('stops a command that writes nothing for a long time', async () => {
    vi.useFakeTimers()
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(() => proc.emit('close', null))
    })
    vi.mocked(spawn).mockReturnValue(proc as never)
    const upgrade = new MoodleInstaller().upgrade('/tmp')
    const failed = expect(upgrade).rejects.toThrow('no output')
    vi.advanceTimersByTime(29 * 60_000)
    proc.stdout.emit('data', Buffer.from('mod_forum'))
    vi.advanceTimersByTime(29 * 60_000)
    expect(proc.kill).not.toHaveBeenCalled()
    vi.advanceTimersByTime(60_000)
    expect(proc.kill).toHaveBeenCalled()
    await failed
    vi.useRealTimers()
  })

  it('has no time limit for a first installation, which nothing would clean up', async () => {
    vi.useFakeTimers()
    vi.mocked(spawn).mockClear()
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn()
    })
    vi.mocked(spawn).mockReturnValue(proc as never)
    void new MoodleInstaller().fixPermissions('/tmp')
    vi.advanceTimersByTime(120 * 60_000)
    expect(proc.kill).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it.each([
    ['keeps', '{"packages": [], "dev": true}', false],
    ['leaves out', '{"packages": [], "dev": false}', true]
  ])('%s the test tools as they are in the site', async (_case, installed, noDev) => {
    vi.mocked(fs.readFile).mockResolvedValue(installed)
    expect((await composerInstallArgs('/tmp')).includes('--no-dev')).toBe(noDev)
  })

  it('leaves out the test tools in a new site', async () => {
    vi.mocked(fs.readFile).mockRejectedValue(new Error('missing'))
    expect(await composerInstallArgs('/tmp')).toContain('--no-dev')
  })
})
