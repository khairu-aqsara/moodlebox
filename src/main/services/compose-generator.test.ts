import { describe, it, expect } from 'vitest'
import { ComposeGenerator, bindPortsToLocalhost } from './compose-generator'
import { Project } from '../types'

describe('ComposeGenerator', () => {
  const generator = new ComposeGenerator()

  const mockProject: Project = {
    id: 'test-project-id',
    name: 'Test Project',
    port: 8080,
    phpMyAdminPort: 8081,
    moodleVersion: '4.4',
    path: '/Users/test/moodle',
    status: 'stopped',
    createdAt: '2024-01-01T00:00:00.000Z'
  }

  const mockVersion44 = {
    version: '4.4',
    type: 'stable' as const,
    download: 'https://download.moodle.org/download.php/direct/stable404/moodle-4.4.tgz',
    requirements: {
      php: '8.1',
      mysql: '8.0',
      postgres: '13'
    }
  }

  const mockVersion50 = {
    version: '5.0',
    type: 'stable' as const,
    download: 'https://download.moodle.org/download.php/direct/stable500/moodle-5.0.tgz',
    requirements: {
      php: '8.3',
      mysql: '8.4',
      postgres: '16'
    },
    router: true
  }

  const mockVersion51 = {
    version: '5.1',
    type: 'stable' as const,
    download: 'https://download.moodle.org/download.php/direct/stable500/moodle-5.1.tgz',
    requirements: {
      php: '8.2',
      mysql: '8.0',
      postgres: '13'
    },
    webroot: 'public',
    router: true
  }

  describe('generate', () => {
    it('should generate valid docker-compose.yml for Moodle 4.4', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('services:')
      expect(output).toContain('image: moodlehq/moodle-php-apache:8.1')
      expect(output).toContain('image: mysql:8.0')
      expect(output).toContain('image: phpmyadmin:5')
      expect(output).toContain('"127.0.0.1:8080:80"')
    })

    it('should generate valid docker-compose.yml for Moodle 5.1 with webroot', () => {
      const output = generator.generate(mockProject, mockVersion51)

      expect(output).toContain('services:')
      expect(output).toContain('image: moodlehq/moodle-php-apache:8.2')
      expect(output).toContain('image: mysql:8.0')
      expect(output).toContain('./config/apache.conf:/etc/apache2/sites-available/000-default.conf')
      expect(output).toContain('a2enmod rewrite headers')
    })

    it('should include all required services', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('moodle:')
      expect(output).toContain('cron:')
      expect(output).toContain('db:')
      expect(output).toContain('phpmyadmin:')
    })

    it('should include password environment variables', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('MYSQL_ROOT_PASSWORD=')
      expect(output).toContain('MYSQL_PASSWORD=')
      expect(output).toContain('MOODLE_DBPASSWORD=')
      expect(output).toContain('PMA_PASSWORD=')
    })

    it('should include healthchecks for services', () => {
      const output = generator.generate(mockProject, mockVersion44)

      // MySQL healthcheck with --password= syntax (cross-platform compatible)
      expect(output).toContain('healthcheck:')
      expect(output).toContain('mysqladmin')
      expect(output).toContain('--password=')
      expect(output).toContain('ping')

      // Moodle healthcheck
      expect(output).toContain('curl')
      expect(output).toContain('/lib/ajax/service.php')
    })

    it('should use correct password syntax for cross-platform compatibility', () => {
      const output = generator.generate(mockProject, mockVersion44)

      // Should use --password= (works on Windows, macOS, Linux)
      // NOT -p (fails on Windows)
      // The password is generated at runtime, so we check for the pattern
      expect(output).toContain('--password=')
      expect(output).not.toMatch(/["[]-p\$\{/)
    })

    it('should configure MySQL with optimized settings', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('--character-set-server=utf8mb4')
      expect(output).toContain('--collation-server=utf8mb4_unicode_ci')
      expect(output).toContain('--innodb-file-per-table=1')
      expect(output).toContain('--max_allowed_packet=512M')
      expect(output).toContain('--innodb_buffer_pool_size=256M')
    })

    it('should include proper service dependencies', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('depends_on:')
      expect(output).toContain('condition: service_healthy')
    })

    it('should configure cron service', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('cron:')
      expect(output).toContain(
        '/bin/bash -c "until [ -f /var/www/moodledata/.moodledocks-ready ]; do sleep 5; done; while true; do php /var/www/html/admin/cli/cron.php --keep-alive=50; sleep 5; done"'
      )
    })

    it('should map project volumes correctly', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('- ./moodlecode:/var/www/html')
      expect(output).toContain('- ./moodledata:/var/www/moodledata')
      expect(output).toContain('- ./mysql_data:/var/lib/mysql')
      expect(output).toContain('- ./config/php.ini:/usr/local/etc/php/conf.d/moodledocks.ini')
      expect(output).toContain('- ./config/mysql.cnf:/etc/mysql/conf.d/moodledocks.cnf')
      expect(output).toContain(
        '- ./config/apache.conf:/etc/apache2/sites-available/000-default.conf'
      )
    })

    it('should handle custom db port', () => {
      const projectWithCustomDbPort = { ...mockProject, dbPort: 3307 }
      const output = generator.generate(projectWithCustomDbPort, mockVersion44)

      expect(output).toContain('"127.0.0.1:3307:3306"')
    })

    it('should use default db port when not specified', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('"127.0.0.1:3306:3306"')
    })

    it('should use phpMyAdminPort for phpMyAdmin', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('"127.0.0.1:8081:80"') // phpMyAdminPort
    })

    it('should include correct Moodle environment variables', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(output).toContain('MOODLE_DBTYPE=mysqli')
      expect(output).toContain('MOODLE_DBHOST=db')
      expect(output).toContain('MOODLE_DBNAME=moodle')
      expect(output).toContain('MOODLE_DBUSER=moodle')
    })

    it('should handle Moodle 5.1 webroot override correctly', () => {
      const output = generator.generate(mockProject, mockVersion51)
      expect(output).toContain('a2enmod rewrite headers')
      expect(output).toContain('./config/apache.conf:/etc/apache2/sites-available/000-default.conf')

      const apacheConfig = generator.generateApacheConfig(mockVersion51)
      expect(apacheConfig).toContain('DocumentRoot /var/www/html/public')
      expect(apacheConfig).toContain('FallbackResource /r.php')
    })

    it('should not include FallbackResource for non-webroot versions', () => {
      const apacheConfig = generator.generateApacheConfig(mockVersion44)
      expect(apacheConfig).not.toContain('FallbackResource')
    })

    it('should handle Moodle 5.1 webroot in WWWROOT env vars', () => {
      const output = generator.generate(mockProject, mockVersion51)

      // WWWROOT should remain /var/www/html even for 5.1
      expect(output).toContain('MOODLE_DOCKER_WWWROOT=/var/www/html')
    })

    it('should generate password placeholder for MySQL', () => {
      const output = generator.generate(mockProject, mockVersion44)

      // Password is generated at runtime with moodle_dev_ prefix
      expect(output).toContain('MOODLE_DBPASSWORD=moodle_dev_')
      expect(output).toContain('MYSQL_PASSWORD=moodle_dev_')
      expect(output).toContain('MYSQL_ROOT_PASSWORD=moodle_dev_')
      expect(output).toContain('PMA_PASSWORD=moodle_dev_')
    })
  })

  describe('generateApacheConfig', () => {
    it('should set DocumentRoot to /var/www/html for non-webroot versions', () => {
      const config = generator.generateApacheConfig(mockVersion44)
      expect(config).toContain('DocumentRoot /var/www/html')
      expect(config).not.toContain('DocumentRoot /var/www/html/public')
    })

    it('should set DocumentRoot to /var/www/html/public for webroot versions', () => {
      const config = generator.generateApacheConfig(mockVersion51)
      expect(config).toContain('DocumentRoot /var/www/html/public')
    })

    it('should include security rewrite rules for all versions', () => {
      const config = generator.generateApacheConfig(mockVersion44)
      expect(config).toContain('RewriteEngine On')
      expect(config).toContain('(\\/vendor\\/)')
      expect(config).toContain('(\\/node_modules\\/)')
      expect(config).toContain('(composer\\.json)')
      expect(config).toContain('[L,R=404]')
    })

    it('should include FallbackResource to r.php for webroot versions', () => {
      const config = generator.generateApacheConfig(mockVersion51)
      expect(config).toContain('FallbackResource /r.php')
    })

    it('should not include FallbackResource for non-webroot versions', () => {
      const config = generator.generateApacheConfig(mockVersion44)
      expect(config).not.toContain('FallbackResource')
    })

    it('should include FallbackResource for router versions without webroot (e.g. 5.0, 4.5)', () => {
      const config = generator.generateApacheConfig(mockVersion50)
      expect(config).toContain('FallbackResource /r.php')
    })

    it('should keep DocumentRoot at /var/www/html for router versions without webroot', () => {
      const config = generator.generateApacheConfig(mockVersion50)
      expect(config).toContain('DocumentRoot /var/www/html')
      expect(config).not.toContain('DocumentRoot /var/www/html/public')
    })
    it('should listen on the host port inside the container when given one', () => {
      const config = generator.generateApacheConfig(mockVersion51, 8082)
      expect(config.startsWith('Listen 8082\n<VirtualHost *:80 *:8082>')).toBe(true)
    })

    it('should only use port 80 when no host port is given', () => {
      const config = generator.generateApacheConfig(mockVersion51)
      expect(config).not.toContain('Listen')
      expect(config.startsWith('<VirtualHost *:80>')).toBe(true)
    })

    it('should not add a second listener when the host port is 80', () => {
      const config = generator.generateApacheConfig(mockVersion51, 80)
      expect(config).not.toContain('Listen')
      expect(config.startsWith('<VirtualHost *:80>')).toBe(true)
    })
  })

  describe('generatePassword', () => {
    it('should generate different passwords each time', () => {
      const output1 = generator.generate(mockProject, mockVersion44)
      const output2 = generator.generate(mockProject, mockVersion44)

      // Extract the passwords from the output
      const pass1 = output1.match(/MYSQL_PASSWORD=(moodle_dev_[A-Za-z0-9]+)/)?.[1]
      const pass2 = output2.match(/MYSQL_PASSWORD=(moodle_dev_[A-Za-z0-9]+)/)?.[1]

      expect(pass1).toBeTruthy()
      expect(pass2).toBeTruthy()
      expect(pass1).not.toBe(pass2) // Random passwords should differ
    })

    it('should use moodle_dev_ prefix for password', () => {
      const output = generator.generate(mockProject, mockVersion44)

      // All password references should use the moodle_dev_ prefix
      expect(output).toContain('moodle_dev_')
    })
  })

  describe('Edge Cases', () => {
    it('should handle minimum port (1024)', () => {
      const project = { ...mockProject, port: 1024, phpMyAdminPort: 1025 }
      const output = generator.generate(project, mockVersion44)

      expect(output).toContain('"127.0.0.1:1025:80"') // phpMyAdmin port
    })

    it('should handle maximum port (65534)', () => {
      const project = { ...mockProject, port: 65534, phpMyAdminPort: 65535 }
      const output = generator.generate(project, mockVersion44)

      expect(output).toContain('"127.0.0.1:65535:80"') // phpMyAdmin port
    })

    it('should handle long project names in compose file', () => {
      const longName = 'A'.repeat(100)
      const project = { ...mockProject, name: longName }
      const output = generator.generate(project, mockVersion44)

      // Compose file should be generated without errors
      expect(output).toContain('services:')
    })

    it('should handle special characters in moodleVersion', () => {
      // Version with patch number
      const versionWithPatch = {
        ...mockVersion44,
        version: '4.4.1'
      }
      const output = generator.generate(mockProject, versionWithPatch)

      expect(output).toContain('moodlehq/moodle-php-apache')
    })
  })

  describe('bindPortsToLocalhost', () => {
    const legacyCompose = `services:
  moodle:
    ports:
      - "8080:80"
    volumes:
      - ./moodlecode:/var/www/html
  db:
    ports:
      - "3307:3306"
    environment:
      - MYSQL_DATABASE=moodle
  phpmyadmin:
    ports:
      - "8081:80"
`

    it('binds every published port without a host address to 127.0.0.1', () => {
      const { content, changed } = bindPortsToLocalhost(legacyCompose)

      expect(changed).toEqual(['8080:80', '3307:3306', '8081:80'])
      expect(content).toContain('      - "127.0.0.1:8080:80"')
      expect(content).toContain('      - "127.0.0.1:3307:3306"')
      expect(content).toContain('      - "127.0.0.1:8081:80"')
      expect(content).toContain('      - ./moodlecode:/var/www/html')
      expect(content).toContain('      - MYSQL_DATABASE=moodle')
    })

    it('changes nothing in a file that is already migrated', () => {
      const migrated = bindPortsToLocalhost(legacyCompose).content

      expect(bindPortsToLocalhost(migrated)).toEqual({ content: migrated, changed: [] })
    })

    it('keeps a port that names a host address', () => {
      const compose = '    ports:\n      - "0.0.0.0:8080:80"\n'

      expect(bindPortsToLocalhost(compose)).toEqual({ content: compose, changed: [] })
    })

    it('changes nothing in a newly generated file', () => {
      const output = generator.generate(mockProject, mockVersion44)

      expect(bindPortsToLocalhost(output).changed).toEqual([])
    })
  })
})
