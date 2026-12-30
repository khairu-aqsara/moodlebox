import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execFile } from 'child_process'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import {
  createSnapshot,
  readSnapshot,
  checkFolders,
  codeArchive,
  deleteSnapshot,
  savedSnapshotSize,
  undoSnapshotCompose,
  withSnapshotCompose,
  restoreSettings,
  restoreSnapshot,
  runProjectShell,
  shellCommand,
  snapshotSize,
  type ShellRunner
} from './snapshot'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

/** Runs the real script in the test folder, as the app does on macOS. */
const run: ShellRunner = async (cwd, script) =>
  (await promisify(execFile)('/bin/sh', ['-c', script], { cwd })).stdout

const meta = { release: '5.3.1', commit: 'a'.repeat(40), createdAt: '2026-12-30T01:00:00.000Z' }

describe('site snapshots', () => {
  let path: string
  const write = async (file: string, text: string): Promise<void> => {
    await fs.mkdir(join(path, file, '..'), { recursive: true })
    await fs.writeFile(join(path, file), text)
  }
  const read = (file: string): Promise<string> => fs.readFile(join(path, file), 'utf8')
  const missing = (file: string): Promise<unknown> =>
    expect(fs.access(join(path, file))).rejects.toThrow()

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks snapshot-'))
    await write('moodledata/filedir/aa/file', 'file 1')
    await write('mysql_data/ibdata1', 'database 1')
    await fs.symlink('/var/run/mysqld/mysqld.sock', join(path, 'mysql_data', 'mysql.sock'))
    await write('docker-compose.yml', 'compose 1')
    await write('config/apache.conf', 'apache 1')
    await write('config/certs/own.pem', 'own 1')
    await write('moodlecode/vendor/autoload.php', 'vendor 1')
    await write('moodlecode/version.php', 'code')
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it("saves the site's data, settings and Composer files, but not its code", async () => {
    await createSnapshot(path, meta, run)
    expect(await read('.snapshot/moodledata/filedir/aa/file')).toBe('file 1')
    expect(await read('.snapshot/mysql_data/ibdata1')).toBe('database 1')
    expect(await read('.snapshot/docker-compose.yml')).toBe('compose 1')
    expect(await read('.snapshot/moodlecode/vendor/autoload.php')).toBe('vendor 1')
    expect(await fs.readlink(join(path, '.snapshot/mysql_data/mysql.sock'))).toBe(
      '/var/run/mysqld/mysqld.sock'
    )
    await missing('.snapshot/moodlecode/version.php')
    expect(await readSnapshot(path)).toEqual(meta)
  })

  it('keeps the archive of the code in the snapshot', async () => {
    await createSnapshot(path, meta, run, (archive) => fs.writeFile(archive, 'add-ons'))
    expect(await fs.readFile(codeArchive(path), 'utf8')).toBe('add-ons')
  })

  it('keeps the previous snapshot when the code cannot be saved', async () => {
    await createSnapshot(path, meta, run)
    const save = (): Promise<void> => Promise.reject(new Error('disk full'))
    await expect(createSnapshot(path, { ...meta, release: '5.3.2' }, run, save)).rejects.toThrow(
      'disk full'
    )
    expect((await readSnapshot(path))?.release).toBe('5.3.1')
    await missing('.snapshot.partial')
  })

  it('deletes the snapshot and what is left of others, and nothing else', async () => {
    await createSnapshot(path, meta, run)
    await write('.snapshot.partial/snapshot.json', 'cut off')
    await write('.snapshot.old/snapshot.json', 'old')
    const before = (await fs.readdir(path)).filter((name) => !name.startsWith('.snapshot'))
    await deleteSnapshot(path, run)
    expect((await fs.readdir(path)).sort()).toEqual(before.sort())
    await deleteSnapshot(path, run)
  })

  it('measures the snapshot itself', async () => {
    await createSnapshot(path, meta, run)
    await fs.rm(join(path, 'moodledata'), { recursive: true })
    await fs.writeFile(join(path, '.snapshot', 'code.tar'), Buffer.alloc(500_000))
    expect(await savedSnapshotSize(path, run)).toBeGreaterThan(500_000)
  })

  it('restores a site whose data folder is missing, but never one that is a link', async () => {
    await fs.rm(join(path, 'mysql_data'), { recursive: true })
    await expect(checkFolders(path)).rejects.toThrow('ENOENT')
    await checkFolders(path, true)
    await fs.symlink('/tmp', join(path, 'mysql_data'))
    await expect(checkFolders(path, true)).rejects.toThrow('is a link')
  })

  describe('withSnapshotCompose', () => {
    const files = async (): Promise<string[]> =>
      (await fs.readdir(path)).filter((name) => name.startsWith('docker-compose'))
    beforeEach(async () => {
      await createSnapshot(path, meta, run)
      await write('docker-compose.yml', 'broken: [')
    })

    it("checks with the snapshot's file, and keeps it when the restore goes on", async () => {
      await withSnapshotCompose(path, async () => {
        expect(await read('docker-compose.yml')).toBe('compose 1')
      })
      expect(await read('docker-compose.yml')).toBe('compose 1')
      expect(await files()).toEqual(['docker-compose.yml'])
    })

    it("gives the user's file back when a check fails", async () => {
      const checks = (): Promise<void> => Promise.reject(new Error('refused'))
      await expect(withSnapshotCompose(path, checks)).rejects.toThrow('refused')
      expect(await read('docker-compose.yml')).toBe('broken: [')
      expect(await files()).toEqual(['docker-compose.yml'])
    })

    it('can give the file back after the app was closed during the checks', async () => {
      const closed = withSnapshotCompose(path, () => new Promise(() => {}))
      await vi.waitFor(async () => expect(await read('docker-compose.yml')).toBe('compose 1'))
      void closed
      await undoSnapshotCompose(path)
      expect(await read('docker-compose.yml')).toBe('broken: [')
      expect(await files()).toEqual(['docker-compose.yml'])
      await undoSnapshotCompose(path)
      expect(await read('docker-compose.yml')).toBe('broken: [')
    })

    it('leaves no old file behind once the settings are restored', async () => {
      await write('docker-compose.yml.before-restore', 'broken: [')
      await restoreSettings(path, run)
      expect(await files()).toEqual(['docker-compose.yml'])
    })

    it('works when the file is gone', async () => {
      await fs.rm(join(path, 'docker-compose.yml'))
      await withSnapshotCompose(path, async () => {})
      expect(await read('docker-compose.yml')).toBe('compose 1')
    })
  })

  it('replaces the previous snapshot', async () => {
    await createSnapshot(path, meta, run)
    await write('mysql_data/ibdata1', 'database 2')
    await createSnapshot(path, { ...meta, release: '5.3.2' }, run)
    expect(await read('.snapshot/mysql_data/ibdata1')).toBe('database 2')
    expect((await readSnapshot(path))?.release).toBe('5.3.2')
    expect((await fs.readdir(path)).filter((name) => name.startsWith('.'))).toEqual(['.snapshot'])
  })

  it('keeps the previous snapshot when a new one fails', async () => {
    await createSnapshot(path, meta, run)
    const failing: ShellRunner = (cwd, script) => run(cwd, script.replaceAll('cp -', 'false -'))
    await expect(createSnapshot(path, { ...meta, release: '5.3.2' }, failing)).rejects.toThrow()
    expect(await readSnapshot(path)).toEqual(meta)
    await missing('.snapshot.partial')
  })

  it('puts everything back, removes newer files and keeps the snapshot', async () => {
    await createSnapshot(path, meta, run)
    await write('mysql_data/ibdata1', 'upgraded')
    await write('moodledata/new', 'new')
    await write('docker-compose.yml', 'compose 2')
    await write('moodlecode/vendor/new.php', 'vendor 2')
    for (let round = 0; round < 2; round++) {
      await restoreSnapshot(path, run)
      expect(await read('mysql_data/ibdata1')).toBe('database 1')
      expect(await read('docker-compose.yml')).toBe('compose 1')
      expect(await read('moodlecode/vendor/autoload.php')).toBe('vendor 1')
      expect(await read('moodlecode/version.php')).toBe('code')
      await missing('moodledata/new')
      await missing('moodlecode/vendor/new.php')
      expect(await readSnapshot(path)).toEqual(meta)
    }
  })

  it('finishes a restore that was cut off halfway', async () => {
    await createSnapshot(path, meta, run)
    await fs.rm(join(path, 'mysql_data'), { recursive: true })
    await write('moodledata/half', 'half')
    await restoreSnapshot(path, run)
    expect(await read('mysql_data/ibdata1')).toBe('database 1')
    await missing('moodledata/half')
  })

  it('frees the space of the damaged data before it copies the snapshot back', async () => {
    await createSnapshot(path, meta, run)
    let script = ''
    await restoreSnapshot(path, async (_cwd, text) => ((script = text), ''))
    expect(script.indexOf('rm -rf mysql_data')).toBeLessThan(
      script.indexOf('.snapshot/mysql_data mysql_data')
    )
  })

  it('never leaves the site without a compose file, which stopping the site needs', async () => {
    await createSnapshot(path, meta, run)
    await restoreSnapshot(path, async (cwd, script) => {
      expect(script).not.toMatch(/rm -rf docker-compose\.yml/)
      return run(cwd, script)
    })
    expect(await read('docker-compose.yml')).toBe('compose 1')
  })

  it('puts the config files back without a gap, before the large folders', async () => {
    await createSnapshot(path, meta, run)
    await write('config/apache.conf', 'apache 2')
    await write('config/certs/own.pem', 'own 2')
    await restoreSnapshot(path, async (cwd, script) => {
      // Git runs in a container that needs these files, and a cut-off restore needs git again.
      expect(script.split('elif')[0]).not.toMatch(/rm -rf config$/m)
      expect(script.indexOf('config.partial')).toBeLessThan(script.indexOf('rm -rf moodledata'))
      return run(cwd, script)
    })
    expect(await read('config/apache.conf')).toBe('apache 1')
    expect(await read('config/certs/own.pem')).toBe('own 1')
    await missing('config.partial')
  })

  it('puts a folder back where a file has its name now', async () => {
    await createSnapshot(path, meta, run)
    await fs.rm(join(path, 'config', 'certs'), { recursive: true })
    await write('config/certs', 'a file')
    await restoreSettings(path, run)
    expect(await read('config/certs/own.pem')).toBe('own 1')
  })

  it('can put back only the settings, before git needs them', async () => {
    await createSnapshot(path, meta, run)
    await write('docker-compose.yml', 'compose 2')
    await write('config/apache.conf', 'apache 2')
    await write('mysql_data/ibdata1', 'upgraded')
    await restoreSettings(path, run)
    expect(await read('docker-compose.yml')).toBe('compose 1')
    expect(await read('config/apache.conf')).toBe('apache 1')
    expect(await read('mysql_data/ibdata1')).toBe('upgraded')
  })

  it('saves and restores an old site, which has no config folder', async () => {
    await fs.rm(join(path, 'config'), { recursive: true })
    await createSnapshot(path, meta, run)
    await write('mysql_data/ibdata1', 'upgraded')
    await restoreSnapshot(path, run)
    expect(await read('mysql_data/ibdata1')).toBe('database 1')
    await missing('config')
  })

  it('removes config files that a failed upgrade added to an old site', async () => {
    await fs.rm(join(path, 'config'), { recursive: true })
    await createSnapshot(path, meta, run)
    await write('config/apache.conf', 'new')
    await restoreSnapshot(path, run)
    await missing('config')
  })

  it("keeps the user's own files in a config folder that a failed upgrade added", async () => {
    await fs.rm(join(path, 'config'), { recursive: true })
    await createSnapshot(path, meta, run)
    await write('config/apache.conf', 'new')
    await write('config/mine.txt', 'mine')
    await restoreSnapshot(path, run)
    expect(await fs.readdir(join(path, 'config'))).toEqual(['mine.txt'])
  })

  it('removes the added files when the old site had its own config folder', async () => {
    await fs.rm(join(path, 'config'), { recursive: true })
    await write('config/notes.txt', 'mine')
    await write('config/php.ini', 'mine')
    await createSnapshot(path, meta, run)
    await write('config/apache.conf', 'new')
    await restoreSnapshot(path, run)
    expect((await fs.readdir(join(path, 'config'))).sort()).toEqual(['notes.txt', 'php.ini'])
  })

  it("keeps the user's own link in the config folder of an old site", async () => {
    await fs.rm(join(path, 'config'), { recursive: true })
    await write('shared/php.ini', 'mine')
    await fs.mkdir(join(path, 'config'))
    await fs.symlink('../shared/php.ini', join(path, 'config', 'php.ini'))
    await createSnapshot(path, meta, run)
    await restoreSnapshot(path, run)
    expect(await read('config/php.ini')).toBe('mine')
  })

  it.each([true, false])(
    'replaces folders that Docker made for missing config files (config in snapshot: %s)',
    async (saved) => {
      if (!saved) await fs.rm(join(path, 'config'), { recursive: true })
      await createSnapshot(path, meta, run)
      await fs.rm(join(path, 'config'), { recursive: true, force: true })
      await fs.mkdir(join(path, 'config', 'apache.conf'), { recursive: true })
      await restoreSnapshot(path, run)
      if (saved) expect(await read('config/apache.conf')).toBe('apache 1')
      else await missing('config')
      expect(await read('mysql_data/ibdata1')).toBe('database 1')
    }
  )

  it('keeps config files that the restored compose file uses', async () => {
    await fs.rm(join(path, 'config'), { recursive: true })
    await write('docker-compose.yml', '- ./config/apache.conf:/etc/apache2/x.conf')
    await createSnapshot(path, meta, run)
    await write('config/apache.conf', 'needed')
    await restoreSnapshot(path, run)
    expect(await read('config/apache.conf')).toBe('needed')
  })

  it('removes Composer files that the site did not have before', async () => {
    await fs.rm(join(path, 'moodlecode/vendor'), { recursive: true })
    await createSnapshot(path, meta, run)
    await write('moodlecode/vendor/autoload.php', 'vendor 2')
    await restoreSnapshot(path, run)
    await missing('moodlecode/vendor')
  })

  it('changes nothing when there is no snapshot', async () => {
    await expect(restoreSnapshot(path, run)).rejects.toThrow('No snapshot')
    expect(await read('mysql_data/ibdata1')).toBe('database 1')
    expect(await readSnapshot(path)).toBeUndefined()
  })

  it('measures what a snapshot would hold, in bytes', async () => {
    await write('moodledata/big', 'x'.repeat(2_000_000))
    await write('moodlecode/lib/huge', 'x'.repeat(5_000_000))
    const size = await snapshotSize(path, run)
    expect(size).toBeGreaterThan(2_000_000)
    expect(size).toBeLessThan(4_000_000)
  })
})

