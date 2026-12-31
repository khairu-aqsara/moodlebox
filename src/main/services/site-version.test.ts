import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import type { MoodleVersion } from '../types'
import { readFileSync } from 'fs'
import {
  changeImages,
  changeVersion,
  changeWebroot,
  newerVersions,
  prepareVersion,
  stableVersionsFrom
} from './site-version'

const version = (v: string, extra: Partial<MoodleVersion> = {}): MoodleVersion => ({
  version: v,
  type: 'stable',
  requirements: { php: '8.4', mysql: '8.4', postgres: '16' },
  upgradeFrom: '4.4',
  ...extra
})

describe('newerVersions', () => {
  const releases = [
    version('5.10'),
    version('5.3', { type: 'lts' }),
    version('5.2'),
    version('5.1', { upgradeFrom: '4.2.3' }),
    version('5.0', { hidden: true }),
    version('4.5', { type: 'lts' }),
    version('main', { type: 'development' })
  ]
  const names = (branch: string, installed: string): string[] =>
    newerVersions(releases, branch, installed).map((v) => v.version)

  it('knows which stable versions a development version can become', () => {
    const from = (branch: string): string[] =>
      stableVersionsFrom(releases, branch).map((v) => v.version)
    expect(from('5.3')).toEqual(['5.3', '5.10'])
    expect(from('6.0')).toEqual([])
  })

  it('offers every newer version, the very next one first', () => {
    expect(names('4.5', '4.5.17')).toEqual(['5.1', '5.2', '5.3', '5.10'])
    expect(names('5.2', '5.2.6')).toEqual(['5.3', '5.10'])
    expect(names('5.10', '5.10')).toEqual([])
  })

  it('leaves out versions that Moodle cannot upgrade this release to', () => {
    expect(names('4.3', '4.3.2')).toEqual(['5.1'])
    expect(names('4.2', '4.2.1')).toEqual([])
  })

  it('leaves out versions without a known minimum', () => {
    expect(newerVersions([version('5.4', { upgradeFrom: undefined })], '5.3', '5.3.2')).toEqual([])
  })
})

describe('changeImages', () => {
  const compose = (php: string, mysql: string): string =>
    `services:\n  moodle:\n    image: moodlehq/moodle-php-apache:${php}\n    # mine\n  cron:\n` +
    `    image: moodlehq/moodle-php-apache:${php}\n  db:\n    image: mysql:${mysql}\n` +
    '  phpmyadmin:\n    image: phpmyadmin:5\n'

  it('changes only the images', () => {
    const { content, images } = changeImages(compose('8.3', '8.0'), version('5.3'))
    expect(content).toBe(compose('8.4', '8.4'))
    expect(images).toEqual(['moodlehq/moodle-php-apache:8.4', 'mysql:8.4'])
  })

  it('never goes back to an older PHP or MySQL, whose data could not be read', () => {
    expect(changeImages(compose('8.5', '9.1'), version('5.3')).content).toBe(compose('8.5', '9.1'))
  })

  it.each([
    ['PHP', compose('8.3', '8.0').replaceAll('moodlehq/moodle-php-apache', 'my/php')],
    ['MySQL', compose('8.3', '8.0').replace('mysql:8.0', 'mariadb:11')]
  ])('refuses a site with its own %s image', (name, content) => {
    expect(() => changeImages(content, version('5.3'))).toThrow(name)
  })
})

describe('changeWebroot', () => {
  const apache = (root: string): string =>
    `Listen 8492\n<VirtualHost *:80>\n\tDocumentRoot ${root}\n\n\t<Directory ${root}>\n` +
    '\t\tFallbackResource /r.php\n\t</Directory>\n</VirtualHost>\n'

  it('points Apache at the public folder and keeps the rest', () => {
    expect(changeWebroot(apache('/var/www/html'), 'public')).toBe(apache('/var/www/html/public'))
  })

  it('leaves a site alone that already has it', () => {
    const done = apache('/var/www/html/public')
    expect(changeWebroot(done, 'public')).toBe(done)
  })

  it('refuses a site with its own Apache folder', () => {
    expect(() => changeWebroot(apache('/srv/site'), 'public')).toThrow('apache.conf')
  })
})

