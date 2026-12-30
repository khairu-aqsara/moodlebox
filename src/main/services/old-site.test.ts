import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import type { MoodleVersion } from '../types'
import { ComposeGenerator, bindPortsToLocalhost } from './compose-generator'
import { convertCompose, isOldSite } from './old-site'

// Written by the real generators of these MoodleDocks versions
const fixture = (name: string): string =>
  readFileSync(join(__dirname, '__fixtures__', `compose-${name}.txt`), 'utf8')
const version: MoodleVersion = {
  version: '5.3',
  type: 'lts',
  requirements: { php: '8.4', mysql: '8.4', postgres: '16' },
  webroot: 'public'
}
const password = 'moodle_dev_aB3dE5fG7hJ9kL1m'
const newCompose = (ports: { dbPort?: number; phpMyAdminPort: number }): string =>
  new ComposeGenerator().generate({ port: 8090, ...ports }, version, password)

describe('isOldSite', () => {
  it('knows a site without config files from a current one', () => {
    expect(isOldSite(fixture('1.2.6'))).toBe(true)
    const current = newCompose({ dbPort: 33061, phpMyAdminPort: 8095 })
    expect(isOldSite(current)).toBe(false)
    // The same mount, written in another way
    expect(isOldSite(current.replace('./config/apache.conf:', '${PWD}/config/apache.conf:'))).toBe(
      false
    )
    expect(isOldSite('source: ./config/apache.conf\n')).toBe(false)
  })
})

describe('convertCompose', () => {
  it.each([
    ['1.2.6', 8095],
    ['1.2.6-public', 8095],
    ['1.0.3', 8091]
  ])('gives a site from %s the current setup, with its own ports and password', (name, pma) => {
    const old = fixture(name)
    const expected = newCompose({ dbPort: 33061, phpMyAdminPort: pma })
      .replaceAll('moodle-php-apache:8.4', /moodle-php-apache:[\d.]+/.exec(old)![0])
      .replace('mysql:8.4', /mysql:[\d.]+/.exec(old)![0])
    expect(convertCompose(old)).toBe(expected)
    // The app has already bound the ports of old sites to this computer, and Windows can add \\r
    expect(convertCompose(bindPortsToLocalhost(old).content)).toBe(expected)
    expect(convertCompose(old.replaceAll('\n', '\r\n'))).toBe(expected)
  })

  it('publishes no database port for a site that had none', () => {
    const converted = convertCompose(fixture('1.0.0'))
    expect(converted).not.toContain(':3306"')
    expect(converted).toContain('"127.0.0.1:8091:80"')
    expect(converted).toContain('./config/mysql.cnf')
  })

  it.each([
    ['an added volume', (t: string) => t.replace('    environment:', '      - ../mine:/x\n$&')],
    ['a changed setting', (t: string) => t.replace('--max_connections=200', '--max_connections=9')],
    ['a removed service', (t: string) => t.slice(0, t.indexOf('  phpmyadmin:'))],
    ['a password that differs', (t: string) => t.replace('PMA_PASSWORD=moodle', 'PMA_PASSWORD=x')],
    ['a comment', (t: string) => `# mine\n${t}`],
    ['another port layout', (t: string) => t.replace('"8090:80"', '"0.0.0.0:8090:80"')]
  ])('refuses a file with %s, because the change would be lost', (_case, change) => {
    expect(() => convertCompose(change(fixture('1.2.6')))).toThrow('has been edited')
  })
})
