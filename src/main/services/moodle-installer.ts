import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import { join } from 'path'
import { MoodleVersion } from '../types'
import log from 'electron-log'
import { getAssetPath } from '../utils/asset-path'

/**
 * Long, because one step of a Moodle upgrade can work for minutes without any output. Only for
 * updates: a stopped command carries on in its container, and only an update then stops that.
 */
export const UPDATE_IDLE_TIMEOUT_MS = 30 * 60_000

/** A site that is set up for PHPUnit or Behat keeps those tools when it is updated. */
export async function composerInstallArgs(projectPath: string): Promise<string[]> {
  const file = join(projectPath, 'moodlecode', 'vendor', 'composer', 'installed.json')
  const hasTestTools = await fs.readFile(file, 'utf8').then(
    (text) => JSON.parse(text).dev === true,
    () => false
  )
  return [
    'composer',
    'install',
    '--no-interaction',
    '--prefer-dist',
    ...(hasTestTools ? [] : ['--no-dev']),
    '--classmap-authoritative'
  ]
}

export interface DockerExecOptions {
  container: string
  command: string[]
  cwd: string
  onStdout?: (data: string) => void
  onStderr?: (data: string) => void
  env?: Record<string, string>
  idleTimeoutMs?: number
}

/**
 * PHP run once after install, as the admin user, to leave the site ready for testing.
 *
 * 1. Apply default values to any admin settings that still have none. Settings pages
 *    that need the site:config capability (for example the email and manual
 *    authentication lock options) are missing from the admin tree when the CLI installer
 *    applies defaults, so on Moodle 5.1+ the admin was sent to the "New settings" page
 *    after every login.
 * 2. Enable the Moodle app through Moodle's own setting, so web services, the REST
 *    protocol and the mobile token capability are all switched on, exactly as when an
 *    admin clicks "Enable web services for mobile devices".
 * 3. Purge caches so the web server sees the new values straight away.
 */
export const FINALISE_SITE_PHP = [
  "define('CLI_SCRIPT', true);",
  "require('/var/www/html/config.php');",
  'require_once($CFG->libdir . "/adminlib.php");',
  '\\core\\session\\manager::set_user(get_admin());',
  'admin_apply_default_settings(admin_get_root(true, true), false);',
  "(new admin_setting_enablemobileservice('enablemobilewebservice', '', '', 0))->write_setting('1');",
  'purge_all_caches();',
  'echo "unset settings: " . (int) any_new_admin_settings(admin_get_root(true, true)) . PHP_EOL;'
].join(' ')

const INSTALL_CHECK_ATTEMPTS = 3
const INSTALL_CHECK_RETRY_DELAY_MS = 2000

/** Read the generated database password from the project's docker-compose.yml */
async function readDbPassword(projectPath: string): Promise<string> {
  const composeContent = await fs.readFile(join(projectPath, 'docker-compose.yml'), 'utf-8')
  const passwordMatch = composeContent.match(/MYSQL_PASSWORD[=:]\s*['"]?([^'"\s]+)['"]?/)
  return passwordMatch ? passwordMatch[1] : 'moodle'
}

