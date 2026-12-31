import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, it, expect, vi } from 'vitest'
import { CRON_READY_MARKER } from '../constants'
import { isSiteUp, writeCronMarker } from './lifecycle-manager'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))
vi.mock('../utils/asset-path', () => ({ getAssetPath: vi.fn() }))

describe('isSiteUp', () => {
  it.each([
    ['a page', 200, {}, true],
    ["Moodle's redirect", 303, {}, true],
    // Moodle's maintenance page has this header; its error page for a broken site doesn't
    ['maintenance mode', 503, { 'Retry-After': '300' }, true],
    ['a site that cannot reach its database', 503, {}, false],
    ['a broken page', 500, {}, false]
  ])('judges %s', (_case, status, headers, expected) => {
    expect(isSiteUp(new Response(null, { status, headers }))).toBe(expected)
  })
})

describe('writeCronMarker', () => {
  it('never writes through a link that code in the site has planted', async () => {
    const path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-marker-'))
    await fs.mkdir(join(path, 'moodledata'))
    await fs.writeFile(join(path, 'private.txt'), 'keep')
    await fs.symlink('../private.txt', join(path, 'moodledata', CRON_READY_MARKER))
    await writeCronMarker(path)
    expect(await fs.readFile(join(path, 'private.txt'), 'utf8')).toBe('keep')
    expect((await fs.lstat(join(path, 'moodledata', CRON_READY_MARKER))).isFile()).toBe(true)
    await fs.rm(path, { recursive: true })
  })
})
