import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildLabels, fetchBuild, parseBuild, type MoodleBuild } from './moodle-build'

const fetch = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ net: { fetch } }))

const versionPhp = `<?php
defined('MOODLE_INTERNAL') || die();

$version  = 2026121500.03;              // YYYYMMDD      = weekly release date of this DEV branch.
$release  = '6.0dev (Build: 20261215)'; // Human-friendly version name
`
const build = (version: number, release = '6.0dev (Build: 20261215)'): MoodleBuild => ({
  version,
  release
})
const signal = new AbortController().signal

afterEach(() => fetch.mockReset())

describe('parseBuild', () => {
  it('reads the version number and the release', () => {
    expect(parseBuild(versionPhp)).toEqual(build(2026121500.03))
  })

  it('gives nothing for a file that is something else', () => {
    expect(parseBuild('<?php echo 1;')).toBeUndefined()
  })
})

describe('fetchBuild', () => {
  it('reads the version.php of that commit', async () => {
    fetch.mockResolvedValue(new Response(versionPhp))
    expect(await fetchBuild('abc', signal)).toEqual(build(2026121500.03))
    expect(fetch).toHaveBeenCalledWith(
      'https://raw.githubusercontent.com/moodle/moodle/abc/public/version.php',
      { signal }
    )
  })

  it.each([
    ['net::ERR_NAME_NOT_RESOLVED', /^Failed to connect to GitHub: net::ERR_NAME/],
    ['net::ERR_PROXY_CONNECTION_FAILED', /^Failed to connect to GitHub: net::ERR_PROXY/],
    ['net::ERR_CERT_AUTHORITY_INVALID', /^Could not read from GitHub: net::ERR_CERT/]
  ])('names the reason for %s', async (reason, message) => {
    fetch.mockRejectedValue(new Error(reason))
    await expect(fetchBuild('abc', signal)).rejects.toThrow(message)
  })

  it('fails when GitHub does not have the file', async () => {
    fetch.mockResolvedValue(new Response('404', { status: 404 }))
    await expect(fetchBuild('abc', signal)).rejects.toThrow('GitHub answered 404')
  })
})

describe('buildLabels', () => {
  it("uses Moodle's own release text", () => {
    const old = build(2026120800, '6.0dev (Build: 20261208)')
    expect(buildLabels(old, build(2026121500))).toEqual([
      '6.0dev (Build: 20261208)',
      '6.0dev (Build: 20261215)'
    ])
  })

  it('uses the version number for two builds with the same date', () => {
    expect(buildLabels(build(2026121500), build(2026121500.03))).toEqual([
      '6.0dev (2026121500.00)',
      '6.0dev (2026121500.03)'
    ])
  })
})
