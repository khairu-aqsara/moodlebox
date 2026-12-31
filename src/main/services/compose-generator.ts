import { MoodleVersion, Project } from '../types'
import { randomBytes } from 'crypto'
import { CRON_READY_MARKER } from '../constants'

/**
 * Host address for every published port. phpMyAdmin logs in as root without a
 * password prompt, so the ports must not be reachable from other machines.
 */
export const HOST_BIND_ADDRESS = '127.0.0.1'

/**
 * Bind each published port without a host address (`- "8080:80"`) to
 * HOST_BIND_ADDRESS. Ports that already name a host address stay as they are.
 * Returns the new content and the old port mappings that changed.
 */
export function bindPortsToLocalhost(content: string): { content: string; changed: string[] } {
  const changed: string[] = []
  const updated = content.replace(
    /^(\s*-\s*)"(\d+:\d+)"[ \t]*$/gm,
    (_line, prefix: string, mapping: string) => {
      changed.push(mapping)
      return `${prefix}"${HOST_BIND_ADDRESS}:${mapping}"`
    }
  )
  return { content: updated, changed }
}

export class ComposeGenerator {
  generate(
    project: Pick<Project, 'port' | 'dbPort' | 'phpMyAdminPort'>,
    version: { requirements: { php: string; mysql?: string } },
    password = this.generatePassword()
  ): string {
    // Determine docker images based on requirements
    const moodleImage = `moodlehq/moodle-php-apache:${version.requirements.php}`
    const dbImage = `mysql:${version.requirements.mysql}`

    return `services:
  moodle:
    image: ${moodleImage}
    command: /bin/bash -c "a2enmod rewrite headers && docker-php-entrypoint apache2-foreground"
    ports:
      - "${HOST_BIND_ADDRESS}:${project.port}:80"
    volumes:
      - ./moodlecode:/var/www/html
      - ./moodledata:/var/www/moodledata
      - ./config/php.ini:/usr/local/etc/php/conf.d/moodledocks.ini
      - ./config/apache.conf:/etc/apache2/sites-available/000-default.conf
    environment:
      - MOODLE_DBTYPE=mysqli
      - MOODLE_DBHOST=db
      - MOODLE_DBNAME=moodle
      - MOODLE_DBUSER=moodle
      - MOODLE_DBPASSWORD=${password}
      - MOODLE_DOCKER_WWWROOT=/var/www/html
    depends_on:
      db:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:80/lib/ajax/service.php"]
      interval: 10s
      timeout: 5s
      retries: 5

  cron:
    image: ${moodleImage}
    # Moodle times cron from one run's start to the next and warns above 1 minute.
    # cron.php keeps itself alive for 3 minutes by default, so cap it below a minute.
    # The loop starts only after the app writes the ready marker at the end of the installation.
    command: >
      /bin/bash -c "until [ -f /var/www/moodledata/${CRON_READY_MARKER} ]; do sleep 5; done; while true; do php /var/www/html/admin/cli/cron.php --keep-alive=50; sleep 5; done"
    volumes:
      - ./moodlecode:/var/www/html
      - ./moodledata:/var/www/moodledata
      - ./config/php.ini:/usr/local/etc/php/conf.d/moodledocks.ini
    environment:
      - MOODLE_DBTYPE=mysqli
      - MOODLE_DBHOST=db
      - MOODLE_DBNAME=moodle
      - MOODLE_DBUSER=moodle
      - MOODLE_DBPASSWORD=${password}
      - MOODLE_DOCKER_WWWROOT=/var/www/html
    depends_on:
      moodle:
        condition: service_started


  db:
    image: ${dbImage}
    command: >
      --character-set-server=utf8mb4
      --collation-server=utf8mb4_unicode_ci
      --innodb-file-per-table=1
      --max_allowed_packet=512M
      --wait_timeout=36000
      --interactive_timeout=36000
      --connect_timeout=600
      --net_read_timeout=7200
      --net_write_timeout=7200
      --innodb_buffer_pool_size=256M
      --innodb_flush_log_at_trx_commit=2
      --max_connections=200
      --skip-name-resolve
    ports:
      - "${HOST_BIND_ADDRESS}:${project.dbPort || 3306}:3306"
    environment:
      - MYSQL_ROOT_PASSWORD=${password}
      - MYSQL_DATABASE=moodle
      - MYSQL_USER=moodle
      - MYSQL_PASSWORD=${password}
    volumes:
      - ./mysql_data:/var/lib/mysql
      - ./config/mysql.cnf:/etc/mysql/conf.d/moodledocks.cnf
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "localhost", "-u", "root", "--password=${password}"]
      interval: 5s
      timeout: 5s
      retries: 10
      start_period: 60s
  
  phpmyadmin:
    image: phpmyadmin:5
    ports:
      - "${HOST_BIND_ADDRESS}:${project.phpMyAdminPort}:80"
    environment:
      - PMA_HOST=db
      - PMA_USER=root
      - PMA_PASSWORD=${password}
    depends_on:
      - db
`
  }

