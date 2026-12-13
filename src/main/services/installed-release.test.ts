import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parseRelease, readInstalledRelease } from './installed-release'

const versionPhp = (release: string): string =>
  `<?php\n$version  = 2026111200.00;\n$release  = '${release}';    // Human-friendly version name\n$branch   = '503';\n`

describe('parseRelease', () => {
  it('reads a 5.x point release and its build date', () => {
    expect(parseRelease(versionPhp('5.3.1 (Build: 20261112)'))).toEqual({
      release: '5.3.1',
      buildDate: '2026-11-12'
    })
  })

  it('reads a 4.5 point release', () => {
    expect(parseRelease(versionPhp('4.5.16 (Build: 20261112)'))).toEqual({
      release: '4.5.16',
      buildDate: '2026-11-12'
    })
  })

  it('keeps the + of a weekly build between point releases', () => {
    expect(parseRelease(versionPhp('5.3.2+ (Build: 20261208)'))?.release).toBe('5.3.2+')
  })

  it('reads a development build', () => {
    expect(parseRelease(versionPhp('6.0dev (Build: 20261208)'))).toEqual({
      release: '6.0dev',
      buildDate: '2026-12-08'
    })
  })

  it('returns undefined when there is no release line', () => {
    expect(parseRelease('<?php\n$version = 2026111200.00;\n')).toBeUndefined()
  })

  it('returns undefined when the release line has no build date', () => {
    expect(parseRelease(versionPhp('5.3.1'))).toBeUndefined()
  })
})

describe('readInstalledRelease', () => {
  let projectPath: string

  beforeEach(async () => {
    projectPath = await fs.mkdtemp(join(tmpdir(), 'moodledocks-release-'))
  })

  afterEach(async () => {
    await fs.rm(projectPath, { recursive: true, force: true })
  })

  it('reads version.php from public/ (5.x layout)', async () => {
    await fs.mkdir(join(projectPath, 'moodlecode', 'public'), { recursive: true })
    await fs.writeFile(
      join(projectPath, 'moodlecode', 'public', 'version.php'),
      versionPhp('5.3.1 (Build: 20261112)')
    )
    expect(await readInstalledRelease(projectPath)).toEqual({
      release: '5.3.1',
      buildDate: '2026-11-12'
    })
  })

  it('falls back to version.php in the code root (4.5 layout)', async () => {
    await fs.mkdir(join(projectPath, 'moodlecode'), { recursive: true })
    await fs.writeFile(
      join(projectPath, 'moodlecode', 'version.php'),
      versionPhp('4.5.16 (Build: 20261112)')
    )
    expect(await readInstalledRelease(projectPath)).toEqual({
      release: '4.5.16',
      buildDate: '2026-11-12'
    })
  })

  it('returns undefined before the code is downloaded', async () => {
    expect(await readInstalledRelease(projectPath)).toBeUndefined()
  })
})