describe('changeVersion', () => {
  let path: string
  const compose =
    'services:\n  moodle:\n    image: moodlehq/moodle-php-apache:8.3\n  db:\n    image: mysql:8.0\n' +
    '    volumes:\n      - ./config/apache.conf:/etc/apache2/sites-available/000-default.conf\n'
  const target = version('5.3', { webroot: 'public' })
  const read = (file: string): Promise<string> => fs.readFile(join(path, file), 'utf8')

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-version-'))
    await fs.mkdir(join(path, 'config'))
    await fs.writeFile(join(path, 'docker-compose.yml'), compose)
    await fs.writeFile(
      join(path, 'config', 'apache.conf'),
      'DocumentRoot /var/www/html\n<Directory /var/www/html>\n'
    )
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(path, { recursive: true, force: true })
  })

  it('changes both files and leaves nothing behind', async () => {
    await changeVersion(path, target)
    expect(await read('docker-compose.yml')).toContain('mysql:8.4')
    expect(await read('config/apache.conf')).toContain('DocumentRoot /var/www/html/public')
    expect((await fs.readdir(path)).sort()).toEqual(['config', 'docker-compose.yml'])
    expect(await fs.readdir(join(path, 'config'))).toEqual(['apache.conf'])
  })

  it('keeps the old compose file when the disk is full, because a restore needs it', async () => {
    const write = fs.writeFile
    vi.spyOn(fs, 'writeFile').mockImplementation(async (file) => {
      await write(file as string, '')
      throw new Error('ENOSPC')
    })
    await expect(changeVersion(path, target)).rejects.toThrow('ENOSPC')
    expect(await read('docker-compose.yml')).toBe(compose)
  })

  it.each([
    '      - ../dev/mine:/var/www/html/local/mine',
    '        target: "/var/www/html/local/mine"'
  ])('refuses a mounted add-on, which cannot move to the new layout: %s', async (line) => {
    await fs.writeFile(join(path, 'docker-compose.yml'), `${compose}${line}\n`)
    await expect(changeVersion(path, target)).rejects.toThrow('mounts /var/www/html/local/mine')
    expect(await read('docker-compose.yml')).toBe(`${compose}${line}\n`)
  })

  it('accepts a mounted add-on that is in the new layout already, and a comment', async () => {
    const lines =
      '      - ../mine:/var/www/html/public/local/mine\n      # - ../a:/var/www/html/local/a\n'
    await fs.writeFile(join(path, 'docker-compose.yml'), `${compose}${lines}`)
    await changeVersion(path, target)
    expect(await read('docker-compose.yml')).toContain(lines)
  })

  it('names a missing Apache file', async () => {
    await fs.writeFile(
      join(path, 'docker-compose.yml'),
      `${compose}    volumes:\n      - ./config/apache.conf:/etc/apache2/x.conf\n`
    )
    await fs.rm(join(path, 'config'), { recursive: true })
    await expect(changeVersion(path, target)).rejects.toThrow('config/apache.conf is missing')
  })

  describe('of a site from MoodleDocks 1.2.6 or earlier', () => {
    const old = readFileSync(join(__dirname, '__fixtures__', 'compose-1.2.6.txt'), 'utf8')
    beforeEach(async () => {
      await fs.rm(join(path, 'config'), { recursive: true })
      await fs.writeFile(join(path, 'docker-compose.yml'), old)
    })

    it('adds the config files for its own port and the new layout', async () => {
      await changeVersion(path, target)
      const changed = await read('docker-compose.yml')
      expect(changed).toContain('moodle-php-apache:8.4')
      expect(changed).toContain('mysql:8.4')
      expect(changed).toContain('./config/apache.conf:')
      expect((await fs.readdir(join(path, 'config'))).sort()).toEqual([
        'apache.conf',
        'mysql.cnf',
        'php.ini'
      ])
      expect(await read('config/apache.conf')).toContain('Listen 8090')
      expect(await read('config/apache.conf')).toContain('DocumentRoot /var/www/html/public')
    })

    it('writes the compose file last, because it needs the config files', async () => {
      const rename = vi.spyOn(fs, 'rename')
      await changeVersion(path, target)
      expect(rename.mock.calls.at(-1)?.[1]).toBe(join(path, 'docker-compose.yml'))
    })

    it('stops before it changes anything when config is not a folder', async () => {
      await fs.writeFile(join(path, 'config'), 'a file')
      await expect(prepareVersion(path, target, () => {})).rejects.toThrow('ENOTDIR')
    })

    it('explains a mounted add-on first, because adding it back would not work', async () => {
      const mount = '      - ../dev/mine:/var/www/html/local/mine\n    environment:'
      await fs.writeFile(join(path, 'docker-compose.yml'), old.replace('    environment:', mount))
      await expect(prepareVersion(path, target, () => {})).rejects.toThrow(
        'mounts /var/www/html/local/mine'
      )
    })

    it('never overwrites a config file of the user', async () => {
      await fs.mkdir(join(path, 'config'))
      await fs.writeFile(join(path, 'config', 'php.ini'), 'mine')
      await expect(changeVersion(path, target)).rejects.toThrow('config/php.ini')
      expect(await read('config/php.ini')).toBe('mine')
      expect(await read('docker-compose.yml')).toBe(old)
    })
  })
})
