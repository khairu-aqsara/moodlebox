import { MAIN_VERSION } from '../constants'
import { Project } from '../types'
import type { AppSettings } from '../services/settings-service'

/**
 * Input validation utilities for IPC handlers
 * All validators throw errors on invalid input to prevent security issues
 */

/**
 * Validates project name (1-100 chars, alphanumeric + spaces/hyphens/underscores)
 */
export function validateProjectName(val: unknown): string {
  if (typeof val !== 'string' || val.length < 1 || val.length > 100) {
    throw new Error('Project name must be a string between 1-100 characters')
  }
  if (!/^[a-zA-Z0-9\s\-_]+$/.test(val)) {
    throw new Error(
      'Project name can only contain letters, numbers, spaces, hyphens, and underscores'
    )
  }
  return val
}

/**
 * Validates port number (1024-65535, non-reserved ports)
 */
export function validatePort(val: unknown): number {
  const port = Number(val)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Port must be an integer between 1024 and 65535')
  }
  return port
}

/**
 * Validates Moodle version format (x.y, e.g., "4.4", "5.1")
 */
export function validateMoodleVersion(val: unknown): string {
  if (val === MAIN_VERSION) return val
  if (typeof val !== 'string' || !/^\d+\.\d+(\.\d+)?$/.test(val)) {
    throw new Error('Moodle version must be in format "x.y" (e.g., "4.4", "5.1")')
  }
  return val
}

/**
 * Validates file path (max 500 characters)
 */
export function validatePath(val: unknown): string {
  if (typeof val !== 'string' || val.length > 500) {
    throw new Error('Path must be a string with max 500 characters')
  }
  return val
}

/**
 * Validates project ID (non-empty string)
 */
export function validateProjectId(val: unknown): string {
  if (typeof val !== 'string' || val.length === 0) {
    throw new Error('Project ID must be a non-empty string')
  }
  return val
}

/**
 * Type guard for Project-like objects
 */
function isProjectLike(obj: unknown): obj is Partial<Project> {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    !Array.isArray(obj) &&
    ('name' in obj || 'port' in obj || 'moodleVersion' in obj || 'path' in obj)
  )
}

/**
 * Validates complete project creation data
 */
export function validateProjectCreate(project: unknown): Omit<Project, 'id' | 'createdAt'> {
  if (!isProjectLike(project)) {
    throw new Error('Invalid project data: must be an object')
  }

  const p = project as Partial<Project>

  return {
    name: validateProjectName(p.name),
    port: validatePort(p.port),
    phpMyAdminPort: validatePort(p.phpMyAdminPort),
    moodleVersion: validateMoodleVersion(p.moodleVersion),
    path: validatePath(p.path),
    status: 'stopped'
  }
}

/**
 * Validates a settings update from the renderer.
 * Accepts only known keys with valid values and drops unknown keys.
 */
export function validateSettingsUpdate(val: unknown): Partial<AppSettings> {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) {
    throw new Error('Settings update must be an object')
  }
  const input = val as Record<string, unknown>
  const updates: Partial<AppSettings> = {}

  if ('theme' in input) {
    if (input.theme !== 'light' && input.theme !== 'dark') {
      throw new Error('Theme must be "light" or "dark"')
    }
    updates.theme = input.theme
  }
  if ('workspaceFolder' in input) {
    updates.workspaceFolder = validatePath(input.workspaceFolder)
  }
  if ('showDevelopmentVersions' in input) {
    if (typeof input.showDevelopmentVersions !== 'boolean') {
      throw new Error('Show development versions must be true or false')
    }
    updates.showDevelopmentVersions = input.showDevelopmentVersions
  }
  return updates
}

/**
 * Returns true when a URL may be opened in the system browser (http: and https: only)
 */
export function isAllowedExternalUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Returns true when a navigation target stays on the page the app loaded.
 * Only the hash may differ.
 */
export function isAppNavigation(targetUrl: string, appUrl: string): boolean {
  try {
    const target = new URL(targetUrl)
    const app = new URL(appUrl)
    target.hash = ''
    app.hash = ''
    return target.href === app.href
  } catch {
    return false
  }
}
