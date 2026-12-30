import { memo, useState, useCallback, useMemo, useEffect, useRef } from 'react'
import { Project } from '../types'
import {
  AlertTriangle,
  Camera,
  CircleArrowUp,
  Play,
  Square,
  Trash2,
  FolderOpen,
  ExternalLink,
  RefreshCw,
  Database,
  FileText,
  Info
} from 'lucide-react'
import { MAIN_VERSION } from '../lib/version-manager'
import { useProjectStore } from '../store/project-store'
import { errorText } from '../lib/error-text'
import { formatDate } from '../lib/format'
import { SnapshotDialog } from './SnapshotDialog'
import { UpdateDialog } from './UpdateDialog'
import { Button } from './ui/button'
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from './ui/tooltip'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from './ui/dialog'

interface ProjectCardProps {
  project: Project
}

// The tone decides the status chip: green for a running site, tangerine while work is
// under way, red for a failure. No decorative symbols: the word carries the state.
type StatusTone = 'live' | 'idle' | 'busy' | 'fault'

const STATUS_CONFIG: Record<Project['status'], { tone: StatusTone; text: string }> = {
  ready: { tone: 'live', text: 'Running' },
  stopped: { tone: 'idle', text: 'Stopped' },
  provisioning: { tone: 'busy', text: 'Provisioning' },
  installing: { tone: 'busy', text: 'Installing' },
  starting: { tone: 'busy', text: 'Starting' },
  waiting: { tone: 'busy', text: 'Waiting' },
  stopping: { tone: 'busy', text: 'Stopping' },
  updating: { tone: 'busy', text: 'Updating' },
  deleting: { tone: 'fault', text: 'Deleting' },
  error: { tone: 'fault', text: 'Error' }
}

// Short labels for the start steps that lifecycle-manager reports in progress.phase.
// Stopping and deleting send no phase, so the row falls back to the status text.
const STEP_LABEL: Record<string, string> = {
  resolve: 'Checking version',
  download: 'Downloading Moodle',
  pull: 'Pulling images',
  containers: 'Starting containers',
  database: 'Waiting for database',
  install: 'Installing Moodle',
  course: 'Restoring course',
  webserver: 'Starting web server',
  prepare: 'Preparing update',
  snapshot: 'Saving snapshot',
  code: 'Updating code',
  upgrade: 'Upgrading Moodle',
  restore: 'Restoring site'
}

const CHIP_TONE: Record<StatusTone, string> = {
  live: 'bg-green-soft text-green',
  idle: 'bg-paper-3 text-ink-2',
  busy: 'bg-signal-soft text-ink',
  fault: 'bg-danger-soft text-danger'
}

function formatBuildDate(buildDate: string): string {
  const [year, month, day] = buildDate.split('-').map(Number)
  return formatDate(year, month - 1, day)
}

