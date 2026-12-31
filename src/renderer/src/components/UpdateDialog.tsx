import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { formatDateTime, formatSize } from '../lib/format'
import { MAIN_NOTE, MAIN_VERSION } from '../lib/version-manager'
import type { Project, UpdateResult } from '../types'
import { Button } from './ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from './ui/dialog'

interface UpdateDialogProps {
  project: Project
  installedRelease?: string
  /** How an update ended. Without it, the dialog checks for updates. */
  outcome?: UpdateResult
  /** Without a version, the site goes to the latest point release of its own version. */
  onUpdate: (version?: string) => void
  onClose: () => void
}

const LISTED_FILES = 10

const snapshotText = (action: 'update' | 'upgrade', bytes?: number): string =>
  `The site will be unavailable during the ${action}. MoodleDocks saves a snapshot first ` +
  `${bytes ? `(${formatSize(bytes)}) ` : ''}and restores it if the ${action} fails.`

function FileList({ files }: { files: string[] }): React.JSX.Element {
  return (
    <ul className="font-mono text-xs text-ink-2 [overflow-wrap:anywhere]">
      {files.slice(0, LISTED_FILES).map((file) => (
        <li key={file}>{file}</li>
      ))}
      {files.length > LISTED_FILES && <li>and {files.length - LISTED_FILES} more</li>}
    </ul>
  )
}

function resultText(result: UpdateResult): string {
  switch (result.status) {
    case 'available':
      return (
        `Moodle ${result.latest} is available. This site is on ${result.installed}. ` +
        snapshotText('update', result.snapshotBytes)
      )
    case 'weekly':
      return (
        `This site is on ${result.installed}, a weekly build. ` +
        'MoodleDocks can only update sites on a point release.'
      )
    case 'edited':
      return (
        'Some Moodle core files in this site have been edited, so the update has stopped. ' +
        'Undo these changes and try again:'
      )
    case 'extra':
      return (
        "This site's git repository has files that are not part of Moodle, such as add-ons. The " +
        'update would remove them, so it has stopped. Take these files out of git and try again:'
      )
    case 'blocked':
      return (
        `Some files in this site are in the way of Moodle ${result.latest}, so the update has ` +
        'stopped. Move or delete these files and try again:'
      )
    case 'restored':
      return (
        `The update failed and the site was restored to ${result.installed}. ` +
        'Select View Logs for details.'
      )
    case 'not-started':
      return `Could not update the site. It is still on ${result.installed}. ${result.message}`
    case 'updated':
      return 'The site was updated.'
    case 'error':
      return 'The update failed. Select View Logs for details.'
    case 'current':
      if (result.branch === MAIN_VERSION) {
        // With a stable version on offer, there can be a newer build of main as well.
        return result.installed === result.latest
          ? `This site is on ${result.installed}, the latest build of main.`
          : `This site is on ${result.installed}.`
      }
      return `This site is on ${result.installed}, the latest ${result.branch} release.`
    case 'unreachable':
      return 'Could not reach GitHub. Check your internet connection and try again.'
    case 'no-docker':
      return 'Docker is not running. Start Docker and try again.'
    case 'failed':
      return `Could not check for updates: ${result.message}`
  }
}

