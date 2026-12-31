/**
 * Application-wide constants
 * Centralized configuration values to improve maintainability
 */

// Docker-related constants
export const DOCKER = {
  STATUS_CACHE_TTL_MS: 5000, // Cache Docker status for 5 seconds
  HEALTH_CHECK_TIMEOUT_MS: 120000, // 2 minutes timeout for health checks
  DATABASE_UPGRADE_TIMEOUT_MS: 3600000, // 1 hour for a newer MySQL to upgrade its data
  INFO_TIMEOUT_MS: 10000, // 10 seconds timeout for `docker info`
  COMPOSE_COMMAND_TIMEOUT_MS: 300000 // Stop a compose command after 5 minutes with no output
}

/** Moodle's development branch, which is also a version in versions.json */
export const MAIN_VERSION = 'main'

// File in moodledata that the app writes once Moodle is installed and set up.
// The cron container waits for it, so cron.php does not run during the installation.
export const CRON_READY_MARKER = '.moodledocks-ready'

// Project state sync constants
export const PROJECT_SYNC = {
  DEBOUNCE_MS: 1000, // Debounce sync by 1 second
  COOLDOWN_MS: 5000 // Minimum time between syncs (5 seconds)
}

// Port validation constants
export const PORTS = {
  MIN_PORT: 1024, // Minimum port (below 1024 requires root)
  MAX_PORT: 65535, // Maximum port
  DB_PORT_MIN: 10000, // Minimum database port
  DB_PORT_MAX: 60000, // Maximum database port
  RESERVED_PORTS: [
    3306, // MySQL default
    5432, // PostgreSQL default
    27017, // MongoDB default
    6379, // Redis default
    8080, // Common HTTP alternative
    8443, // HTTPS alternative
    9000, // Common development port
    3000, // Common development port
    5000, // Common development port
    8000, // Common development port
    8888 // Common development port
  ]
}

// HTTP wait constants
export const HTTP_WAIT = {
  TIMEOUT_MS: 60000, // 60 seconds timeout for HTTP checks
  RETRY_INTERVAL_MS: 2000 // Wait 2 seconds between retries
}

// Window constants
export const WINDOW = {
  DEFAULT_WIDTH: 1000,
  DEFAULT_HEIGHT: 700,
  MIN_WIDTH: 800,
  MIN_HEIGHT: 600
}
