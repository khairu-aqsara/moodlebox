import { describe, it, expect } from 'vitest'
import versionsData from '../../assets/versions.json'
import type { VersionsData } from './types'

const data = versionsData as VersionsData

describe('assets/versions.json', () => {
  it('lists Moodle 5.3 first, as an LTS with a public webroot and Composer', () => {
    const latest = data.releases[0]
    expect(latest.version).toBe('5.3')
    expect(latest.type).toBe('lts')
    expect(latest.webroot).toBe('public')
    expect(latest.composer).toBe(true)
    expect(latest.requirements.php).toBe('8.4')
    expect(latest.requirements.mysql).toBe('8.4')
  })

  it('uses the newest PHP each supported Moodle version supports', () => {
    // From the moodledev.io release notes; 4.5 also blocks 8.4 in environment.xml
    const php = Object.fromEntries(
      data.releases
        .filter((r) => !r.hidden && r.type !== 'development')
        .map((r) => [r.version, r.requirements.php])
    )
    expect(php).toEqual({ '5.3': '8.4', '5.2': '8.4', '5.1': '8.4', '4.5': '8.3' })
  })

  it('keeps hidden versions in the list so existing projects can still start', () => {
    const v50 = data.releases.find((r) => r.version === '5.0')
    expect(v50).toBeDefined()
    expect(v50?.hidden).toBe(true)
  })

  it('keeps every version that an earlier MoodleDocks offered', () => {
    const versions = data.releases.map((r) => r.version)
    expect(versions).toEqual(expect.arrayContaining(['5.3', '5.2', '5.1', '5.0', '4.5', '4.4']))
  })

  it('only hides 5.0 and 4.4, and leaves at least one version selectable', () => {
    const hidden = data.releases.filter((r) => r.hidden).map((r) => r.version)
    expect(hidden).toEqual(['5.0', '4.4'])
    expect(data.releases.filter((r) => !r.hidden).length).toBeGreaterThan(0)
  })

  it('lists main last, with the containers of the newest stable version', () => {
    const main = data.releases.at(-1)
    expect(main).toMatchObject({ version: 'main', type: 'development', branch: 'main' })
    expect(main?.requirements).toEqual(data.releases[0].requirements)
    expect(data.releases.filter((r) => r.type === 'development')).toHaveLength(1)
  })

  it('has no duplicate versions', () => {
    const versions = data.releases.map((r) => r.version)
    expect(new Set(versions).size).toBe(versions.length)
  })
})