describe('checkFolders', () => {
  let path: string
  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-folders-'))
    for (const folder of ['moodlecode', 'moodledata', 'mysql_data', 'config']) {
      await fs.mkdir(join(path, folder))
    }
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it('accepts a normal site, with or without Composer files', async () => {
    await checkFolders(path)
    await fs.mkdir(join(path, 'moodlecode', 'vendor'))
    await checkFolders(path)
  })

  it('accepts a site from an old MoodleDocks, which has no config folder', async () => {
    await fs.rm(join(path, 'config'), { recursive: true })
    await checkFolders(path)
  })

  it.each(['moodledata', 'mysql_data', 'config', 'moodlecode', 'moodlecode/vendor'])(
    'refuses a site whose %s is a link, because a snapshot would miss its files',
    async (folder) => {
      await fs.rm(join(path, folder), { recursive: true, force: true })
      await fs.symlink(tmpdir(), join(path, folder))
      await expect(checkFolders(path)).rejects.toThrow(`${folder} is a link`)
    }
  )

  it('refuses a site without its database folder', async () => {
    await fs.rm(join(path, 'mysql_data'), { recursive: true })
    await expect(checkFolders(path)).rejects.toThrow('mysql_data')
  })
})

describe('runProjectShell', () => {
  it.runIf(process.platform === 'darwin')('stops when it is cancelled', async () => {
    const started = Date.now()
    await expect(runProjectShell(tmpdir(), 'sleep 20', AbortSignal.timeout(100))).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('shellCommand', () => {
  it('runs on the computer on macOS, where a copy shares its disk space', () => {
    expect(shellCommand('/sites/demo', 'true', 'darwin', 'copy-1')).toEqual({
      command: '/bin/sh',
      args: ['-c', 'true', 'copy-1']
    })
  })

  it.each(['linux', 'win32'] as const)(
    'runs in the container on %s, where the database files belong to another user',
    (platform) => {
      const { command, args } = shellCommand('/sites/demo', 'true', platform, 'copy-1')
      expect(command).toBe('docker')
      expect(args).toContain('/sites/demo:/project')
      expect(args[args.indexOf('--workdir') + 1]).toBe('/project')
      expect(args.slice(args.indexOf('moodle') + 1)).toEqual(['-c', 'true'])
    }
  )
})