const ProjectCardComponent = ({ project }: ProjectCardProps): React.JSX.Element => {
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [logsDialogOpen, setLogsDialogOpen] = useState(false)
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false)
  const [snapshotDialogOpen, setSnapshotDialogOpen] = useState(false)
  const updateSite = useProjectStore((state) => state.updateSite)
  const clearUpdateResult = useProjectStore((state) => state.clearUpdateResult)
  const nameRef = useRef<HTMLHeadingElement>(null)
  const [nameTooltipOpen, setNameTooltipOpen] = useState(false)
  const [logs, setLogs] = useState<string>('')
  const [logsLoading, setLogsLoading] = useState(false)
  // A failed start, stop or delete request. Failures inside the start itself arrive
  // as project.errorMessage instead.
  const [actionError, setActionError] = useState<string>()
  const startProject = useProjectStore((state) => state.startProject)
  const stopProject = useProjectStore((state) => state.stopProject)
  const deleteProject = useProjectStore((state) => state.deleteProject)
  const openFolder = useProjectStore((state) => state.openFolder)
  const openBrowser = useProjectStore((state) => state.openBrowser)

  const statusConfig = STATUS_CONFIG[project.status]

  const [installedRelease, setInstalledRelease] = useState<{
    release: string
    buildDate: string
  }>()

  // Re-read on every status change: the code appears on disk during the first start.
  useEffect(() => {
    let cancelled = false
    window.api.projects.getInstalledRelease(project.id).then((release) => {
      if (!cancelled) setInstalledRelease(release)
    })
    return (): void => {
      cancelled = true
    }
  }, [project.id, project.status])

  const versionText = installedRelease
    ? `${installedRelease.release} · built ${formatBuildDate(installedRelease.buildDate)}`
    : project.moodleVersion

  const lastUsedDate = useMemo(() => {
    if (!project.lastUsed) return null
    const used = new Date(project.lastUsed)
    return formatDate(used.getFullYear(), used.getMonth(), used.getDate())
  }, [project.lastUsed])

  const runAction = useCallback(async (action: string, run: () => Promise<void>): Promise<void> => {
    setActionError(undefined)
    try {
      await run()
    } catch (error: unknown) {
      setActionError(`Could not ${action}: ${errorText(error)}`)
    }
  }, [])

  const handleStart = useCallback((): void => {
    runAction('start the project', () => startProject(project.id))
  }, [runAction, startProject, project.id])

  const handleStop = useCallback(async (): Promise<void> => {
    await runAction('stop the project', () => stopProject(project.id))
  }, [runAction, stopProject, project.id])

  const handleDeleteConfirm = useCallback((): void => {
    setDeleteDialogOpen(false)
    runAction('delete the project', () => deleteProject(project.id))
  }, [runAction, deleteProject, project.id])

  const handleUpdate = useCallback(
    (version?: string): void => {
      setUpdateDialogOpen(false)
      runAction('update the project', () => updateSite(project.id, version))
    },
    [runAction, updateSite, project.id]
  )

  const handleTakeSnapshot = useCallback((): void => {
    setSnapshotDialogOpen(false)
    runAction('take a snapshot', () => window.api.projects.takeSnapshot(project.id))
  }, [runAction, project.id])

  const handleRestoreSnapshot = useCallback((): void => {
    setSnapshotDialogOpen(false)
    runAction('restore the snapshot', () => window.api.projects.restoreSnapshot(project.id))
  }, [runAction, project.id])

  const handleOpenFolder = useCallback((): void => {
    openFolder(project.id)
  }, [openFolder, project.id])

  const handleOpenBrowser = useCallback((): void => {
    openBrowser(project.port)
  }, [openBrowser, project.port])

  const handleOpenPhpMyAdmin = useCallback((): void => {
    window.open(`http://localhost:${project.phpMyAdminPort}`, '_blank')
  }, [project.phpMyAdminPort])

  const handleViewLogs = useCallback(async (): Promise<void> => {
    setLogsDialogOpen(true)
    setLogsLoading(true)
    try {
      const projectLogs = await window.api.projects.getLogs(project.id)
      setLogs(projectLogs)
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      setLogs(`Error loading logs: ${errorMessage}`)
    } finally {
      setLogsLoading(false)
    }
  }, [project.id])

  const isBusy = statusConfig.tone === 'busy' || project.status === 'deleting'
  const progressPercent =
    project.progress?.percentage !== undefined
      ? Math.round(Math.min(100, Math.max(0, project.progress.percentage)))
      : undefined
  const busyDetail = project.progress?.message || project.statusDetail || `${statusConfig.text}…`

  const stopButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button onClick={handleStop} size="icon" variant="outline" aria-label="Stop Project">
          <Square aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Stop Project</TooltipContent>
    </Tooltip>
  )

  return (
    <>
      <TooltipProvider delayDuration={300}>
        <div
          className="relative border-b border-rule py-6"
          role="article"
          aria-label={`Project ${project.name}, Moodle version ${versionText}, status ${statusConfig.text}`}
        >
          <span aria-live="polite" aria-atomic="true" className="sr-only">
            Project {project.name} is {statusConfig.text}
          </span>
          <div className="flex items-start justify-between gap-6">
            {/* Left: Project Info */}
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                {/* The full name shows only when the heading cuts it off */}
                <Tooltip
                  open={nameTooltipOpen}
                  onOpenChange={(open) => {
                    const heading = nameRef.current
                    setNameTooltipOpen(
                      open && !!heading && heading.scrollWidth > heading.clientWidth
                    )
                  }}
                >
                  <TooltipTrigger asChild>
                    <h3
                      ref={nameRef}
                      className="min-w-0 truncate font-display text-xl font-semibold leading-tight tracking-display"
                    >
                      {project.name}
                    </h3>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-sm [overflow-wrap:anywhere]">
                    {project.name}
                  </TooltipContent>
                </Tooltip>
                <span className="text-sm text-muted-foreground">
                  Moodle <span className="font-mono">{versionText}</span>
                </span>
                {project.moodleVersion === MAIN_VERSION && (
                  <span
                    title="Development version"
                    className="rounded-key bg-signal-soft px-2 py-0.5 text-xs font-medium text-ink"
                  >
                    Dev
                  </span>
                )}
              </div>

              <dl className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
                <div className="flex items-center gap-2">
                  {/* While busy, the label names the step; the chip states keep "Status" */}
                  <dt className={isBusy ? 'text-ink-2' : 'text-muted-foreground'}>
                    {isBusy
                      ? (STEP_LABEL[project.progress?.phase ?? ''] ?? statusConfig.text)
                      : 'Status'}
                  </dt>
                  {/* min-h-7 keeps the row height when the chip changes to the progress bar */}
                  <dd className="flex min-h-7 items-center gap-1">
                    {isBusy ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div
                            tabIndex={0}
                            role="progressbar"
                            aria-label={`${statusConfig.text}: ${busyDetail}`}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={progressPercent}
                            className="relative h-1.5 w-32 overflow-hidden rounded-key bg-paper-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
                          >
                            {progressPercent !== undefined ? (
                              <div
                                className="h-full w-full origin-left bg-signal transition-transform duration-short ease-out motion-reduce:transition-none"
                                style={{ transform: `scaleX(${progressPercent / 100})` }}
                              />
                            ) : (
                              <div className="absolute inset-y-0 left-0 w-2/5 rounded-key bg-signal animate-indeterminate motion-reduce:animate-none" />
                            )}
                          </div>
                        </TooltipTrigger>
                        <TooltipContent>{busyDetail}</TooltipContent>
                      </Tooltip>
                    ) : (
                      <>
                        <span
                          className={`rounded-key px-2 py-0.5 font-medium ${CHIP_TONE[statusConfig.tone]}`}
                        >
                          {statusConfig.text}
                        </span>
                        {(project.status === 'ready' ||
                          (project.status === 'error' && project.errorMessage)) && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                type="button"
                                aria-label={
                                  project.status === 'ready'
                                    ? 'Site address and login'
                                    : 'Error details'
                                }
                                className="inline-flex h-6 w-6 items-center justify-center rounded-key text-muted-foreground transition-colors duration-micro hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                              >
                                <Info className="h-4 w-4" aria-hidden="true" />
                              </button>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-sm px-3 py-2">
                              {project.status === 'ready' ? (
                                <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-1">
                                  <dt className="opacity-70">URL</dt>
                                  <dd className="font-mono">http://localhost:{project.port}</dd>
                                  <dt className="opacity-70">Login</dt>
                                  <dd className="font-mono">admin / admin</dd>
                                </dl>
                              ) : (
                                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                                  {project.errorMessage}
                                </p>
                              )}
                            </TooltipContent>
                          </Tooltip>
                        )}
                      </>
                    )}
                  </dd>
                </div>
                {lastUsedDate && (
                  <div className="flex items-center gap-2">
                    <dt className="text-muted-foreground">Last used</dt>
                    <dd className="font-mono text-ink-2">{lastUsedDate}</dd>
                  </div>
                )}
              </dl>

              {/* One line of the error stays visible; the info icon shows all of it */}
              {project.status === 'error' && project.errorMessage && (
                <p className="mt-2 flex items-start gap-2 text-sm text-danger">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="line-clamp-1 min-w-0">{project.errorMessage}</span>
                </p>
              )}
              {actionError && (
                <p role="alert" className="mt-2 flex items-start gap-2 text-sm text-danger">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {actionError}
                  </span>
                </p>
              )}
            </div>

            {/* Right: buttons that open or show something, then buttons that change the site.
                The second group keeps its width in every status, so the rows line up. */}
            <div className="flex shrink-0 items-center gap-2">
              {project.status === 'ready' && (
                <>
                  <Button onClick={handleOpenBrowser} variant="outline">
                    <ExternalLink aria-hidden="true" />
                    Open Moodle
                  </Button>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        onClick={handleOpenPhpMyAdmin}
                        size="icon"
                        variant="outline"
                        aria-label="Open phpMyAdmin"
                      >
                        <Database aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Open phpMyAdmin</TooltipContent>
                  </Tooltip>
                </>
              )}

              {/* Show the log button when containers are active, or to explain an error */}
              {project.status !== 'stopped' && project.status !== 'deleting' && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      onClick={handleViewLogs}
                      size="icon"
                      variant="outline"
                      aria-label="View Logs"
                    >
                      <FileText aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>View Logs</TooltipContent>
                </Tooltip>
              )}

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    onClick={handleOpenFolder}
                    size="icon"
                    variant="outline"
                    aria-label="Open Folder"
                    disabled={project.status === 'deleting'}
                  >
                    <FolderOpen aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Open Folder</TooltipContent>
              </Tooltip>

              <div className="mx-1 h-6 w-px bg-rule" aria-hidden="true" />

              {project.status === 'stopped' ? (
                <Button
                  onClick={handleStart}
                  variant="outline"
                  className="w-28"
                  aria-label={`Start project ${project.name}`}
                >
                  <Play aria-hidden="true" />
                  Start
                </Button>
              ) : project.status === 'ready' ? (
                <Button
                  onClick={handleStop}
                  variant="outline"
                  className="w-28"
                  aria-label={`Stop project ${project.name}`}
                >
                  <Square aria-hidden="true" />
                  Stop
                </Button>
              ) : project.status === 'error' ? (
                <>
                  {/* The containers can still be running after a failed start or stop */}
                  {stopButton}
                  <Button onClick={handleStart} variant="outline" className="w-28">
                    <RefreshCw aria-hidden="true" />
                    Retry
                  </Button>
                </>
              ) : (
                <Button
                  disabled
                  variant="outline"
                  className="w-28"
                  aria-busy="true"
                  aria-label={
                    ['stopping', 'deleting', 'updating'].includes(project.status)
                      ? `${statusConfig.text}…`
                      : 'Processing…'
                  }
                >
                  <RefreshCw
                    className="animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                </Button>
              )}

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    onClick={() => setUpdateDialogOpen(true)}
                    size="icon"
                    variant="outline"
                    aria-label="Check for updates"
                    disabled={
                      !installedRelease ||
                      (project.status !== 'ready' && project.status !== 'stopped')
                    }
                  >
                    <CircleArrowUp aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Check for updates</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    onClick={() => setSnapshotDialogOpen(true)}
                    size="icon"
                    variant="outline"
                    aria-label="Snapshot"
                    disabled={!['ready', 'stopped', 'error'].includes(project.status)}
                  >
                    <Camera aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Snapshot</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    onClick={() => setDeleteDialogOpen(true)}
                    size="icon"
                    variant="outline"
                    aria-label="Delete Project"
                    disabled={['deleting', 'stopping', 'updating'].includes(project.status)}
                    className="hover:text-danger"
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Delete Project</TooltipContent>
              </Tooltip>
            </div>
          </div>
        </div>
      </TooltipProvider>

      {(updateDialogOpen || project.updateResult) && (
        <UpdateDialog
          project={project}
          installedRelease={installedRelease?.release}
          outcome={project.updateResult}
          onUpdate={handleUpdate}
          onClose={() => {
            setUpdateDialogOpen(false)
            if (project.updateResult) void clearUpdateResult(project.id)
          }}
        />
      )}

      {snapshotDialogOpen && (
        <SnapshotDialog
          project={project}
          hasCode={!!installedRelease}
          onTake={handleTakeSnapshot}
          onRestore={handleRestoreSnapshot}
          onClose={() => setSnapshotDialogOpen(false)}
        />
      )}

      {/* Logs Dialog */}
      <Dialog open={logsDialogOpen} onOpenChange={setLogsDialogOpen}>
        <DialogContent className="max-w-3xl w-[90vw] h-[85vh] flex flex-col p-0">
          <DialogHeader className="px-6 pt-6 pb-4 flex-shrink-0">
            <DialogTitle>Logs - {project.name}</DialogTitle>
            <DialogDescription>
              The log of the last start, then the container logs, for troubleshooting
            </DialogDescription>
          </DialogHeader>
          <div className="flex-1 min-h-0 px-6 pb-4 overflow-hidden flex flex-col">
            {logsLoading ? (
              <div className="flex items-center justify-center p-12">
                <RefreshCw
                  className="h-5 w-5 animate-spin text-muted-foreground motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span className="ml-3 text-muted-foreground">Loading logs…</span>
              </div>
            ) : (
              <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-card bg-paper-3">
                <div className="absolute top-2 right-2 z-10">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      navigator.clipboard.writeText(logs || '')
                    }}
                  >
                    Copy
                  </Button>
                </div>
                <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-4 pr-24">
                  <pre className="whitespace-pre-wrap break-words font-mono text-sm leading-relaxed text-ink">
                    {logs || 'No logs available'}
                  </pre>
                </div>
              </div>
            )}
          </div>
          <DialogFooter className="flex-shrink-0 border-t border-rule px-6 pb-6 pt-4">
            <Button onClick={() => setLogsDialogOpen(false)}>Close</Button>
            <Button onClick={handleViewLogs} disabled={logsLoading} variant="outline">
              <RefreshCw
                className={logsLoading ? 'animate-spin motion-reduce:animate-none' : ''}
                aria-hidden="true"
              />
              Refresh
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Project</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete &quot;{project.name}&quot;? This action cannot be
              undone and will remove all project files.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteDialogOpen(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleDeleteConfirm}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

export const ProjectCard = memo(ProjectCardComponent)
