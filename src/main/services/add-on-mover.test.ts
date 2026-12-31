import { execFileSync } from 'child_process'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MOVE_SCRIPT, moveInput } from './add-on-mover'

describe.skipIf(process.platform === 'win32')('MOVE_SCRIPT', () => {
  let path: string
  const move = (from: string, to: string, ...files: string[]): void =>
    void execFileSync('sh', ['-c', MOVE_SCRIPT, 'sh', from, to], {
      cwd: path,
      input: moveInput(files)
    })
  const exists = (file: string): Promise<boolean> =>
    fs.lstat(join(path, file)).then(
      () => true,
      () => false
    )
  const odd = "mod/it's $(touch hacked)"

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-move-'))
    for (const folder of ['local/mine', odd, 'public/local']) {
      await fs.mkdir(join(path, folder), { recursive: true })
    }
    await fs.writeFile(join(path, 'local/mine/version.php'), '1')
    await fs.writeFile(join(path, 'public/local/readme.txt'), 'core')
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it('moves add-ons there and back, whatever their names are', async () => {
    move('.', './public', 'local/mine', odd)
    expect(await exists('public/local/mine/version.php')).toBe(true)
    expect(await exists(`public/${odd}`)).toBe(true)
    expect(await exists('local/mine')).toBe(false)
    await fs.rm(join(path, 'public/local/readme.txt'))
    move('./public', '.', 'local/mine', odd)
    expect(await exists('local/mine/version.php')).toBe(true)
    expect(await exists('public')).toBe(false)
    expect(await exists('hacked')).toBe(false)
  })

  it('moves more files than fit on one command line', async () => {
    const files = Array.from(
      { length: 1500 },
      (_, i) => `pix/${'long-folder-name-'.repeat(12)}${i}.png`
    )
    await fs.mkdir(join(path, 'pix'))
    await Promise.all(files.map((file) => fs.writeFile(join(path, file), '')))
    move('.', './public', ...files)
    expect(await fs.readdir(join(path, 'public/pix'))).toHaveLength(1500)
  })

  it('can run again after it was cut off', async () => {
    move('.', './public', 'local/mine')
    move('.', './public', 'local/mine', odd)
    expect(await exists(`public/${odd}`)).toBe(true)
  })

  it('never overwrites a file', async () => {
    await fs.mkdir(join(path, 'public/local/mine'))
    expect(() => move('.', './public', 'local/mine')).toThrow('exists in both places')
    expect(await exists('local/mine/version.php')).toBe(true)
  })
})
