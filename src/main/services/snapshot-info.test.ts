import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ShellRunner } from './snapshot'
import { readSnapshotInfo } from './snapshot-info'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

describe('readSnapshotInfo', () => {
  let path: string
  const write = async (file: string, text: string): Promise<void> => {
    await fs.mkdir(join(path, file, '..'), { recursive: true })
    await fs.writeFile(join(path, file), text)
  }
  const sizes =
    (site: number, snapshot = 0): ShellRunner =>
    async (_path, script) =>
      script.includes('.snapshot') ? `${snapshot}\t.snapshot` : `${site}\tmoodledata`
  const saved = { release: '4.5.17', createdAt: '2026-12-30T01:00:00.000Z' }

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-snapshot-info-'))
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it('describes a site without a snapshot', async () => {
    expect(await readSnapshotInfo(path, sizes(2), 'linux')).toEqual({
      snapshot: undefined,
      needed: false,
      newBytes: 2048,
      enoughSpace: true
    })
  })

  it.each([true, false])('describes the snapshot (with add-ons: %s)', async (complete) => {
    await write('.snapshot/snapshot.json', JSON.stringify({ ...saved, commit: 'a' }))
    if (complete) await write('.snapshot/code.tar', '')
    expect((await readSnapshotInfo(path, sizes(2, 3), 'linux')).snapshot).toEqual({
      ...saved,
      bytes: 3072,
      complete
    })
  })

  it('knows that a site needs its snapshot to recover', async () => {
    await write('.moodledocks/update.json', '{"from":"5.3.1","to":"5.3.2"}')
    expect((await readSnapshotInfo(path, sizes(2), 'linux')).needed).toBe(true)
  })

  it('compares with the free disk space, except on macOS where a copy takes none', async () => {
    const huge = sizes(1e15)
    expect((await readSnapshotInfo(path, huge, 'linux')).enoughSpace).toBe(false)
    expect((await readSnapshotInfo(path, huge, 'darwin')).enoughSpace).toBe(true)
  })

  it('counts what a cut-off snapshot left behind as free space', async () => {
    const run: ShellRunner = async (_path, script) =>
      script.includes('.snapshot.partial')
        ? '1000000000000000\t.snapshot.partial'
        : '900000000000000\tx'
    expect((await readSnapshotInfo(path, run, 'linux')).enoughSpace).toBe(true)
  })

  it('still answers when the sizes cannot be measured', async () => {
    const fails: ShellRunner = () => Promise.reject(new Error('no Docker'))
    expect(await readSnapshotInfo(path, fails, 'linux')).toMatchObject({ enoughSpace: true })
  })
})
