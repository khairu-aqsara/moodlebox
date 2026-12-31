import { useState, useEffect } from 'react'
import { z } from 'zod'
import { MAIN_NOTE, versionManager } from '../lib/version-manager'
import { useProjectStore } from '../store/project-store'
import { useSettingsStore } from '../store/settings-store'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from './ui/dialog'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

// Find the lowest port >= startFrom that isn't in the used set
function findNextAvailablePort(usedPorts: Set<number>, startFrom: number): number {
  let candidate = startFrom
  while (usedPorts.has(candidate)) {
    candidate++
  }
  return candidate
}

// Helper function to join paths cross-platform (renderer-safe)
// Preserves absolute paths (leading / on Unix, drive letter on Windows)
function joinPath(...parts: string[]): string {
  if (parts.length === 0) return ''

  const filtered = parts.filter(Boolean)
  if (filtered.length === 0) return ''

  // Check if first part is an absolute path
  const firstPart = filtered[0]
  const isAbsolute =
    firstPart.startsWith('/') || /^[a-zA-Z]:/.test(firstPart) || firstPart.startsWith('\\\\')

  // If absolute, preserve the leading character(s)
  if (isAbsolute) {
    const rest = filtered.slice(1).map((part) => part.replace(/^\/+|\/+$/g, ''))
    const joined = [firstPart.replace(/\/+$/, ''), ...rest].join('/').replace(/\/+/g, '/')
    return joined
  }

  // Relative path - join normally
  return filtered
    .map((part, i) => {
      if (i === 0) {
        return part.replace(/\/+$/, '')
      }
      return part.replace(/^\/+|\/+$/g, '')
    })
    .join('/')
    .replace(/\/+/g, '/')
}

interface NewProjectModalProps {
  onClose: () => void
}

// Validation schema for project creation
const projectSchema = z
  .object({
    name: z
      .string()
      .min(1, 'Project name is required')
      .max(100, 'Project name must be 100 characters or less')
      .regex(
        /^[a-zA-Z0-9\s\-_]+$/,
        'Project name can only contain letters, numbers, spaces, hyphens, and underscores'
      )
      .refine(
        (val) => !val.startsWith(' ') && !val.endsWith(' '),
        'Project name cannot start or end with spaces'
      ),
    port: z
      .number()
      .int('Port must be an integer')
      .min(1024, 'Port must be 1024 or higher (ports below 1024 require root privileges)')
      .max(65535, 'Port must be 65535 or lower'),
    phpMyAdminPort: z
      .number()
      .int('Port must be an integer')
      .min(1024, 'Port must be 1024 or higher (ports below 1024 require root privileges)')
      .max(65535, 'Port must be 65535 or lower'),
    moodleVersion: z.string().min(1, 'Moodle version is required')
  })
  .refine((data) => data.port !== data.phpMyAdminPort, {
    message: 'phpMyAdmin port must be different from Moodle port',
    path: ['phpMyAdminPort']
  })