export class MoodleInstaller {
  /**
   * Create initial config.php file from template
   */
  async createConfig(projectPath: string, port: number): Promise<void> {
    // Read config template
    const templatePath = getAssetPath('config.php')

    log.info(`Loading config template from: ${templatePath}`)

    let configContent = await fs.readFile(templatePath, 'utf-8')

    // Read docker-compose.yml to get the generated database password
    const dbPassword = await readDbPassword(projectPath)

    // Replace placeholders
    configContent = configContent.replace('http://localhost:8080', `http://localhost:${port}`)

    // Database settings - need to match docker-compose
    // IMPORTANT: Moodle runs in 'moodle' container, so it connects to MySQL using service name 'db'
    configContent = configContent.replace(
      /\$CFG->dbtype\s*=\s*'[^']+';/,
      "$CFG->dbtype    = 'mysqli';"
    )
    configContent = configContent.replace(/\$CFG->dbhost\s*=\s*'[^']+';/, "$CFG->dbhost    = 'db';") // Service name for inter-container communication
    configContent = configContent.replace(
      /\$CFG->dbuser\s*=\s*'[^']+';/,
      "$CFG->dbuser    = 'moodle';"
    )
    configContent = configContent.replace(
      /\$CFG->dbpass\s*=\s*'[^']+';/,
      `$CFG->dbpass    = '${dbPassword}';`
    )

    // Remove Redis session handling if present (we don't have Redis in docker-compose)
    configContent = configContent.replace(/\/\/ Session settings.*?\$CFG->pathtophp[^\n]*\n/s, '')

    // Write config.php to local moodlecode folder (which is mounted in container)
    const configPath = join(projectPath, 'moodlecode', 'config.php')
    await fs.writeFile(configPath, configContent)
  }

  /**
   * Install Composer in the container
   */
  async installComposer(projectPath: string, onLog?: (log: string) => void): Promise<void> {
    onLog?.('📦 Installing Composer...')

    // Install Composer using the official installer
    const installCommand = [
      'sh',
      '-c',
      'curl -sS --connect-timeout 30 --max-time 300 https://getcomposer.org/installer | php -- --install-dir=/usr/local/bin --filename=composer'
    ]

    return this.dockerExec({
      container: 'moodle',
      command: installCommand,
      cwd: projectPath,
      onStdout: onLog,
      onStderr: onLog
    })
  }

  /**
   * Run composer install (for Moodle 5.1+)
   */
  async runComposerInstall(
    projectPath: string,
    onLog?: (log: string) => void,
    idleTimeoutMs?: number
  ): Promise<void> {
    // First, install Composer if not already installed
    await this.installComposer(projectPath, onLog)

    onLog?.('📦 Running composer install...')

    return this.dockerExec({
      container: 'moodle',
      command: await composerInstallArgs(projectPath),
      idleTimeoutMs,
      cwd: projectPath,
      onStdout: onLog,
      onStderr: onLog
    })
  }

  /**
   * Clean up partial installation by dropping and recreating the database
   */
  async cleanDatabase(projectPath: string, onLog?: (log: string) => void): Promise<void> {
    onLog?.('🧹 Cleaning up partial installation...')

    // Get database password from docker-compose.yml
    const dbPassword = await readDbPassword(projectPath)

    // Drop and recreate the database using mysql command
    // IMPORTANT: We execute mysql INSIDE the db container (docker compose exec db mysql),
    // so we use 'localhost' because MySQL is running in the same container.
    // This is different from Moodle's config.php which uses 'db' (service name) because
    // Moodle runs in a different container and connects via Docker network.
    const dropCommand = [
      'mysql',
      '-h',
      'localhost', // MySQL is in the same container, so use localhost
      '-u',
      'root',
      '-e',
      "DROP DATABASE IF EXISTS moodle; CREATE DATABASE moodle CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; GRANT ALL ON moodle.* TO moodle@'%';"
    ]

    await this.dockerExec({
      container: 'db',
      command: dropCommand,
      cwd: projectPath,
      onStdout: onLog,
      onStderr: onLog,
      env: { MYSQL_PWD: dbPassword }
    })

    onLog?.('✓ Database cleaned')
  }

  /**
   * Fix permissions for moodledata
   */
  async fixPermissions(projectPath: string, onLog?: (log: string) => void): Promise<void> {
    onLog?.('🔒 Fixing permissions...')

    const command = [
      'sh',
      '-c',
      'chown -R www-data:www-data /var/www/moodledata && chmod -R 777 /var/www/moodledata'
    ]

    await this.dockerExec({
      container: 'moodle',
      command,
      cwd: projectPath,
      onStdout: onLog,
      onStderr: onLog
    })

    onLog?.('✓ Permissions fixed')
  }

  /**
   * Run Moodle CLI installation
   */
  async install(
    projectPath: string,
    projectName: string,
    port: number,
    version: MoodleVersion,
    onLog?: (log: string) => void
  ): Promise<void> {
    // First, clean up any partial installation
    await this.cleanDatabase(projectPath, onLog)

    // Fix permissions for moodledata
    await this.fixPermissions(projectPath, onLog)

    // Create config.php
    await this.createConfig(projectPath, port)

    // If composer is required, run composer install
    if (version.composer) {
      await this.runComposerInstall(projectPath, onLog)
    }

    // Then run database installation with increased PHP timeouts
    const command = [
      'php',
      '-d',
      'max_execution_time=0', // No execution time limit
      '-d',
      'memory_limit=2048M', // More memory
      '-d',
      'default_socket_timeout=7200', // Socket timeout 2 hours
      'admin/cli/install_database.php',
      '--lang=en',
      '--adminuser=admin',
      '--adminpass=admin',
      '--adminemail=admin@example.com',
      '--agree-license',
      `--fullname=${projectName}`,
      `--shortname=moodle`
    ]

    onLog?.('⏳ Running Moodle installation (this may take 5-10 minutes for FULLTEXT indexes)...')

    await this.dockerExec({
      container: 'moodle',
      command,
      cwd: projectPath,
      onStdout: onLog,
      onStderr: onLog
    })

    // Set sensible defaults to suppress admin notification prompts
    await this.configureDefaults(projectPath, onLog)
  }

  /**
   * Upgrade the database to the version of the code
   */
  async upgrade(
    projectPath: string,
    onLog?: (log: string) => void,
    allowUnstable = false
  ): Promise<void> {
    const run = (script: string, ...args: string[]): Promise<void> =>
      this.dockerExec({
        container: 'moodle',
        command: [
          'php',
          '-d',
          'max_execution_time=0',
          '-d',
          'memory_limit=2048M',
          `admin/cli/${script}`,
          ...args
        ],
        idleTimeoutMs: UPDATE_IDLE_TIMEOUT_MS,
        cwd: projectPath,
        onStdout: onLog,
        onStderr: onLog
      })

    onLog?.('⏳ Upgrading Moodle...')
    // Without this option, Moodle refuses to upgrade to a development version.
    const unstable = allowUnstable ? ['--allow-unstable'] : []
    await run('upgrade.php', '--non-interactive', ...unstable)
    await run('purge_caches.php')
  }

  /**
   * Set post-install config defaults via Moodle CLI
   */
  async configureDefaults(projectPath: string, onLog?: (log: string) => void): Promise<void> {
    onLog?.('⚙️  Applying default configuration...')

    // Moodle's password policy stays on (its default). It only applies when a password is
    // set or changed, so the admin/admin login created during install keeps working.
    const settings = [['noreplyaddress', 'noreply@localhost']]

    for (const [name, value] of settings) {
      await this.dockerExec({
        container: 'moodle',
        command: ['php', 'admin/cli/cfg.php', `--name=${name}`, `--set=${value}`],
        cwd: projectPath,
        onStdout: onLog,
        onStderr: onLog
      })
    }

    onLog?.('📱 Applying remaining defaults and enabling the Moodle app...')
    await this.dockerExec({
      container: 'moodle',
      command: ['php', '-r', FINALISE_SITE_PHP],
      cwd: projectPath,
      onStdout: onLog,
      onStderr: onLog
    })

    onLog?.('✓ Default configuration applied')
  }

  /**
   * Restore sample course from backup
   */
  async restoreCourse(projectPath: string, courseBackupPath: string): Promise<void> {
    // Copy course backup to moodledata
    const moodledataPath = join(projectPath, 'moodledata')
    const tempBackupPath = join(moodledataPath, 'temp', 'backup')
    await fs.mkdir(tempBackupPath, { recursive: true })

    const backupFileName = 'sample_course.mbz'
    const targetPath = join(tempBackupPath, backupFileName)

    // Copy the backup file to moodledata
    await fs.copyFile(courseBackupPath, targetPath)

    // Run Moodle CLI to restore the course
    const command = [
      'php',
      'admin/cli/restore_backup.php',
      `--file=/var/www/moodledata/temp/backup/${backupFileName}`,
      '--categoryid=1'
    ]

    return this.dockerExec({
      container: 'moodle',
      command,
      cwd: projectPath
    })
  }

  /**
   * Check if Moodle is installed by checking if database tables exist
   * This must be called AFTER containers are up and running.
   *
   * Resolves true when mdl_config exists and false when the query works but finds
   * no table. Throws when the query keeps failing, because the caller reinstalls on
   * false and the install drops the database.
   */
  async isInstalled(projectPath: string): Promise<boolean> {
    const dbPassword = await readDbPassword(projectPath)

    let lastError: Error | undefined
    for (let attempt = 1; attempt <= INSTALL_CHECK_ATTEMPTS; attempt++) {
      try {
        return await this.queryInstalled(projectPath, dbPassword)
      } catch (err) {
        lastError = err as Error
        log.warn(
          `isInstalled check failed (attempt ${attempt}/${INSTALL_CHECK_ATTEMPTS}): ${lastError.message}`
        )
        if (attempt < INSTALL_CHECK_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, INSTALL_CHECK_RETRY_DELAY_MS))
        }
      }
    }
    throw new Error(
      `Could not check whether Moodle is installed, so the start stopped to protect the database: ${lastError?.message}`
    )
  }

  /**
   * Run SHOW TABLES for mdl_config once. Rejects when the query does not run.
   */
  private queryInstalled(projectPath: string, dbPassword: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
      // IMPORTANT: We execute mysql INSIDE the db container (docker compose exec db mysql),
      // so we use 'localhost' because MySQL is running in the same container.
      // This is different from Moodle's config.php which uses 'db' (service name) because
      // Moodle runs in a different container and connects via Docker network.
      // Using localhost is more reliable cross-platform (especially on Windows).
      // Use SHOW TABLES instead of SELECT to avoid errors when table doesn't exist
      // This query returns empty result set instead of error if table doesn't exist
      const args = [
        'compose',
        'exec',
        '-T',
        '-e',
        `MYSQL_PWD=${dbPassword}`,
        'db',
        'mysql',
        '-h',
        'localhost', // MySQL is in the same container, so use localhost
        '-u',
        'moodle',
        'moodle',
        '-e',
        "SHOW TABLES LIKE 'mdl_config';"
      ]

      const proc = spawn('docker', args, {
        cwd: projectPath,
        windowsHide: true,
        env: { ...process.env, MYSQL_PWD: dbPassword } // Also set in env for cross-platform compatibility
      })

      let output = ''
      let errorOutput = ''

      proc.stdout?.on('data', (data) => {
        output += data.toString()
      })

      proc.stderr?.on('data', (data) => {
        errorOutput += data.toString()
      })

      proc.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`mysql exited with code ${code}: ${errorOutput.trim()}`))
          return
        }
        // SHOW TABLES returns an empty result (no error) when the table does not exist
        if (output.includes('mdl_config')) {
          log.debug('Moodle is already installed (mdl_config table exists)')
          resolve(true)
        } else {
          log.debug('Moodle not installed yet (mdl_config table does not exist)')
          resolve(false)
        }
      })

      proc.on('error', reject)
    })
  }

  /**
   * Execute command in Docker container
   */
  private dockerExec(options: DockerExecOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      const args = [
        'compose',
        'exec',
        '-T', // Disable TTY
        ...(options.env
          ? Object.entries(options.env).flatMap(([k, v]) => ['-e', `${k}=${v}`])
          : []),
        options.container,
        ...options.command
      ]

      // Merge environment variables for cross-platform compatibility
      // On Windows, environment variables need to be properly passed
      const env = {
        ...process.env,
        ...(options.env || {})
      }

      const proc = spawn('docker', args, {
        cwd: options.cwd,
        windowsHide: true,
        env,
        shell: false // Explicitly disable shell to avoid Windows path issues
      })

      let stdout = ''
      let stderr = ''

      let timedOut = false
      let timer: NodeJS.Timeout | undefined
      const restartTimer = (): void => {
        clearTimeout(timer)
        if (!options.idleTimeoutMs) return
        timer = setTimeout(() => {
          timedOut = true
          proc.kill()
        }, options.idleTimeoutMs)
      }
      restartTimer()

      proc.stdout?.on('data', (data) => {
        restartTimer()
        const output = data.toString()
        stdout += output
        if (options.onStdout) {
          options.onStdout(output)
        }
      })

      proc.stderr?.on('data', (data) => {
        restartTimer()
        const output = data.toString()
        stderr += output
        if (options.onStderr) {
          options.onStderr(output)
        }
      })

      proc.on('close', (code) => {
        clearTimeout(timer)
        if (timedOut) {
          reject(new Error('The command was stopped, because it had no output for a long time'))
        } else if (code === 0) {
          resolve()
        } else {
          const errorMsg = stderr || stdout || `Command exited with code ${code}`
          reject(new Error(`Docker exec failed: ${errorMsg}`))
        }
      })

      proc.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
  }
}