  /**
   * @param hostPort - The project's published web port (the port in $CFG->wwwroot).
   *   Apache also listens on it inside the container so that Moodle can reach its own
   *   wwwroot (http://localhost:<port>) from the server side. Moodle's router and
   *   public paths checks, and anything else that requests the site's own URL, fail
   *   with "Couldn't connect to server" without it.
   */
  generateApacheConfig(version: MoodleVersion, hostPort?: number): string {
    const documentRoot = version.webroot ? `/var/www/html/${version.webroot}` : '/var/www/html'
    return this.buildApacheConfig(documentRoot, !!(version.router || version.webroot), hostPort)
  }

  /** The files of the site's config folder, by name. */
  generateConfigFiles(version: MoodleVersion, hostPort: number): Record<string, string> {
    const phpIni = `; MoodleDocks - PHP configuration
; Edit this file and restart the moodle container to apply changes:
;   docker compose restart moodle
;
; These settings override the PHP defaults for both the web server and cron.
; See https://docs.moodle.org/en/PHP for Moodle PHP requirements.

display_errors = Off
max_execution_time = 300
max_input_vars = 5000
memory_limit = 512M
post_max_size = 128M
upload_max_filesize = 128M
`

    const mysqlCnf = `[mysqld]
# MoodleDocks - Additional MySQL configuration
# Edit this file and restart the database container to apply changes:
#   docker compose restart db
#
# Performance settings are already configured via command-line flags in docker-compose.yml.
# Use this file for additional settings such as slow query logging.
#
# Uncomment to enable slow query log:
# slow_query_log = 1
# slow_query_log_file = /var/log/mysql/slow.log
# long_query_time = 2
`

    return {
      'apache.conf': this.generateApacheConfig(version, hostPort),
      'php.ini': phpIni,
      'mysql.cnf': mysqlCnf
    }
  }

  private buildApacheConfig(
    documentRoot: string,
    withRouter: boolean = false,
    hostPort?: number
  ): string {
    const rules = [
      '(\\/vendor\\/)',
      '(\\/node_modules\\/)',
      '(^|/)\\.(?!well-known\\/)',
      '(composer\\.json)',
      '(\\.lock)',
      '(\\/environment.xml)',
      '(\\/lib\\/classes)',
      '(\\/install.xml)',
      '(\\/README)',
      '(\\/readme)',
      '(\\/moodle_readme)',
      '(\\/upgrade\\.txt)',
      '(phpunit\\.xml\\.dist)',
      '(\\/tests\\/behat\\/)',
      '(\\/fixtures\\/)',
      '(\\/upgrade\\.txt|UPGRADING\\.md|UPGRADING\\-CURRENT\\.md)'
    ]
      .map((rule) => `\tRewriteRule "${rule}" - [L,R=404]`)
      .join('\n')

    const extraPort = hostPort && hostPort !== 80 ? hostPort : undefined
    const listen = extraPort ? `Listen ${extraPort}\n` : ''
    const vhostPorts = extraPort ? `*:80 *:${extraPort}` : '*:80'

    return `${listen}<VirtualHost ${vhostPorts}>
\tServerAdmin webmaster@localhost
\tDocumentRoot ${documentRoot}

\t<Directory ${documentRoot}>
\t\tOptions Indexes FollowSymLinks
\t\tAllowOverride None
\t\tRequire all granted${
      withRouter
        ? `
\t\tFallbackResource /r.php`
        : ''
    }
\t</Directory>

\tRewriteEngine On
${rules}
\t# Handling 40x errors - enables missing files to be themed by Moodle
\tErrorDocument 404 /error/index.php
\tErrorDocument 403 /error/index.php?code=404

\tErrorLog \${APACHE_LOG_DIR}/error.log
\tCustomLog \${APACHE_LOG_DIR}/access.log combined
</VirtualHost>
`
  }

  private generatePassword(): string {
    // Use cryptographically secure random bytes for password generation
    const randomPart = randomBytes(12).toString('base64').replace(/[+/=]/g, '').substring(0, 16)
    return 'moodle_dev_' + randomPart
  }
}