// The card mounts this dialog when the user opens it, so every opening runs a new check.
export function UpdateDialog({
  project,
  installedRelease,
  outcome,
  onUpdate,
  onClose
}: UpdateDialogProps): React.JSX.Element {
  const [check, setCheck] = useState<UpdateResult>()
  const result = outcome ?? check
  const showsOutcome = outcome !== undefined
  // Only a fresh check offers versions; an outcome can be old by the time it is read.
  const upgrades = check?.status === 'current' && !showsOutcome ? check.upgrades : undefined
  const [chosen, setChosen] = useState<string>()
  const target =
    upgrades?.versions.find(({ version }) => version === chosen) ?? upgrades?.versions[0]
  const switchesToGit =
    upgrades?.switchesToGit || (result?.status === 'available' && result.switchesToGit)
  const replaces = result?.status === 'available' ? result.replaces : upgrades?.replaces
  const branch = /^\d+\.\d+/.exec(installedRelease ?? project.moodleVersion)?.[0] ?? ''

  useEffect(() => {
    if (showsOutcome) return
    let cancelled = false
    let running = true
    window.api.projects
      .checkForUpdate(project.id)
      .catch((error: unknown): UpdateResult => ({
        status: 'failed',
        message: error instanceof Error ? error.message : 'Unknown error'
      }))
      .then((found) => {
        running = false
        if (!cancelled) setCheck(found)
      })
    return (): void => {
      cancelled = true
      // An update runs its own check, which must not be cancelled when this dialog closes.
      if (running) void window.api.projects.cancelUpdateCheck(project.id)
    }
  }, [project.id, showsOutcome])

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Check for updates</DialogTitle>
          <DialogDescription>{project.name}</DialogDescription>
        </DialogHeader>
        {/* Scrolls in a small window, so the buttons stay in view */}
        <div className="-mx-1 min-h-0 space-y-4 overflow-y-auto px-1">
          <p
            role="status"
            className="flex items-center gap-3 text-sm text-ink [overflow-wrap:anywhere]"
          >
            {result ? (
              resultText(result) + (upgrades ? ' You can upgrade it to a newer version:' : '')
            ) : (
              <>
                <RefreshCw
                  className="h-4 w-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                  aria-hidden="true"
                />
                {project.moodleVersion === MAIN_VERSION
                  ? 'Checking for the latest build of main…'
                  : `Checking for the latest Moodle ${branch} release…`}
              </>
            )}
          </p>
          {upgrades && (
            <>
              <fieldset className="space-y-2">
                <legend className="sr-only">Newer versions</legend>
                {upgrades.versions.map(({ version, release, lts }) => (
                  <label key={version} className="flex items-center gap-3 text-sm text-ink">
                    <input
                      type="radio"
                      name="version"
                      className="h-4 w-4 accent-primary"
                      checked={version === target?.version}
                      onChange={() => setChosen(version)}
                    />
                    {version === MAIN_VERSION ? `Main: Moodle ${release}` : `Moodle ${release}`}
                    {lts && ' (LTS)'}
                  </label>
                ))}
              </fieldset>
              {target?.version === MAIN_VERSION && (
                <p className="text-sm text-ink">
                  {check?.status === 'current' && check.branch === MAIN_VERSION
                    ? 'If you install this build, the site can no longer move to the stable ' +
                      'versions in this list.'
                    : MAIN_NOTE}
                </p>
              )}
              <p className="text-sm text-ink">{snapshotText('upgrade', upgrades.snapshotBytes)}</p>
              {check?.status === 'current' &&
                check.branch.startsWith('4.') &&
                !target?.version.startsWith('4.') && (
                  <p className="text-sm text-ink">
                    Moodle 5.0 removed the Chat and Survey activities. The upgrade deletes these
                    activities and their data from your courses.
                  </p>
                )}
              {upgrades.addOns === undefined && (
                <p className="text-sm text-ink">
                  If you installed add-ons, check that they support the new version. They can stop
                  the upgrade.
                </p>
              )}
              {!!upgrades.addOns?.length && (
                <>
                  <p className="text-sm text-ink">
                    Check that these add-ons support the new version. They can stop the upgrade:
                  </p>
                  <FileList files={upgrades.addOns} />
                </>
              )}
            </>
          )}
          {replaces && (
            <p className="text-sm text-ink">
              The new snapshot replaces the one from {formatDateTime(replaces)}.
            </p>
          )}
          {upgrades?.updatesDocker && (
            <p className="text-sm text-ink">
              This site was created with an older version of MoodleDocks. The upgrade also updates
              its Docker settings.
            </p>
          )}
          {switchesToGit && (
            <p className="text-sm text-ink">
              This site was installed from a ZIP file. The {upgrades ? 'upgrade' : 'update'} also
              switches its code to git, and your files stay as they are.
            </p>
          )}
          {result && 'files' in result && <FileList files={result.files} />}
        </div>
        <DialogFooter>
          {result?.status === 'available' && (
            <Button onClick={() => onUpdate()}>Update to {result.latest}</Button>
          )}
          {target && (
            <Button onClick={() => onUpdate(target.version)}>Upgrade to {target.release}</Button>
          )}
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