export function NewProjectModal({ onClose }: NewProjectModalProps): React.JSX.Element {
  const [projectName, setProjectName] = useState('')
  const [selectedVersion, setSelectedVersion] = useState('')
  const [port, setPort] = useState(() => {
    const { projects } = useProjectStore.getState()
    const used = new Set(projects.flatMap((p) => [p.port, p.phpMyAdminPort]))
    return String(findNextAvailablePort(used, 8080))
  })
  const [phpMyAdminPort, setPhpMyAdminPort] = useState(() => {
    const { projects } = useProjectStore.getState()
    const used = new Set(projects.flatMap((p) => [p.port, p.phpMyAdminPort]))
    const moodlePort = findNextAvailablePort(used, 8080)
    used.add(moodlePort)
    return String(findNextAvailablePort(used, moodlePort + 1))
  })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const addProject = useProjectStore((state) => state.addProject)
  const loadSettings = useSettingsStore((state) => state.loadSettings)

  // Ensure settings are loaded when modal opens
  useEffect(() => {
    loadSettings()
  }, [loadSettings])

  const existingProjects = useProjectStore((state) => state.projects)
  const usedPorts = new Set(existingProjects.flatMap((p) => [p.port, p.phpMyAdminPort]))

  const showDevelopmentVersions = useSettingsStore((state) => state.showDevelopmentVersions)
  const versions = versionManager.getSelectableVersions(showDevelopmentVersions)
  const selectedVersionData = selectedVersion
    ? versionManager.getVersionByNumber(selectedVersion)
    : null

  const handleCreate = async (): Promise<void> => {
    // Ensure settings are loaded before creating project
    await loadSettings()
    const currentWorkspaceFolder = useSettingsStore.getState().workspaceFolder

    if (!currentWorkspaceFolder || currentWorkspaceFolder.trim() === '') {
      setErrors({ general: 'Workspace folder is not configured. Please set it in settings.' })
      return
    }

    // Validate input
    const validationResult = projectSchema.safeParse({
      name: projectName.trim(),
      port: parseInt(port, 10),
      phpMyAdminPort: parseInt(phpMyAdminPort, 10),
      moodleVersion: selectedVersion
    })

    if (!validationResult.success) {
      const fieldErrors: Record<string, string> = {}
      validationResult.error.issues.forEach((err) => {
        if (err.path[0]) {
          fieldErrors[err.path[0] as string] = err.message
        }
      })
      setErrors(fieldErrors)
      return
    }

    // Check if port is a valid number
    const portNum = parseInt(port, 10)
    if (isNaN(portNum)) {
      setErrors({ port: 'Port must be a valid number' })
      return
    }

    setErrors({})

    const projectSlug = projectName.toLowerCase().replace(/\s+/g, '-')

    try {
      // Use proper path joining instead of string concatenation
      const projectPath = joinPath(currentWorkspaceFolder, projectSlug)

      await addProject({
        name: projectName.trim(),
        moodleVersion: selectedVersion,
        port: portNum,
        phpMyAdminPort: parseInt(phpMyAdminPort, 10),
        status: 'stopped',
        path: projectPath
      })
      onClose()
    } catch (error: unknown) {
      // Handle errors from IPC (e.g., port conflicts, duplicate names, etc.)
      const errorMessage = error instanceof Error ? error.message : 'Failed to create project'

      // Try to extract field-specific errors (e.g., port conflicts)
      if (errorMessage.includes('Port') && errorMessage.includes('already in use')) {
        setErrors({ port: errorMessage })
      } else if (errorMessage.includes('already exists')) {
        setErrors({ name: errorMessage })
      } else {
        setErrors({ general: errorMessage })
      }
    }
  }

  // Handle Escape key to close modal
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [onClose])

  return (
    <Dialog open={true} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Create New Project</DialogTitle>
          <DialogDescription>
            Set up a new Moodle development environment
            <span className="mt-1 block text-xs text-muted-foreground">Press Escape to cancel</span>
          </DialogDescription>
        </DialogHeader>

        {/* auto-rows-max: rows keep their full height when the dialog is short and the form scrolls. */}
        <div className="custom-scrollbar -mr-2 grid auto-rows-max gap-4 overflow-y-auto py-4 pr-2">
          {errors.general && (
            <div className="rounded-card bg-danger-soft p-3 text-sm font-medium text-danger">
              {errors.general}
            </div>
          )}

          <div className="grid gap-2">
            <Label htmlFor="name">Project Name</Label>
            <Input
              id="name"
              placeholder="My Moodle Site"
              value={projectName}
              onChange={(e) => {
                setProjectName(e.target.value)
                if (errors.name) setErrors({ ...errors, name: '' })
              }}
              aria-invalid={!!errors.name}
              aria-describedby={errors.name ? 'name-error' : 'name-help'}
            />
            {errors.name && (
              <p id="name-error" className="text-xs font-medium text-danger" role="alert">
                {errors.name}
              </p>
            )}
            <p id="name-help" className="text-xs text-muted-foreground">
              Only letters, numbers, spaces, hyphens, and underscores are allowed
            </p>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="version">Moodle Version</Label>
            <Select
              value={selectedVersion}
              onValueChange={(value) => {
                setSelectedVersion(value)
                if (errors.moodleVersion) setErrors({ ...errors, moodleVersion: '' })
              }}
            >
              <SelectTrigger
                id="version"
                aria-invalid={!!errors.moodleVersion}
                aria-describedby={errors.moodleVersion ? 'version-error' : undefined}
              >
                <SelectValue placeholder="Select a version" />
              </SelectTrigger>
              <SelectContent role="listbox">
                {versions.map((version) => (
                  <SelectItem key={version.version} value={version.version} role="option">
                    Moodle {version.version} ({version.type.toUpperCase()}) - PHP{' '}
                    {version.requirements.php}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.moodleVersion && (
              <p id="version-error" className="text-xs font-medium text-danger" role="alert">
                {errors.moodleVersion}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              {selectedVersionData?.type === 'development'
                ? `${MAIN_NOTE} The first start installs the newest build.`
                : 'Always installs the latest patch release, fetched from GitHub on first start.'}
            </p>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="port">Moodle Port</Label>
            <Input
              id="port"
              type="number"
              value={port}
              onChange={(e) => {
                setPort(e.target.value)
                // Auto-update phpMyAdmin port to be port + 1
                const newPort = parseInt(e.target.value, 10)
                if (!isNaN(newPort) && newPort >= 1024 && newPort < 65535) {
                  const usedForPhp = new Set([...usedPorts, newPort])
                  setPhpMyAdminPort(String(findNextAvailablePort(usedForPhp, newPort + 1)))
                }
                if (errors.port) setErrors({ ...errors, port: '' })
              }}
              className="font-mono"
              min={1024}
              max={65535}
              aria-invalid={!!errors.port}
              aria-describedby={errors.port ? 'port-error' : 'port-help'}
            />
            {errors.port && (
              <p id="port-error" className="text-xs font-medium text-danger" role="alert">
                {errors.port}
              </p>
            )}
            <p id="port-help" className="text-xs text-muted-foreground">
              Your Moodle site will be available at http://localhost:{port || '8080'}
            </p>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="phpMyAdminPort">phpMyAdmin Port</Label>
            <Input
              id="phpMyAdminPort"
              type="number"
              value={phpMyAdminPort}
              onChange={(e) => {
                setPhpMyAdminPort(e.target.value)
                if (errors.phpMyAdminPort) setErrors({ ...errors, phpMyAdminPort: '' })
              }}
              className="font-mono"
              min={1024}
              max={65535}
              aria-invalid={!!errors.phpMyAdminPort}
              aria-describedby={
                errors.phpMyAdminPort ? 'phpmyadmin-port-error' : 'phpmyadmin-port-help'
              }
            />
            {errors.phpMyAdminPort && (
              <p
                id="phpmyadmin-port-error"
                className="text-xs font-medium text-danger"
                role="alert"
              >
                {errors.phpMyAdminPort}
              </p>
            )}
            <p id="phpmyadmin-port-help" className="text-xs text-muted-foreground">
              phpMyAdmin will be available at http://localhost:{phpMyAdminPort || '8081'}
            </p>
          </div>

          {selectedVersionData && (
            <div className="overflow-hidden rounded-card ring-1 ring-rule dark:ring-ink">
              <table className="w-full bg-sheet text-sm dark:notebook">
                <caption className="sr-only">Auto-configured settings</caption>
                <thead className="bg-head text-xs text-head-ink">
                  <tr>
                    <th scope="col" className="w-2/5 px-3 py-2 text-left font-medium">
                      Configured
                    </th>
                    <th scope="col" className="px-3 py-2 text-left font-medium">
                      Value
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    ['PHP', selectedVersionData.requirements.php],
                    ['MySQL', selectedVersionData.requirements.mysql],
                    [
                      'Moodle',
                      `${selectedVersionData.version} (${selectedVersionData.type.toUpperCase()})`
                    ],
                    ['Moodle URL', `http://localhost:${port || '8080'}`],
                    ['phpMyAdmin URL', `http://localhost:${phpMyAdminPort || '8081'}`]
                  ].map(([label, value]) => (
                    <tr key={label} className="border-t border-rule first:border-t-0">
                      <th
                        scope="row"
                        className="px-3 py-2 text-left font-normal text-muted-foreground"
                      >
                        {label}
                      </th>
                      <td className="px-3 py-2 font-mono text-ink [overflow-wrap:anywhere]">
                        {value}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={handleCreate} disabled={!projectName || !selectedVersion}>
            Create Project
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
