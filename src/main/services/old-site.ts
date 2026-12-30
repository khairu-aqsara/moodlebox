import { ComposeGenerator, HOST_BIND_ADDRESS } from './compose-generator'

/**
 * MoodleDocks 1.2.6 and earlier made sites without a config folder. Newer versions of Moodle
 * need its Apache settings.
 */
export const isOldSite = (compose: string): boolean => !compose.includes('config/apache.conf')

interface OldSettings {
  php: string
  mysql: string
  password: string
  port: string
  dbPort?: string
  phpMyAdminPort: string
  webroot: boolean
}

/** The file that MoodleDocks 1.0.0 to 1.2.6 wrote, without its empty lines. */
function oldCompose(site: OldSettings): string[] {
  const code = ['- ./moodlecode:/var/www/html', '- ./moodledata:/var/www/moodledata']
  const environment = [
    '- MOODLE_DBTYPE=mysqli',
    '- MOODLE_DBHOST=db',
    '- MOODLE_DBNAME=moodle',
    '- MOODLE_DBUSER=moodle',
    `- MOODLE_DBPASSWORD=${site.password}`,
    '- MOODLE_DOCKER_WWWROOT=/var/www/html'
  ]
  const list = (name: string, items: string[]): string[] => [
    `    ${name}:`,
    ...items.map((item) => `      ${item}`)
  ]
  const publicCommand =
    `    command: /bin/bash -c "sed -i 's|/var/www/html|/var/www/html/public|g' ` +
    '/etc/apache2/sites-available/000-default.conf && docker-php-entrypoint apache2-foreground"'
  return [
    'services:',
    '  moodle:',
    `    image: moodlehq/moodle-php-apache:${site.php}`,
    ...(site.webroot ? [publicCommand] : []),
    ...list('ports', [`- "${site.port}:80"`]),
    ...list('volumes', code),
    ...list('environment', environment),
    ...list('depends_on', ['db:', '  condition: service_healthy']),
    ...list('healthcheck', [
      'test: ["CMD", "curl", "-f", "http://localhost:80/lib/ajax/service.php"]',
      'interval: 10s',
      'timeout: 5s',
      'retries: 5'
    ]),
    '  cron:',
    `    image: moodlehq/moodle-php-apache:${site.php}`,
    '    command: >',
    '      /bin/bash -c "while true; do php /var/www/html/admin/cli/cron.php; sleep 60; done"',
    ...list('volumes', code),
    ...list('environment', environment),
    ...list('depends_on', ['moodle:', '  condition: service_healthy']),
    '  db:',
    `    image: mysql:${site.mysql}`,
    '    command: >',
    '      --character-set-server=utf8mb4',
    '      --collation-server=utf8mb4_unicode_ci',
    '      --innodb-file-per-table=1',
    '      --max_allowed_packet=512M',
    '      --wait_timeout=36000',
    '      --interactive_timeout=36000',
    '      --connect_timeout=600',
    '      --net_read_timeout=7200',
    '      --net_write_timeout=7200',
    '      --innodb_buffer_pool_size=256M',
    '      --innodb_flush_log_at_trx_commit=2',
    '      --max_connections=200',
    '      --skip-name-resolve',
    ...(site.dbPort ? list('ports', [`- "${site.dbPort}:3306"`]) : []),
    ...list('environment', [
      `- MYSQL_ROOT_PASSWORD=${site.password}`,
      '- MYSQL_DATABASE=moodle',
      '- MYSQL_USER=moodle',
      `- MYSQL_PASSWORD=${site.password}`
    ]),
    ...list('volumes', ['- ./mysql_data:/var/lib/mysql']),
    ...list('healthcheck', [
      'test: ["CMD", "mysqladmin", "ping", "-h", "localhost", "-u", "root", ' +
        `"--password=${site.password}"]`,
      'interval: 5s',
      'timeout: 5s',
      'retries: 10',
      'start_period: 60s'
    ]),
    '  phpmyadmin:',
    '    image: phpmyadmin:latest',
    ...list('ports', [`- "${site.phpMyAdminPort}:80"`]),
    ...list('environment', ['- PMA_HOST=db', '- PMA_USER=root', `- PMA_PASSWORD=${site.password}`]),
    ...list('depends_on', ['- db'])
  ]
}

/** Reads the settings of an old site, unless its file has anything that MoodleDocks didn't write. */
function readOldSettings(compose: string): OldSettings | undefined {
  const lines = compose
    // Earlier versions of the app wrote these two parts differently.
    .replaceAll(`- "${HOST_BIND_ADDRESS}:`, '- "')
    .replace(/"-p([\w-]+)"\]/, '"--password=$1"]')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
  const text = lines.join('\n')
  const find = (pattern: RegExp): string => pattern.exec(text)?.[1] ?? ''
  const [port, phpMyAdminPort] = [...text.matchAll(/^ {6}- "(\d+):80"$/gm)].map((match) => match[1])
  const settings: OldSettings = {
    php: find(/moodle-php-apache:([\d.]+)$/m),
    mysql: find(/ mysql:([\d.]+)$/m),
    password: find(/MOODLE_DBPASSWORD=([\w-]+)$/m),
    port,
    dbPort: find(/^ {6}- "(\d+):3306"$/m) || undefined,
    phpMyAdminPort,
    webroot: text.includes('/var/www/html/public')
  }
  return oldCompose(settings).join('\n') === text ? settings : undefined
}

/** The compose file that MoodleDocks writes today, with this site's ports, password and images. */
export function convertCompose(compose: string): string {
  const site = readOldSettings(compose)
  if (!site) {
    throw new Error(
      'This site was created with an older version of MoodleDocks and its docker-compose.yml has ' +
        "been edited, so MoodleDocks can't update it without losing your changes. Undo your " +
        'changes, then upgrade the site and add them again.'
    )
  }
  const content = new ComposeGenerator().generate(
    {
      port: Number(site.port),
      dbPort: site.dbPort ? Number(site.dbPort) : undefined,
      phpMyAdminPort: Number(site.phpMyAdminPort)
    },
    { requirements: { php: site.php, mysql: site.mysql } },
    site.password
  )
  if (site.dbPort) return content
  return content.replace(/ {4}ports:\n {6}- "[\d.]+:3306:3306"\n/, '')
}
