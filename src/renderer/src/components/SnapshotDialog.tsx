import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { formatDateTime, formatSize } from '../lib/format'
import { errorText } from '../lib/error-text'
import type { Project, SnapshotInfo } from '../types'
import { Button } from './ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from './ui/dialog'

interface SnapshotDialogProps {
  project: Project
  /** False before the first start, or when the site's code is damaged */
  hasCode: boolean
  onTake: () => void
  onRestore: () => void
  onClose: () => void
}

type Step = 'overview' | 'replace' | 'restore' | 'delete'

const size = (bytes?: number): string => (bytes ? ` (${formatSize(bytes)})` : '')

function overviewText({ snapshot, needed }: SnapshotInfo): string {
  if (!snapshot) {
    return (
      'This site has no snapshot. A snapshot is a copy of the whole site that you can go back ' +
      'to, for example after you test an upgrade.'
    )
  }
  const saved =
    `This site has a snapshot of Moodle ${snapshot.release}, saved on ` +
    `${formatDateTime(snapshot.createdAt)}${size(snapshot.bytes)}.`
  if (needed) {
    return `${saved} The site needs it to recover. Select Retry on the project card.`
  }
  if (!snapshot.complete) {
    return (
      `${saved} It was saved by an older version of MoodleDocks, without the site's add-ons, so ` +
      "you can't restore it here."
    )
  }
  return saved
}

function confirmText(step: Step, snapshot: NonNullable<SnapshotInfo['snapshot']>): string {
  const saved = formatDateTime(snapshot.createdAt)
  switch (step) {
    case 'replace':
      return (
        `The new snapshot replaces the one from ${saved}. The site will be unavailable while it ` +
        'is saved.'
      )
    case 'restore':
      return (
        `This puts the whole site back to Moodle ${snapshot.release}, as it was on ${saved}. ` +
        'Everything that was added or changed since then will be lost, such as courses, users, ' +
        'files and add-ons.'
      )
    default:
      return (
        `Delete the snapshot from ${saved}${size(snapshot.bytes)}? You can't go back to it ` +
        "afterwards. The site itself doesn't change."
      )
  }
}

// The card mounts this dialog when the user opens it, so every opening reads the snapshot again.
export function SnapshotDialog({
  project,
  hasCode,
  onTake,
  onRestore,
  onClose
}: SnapshotDialogProps): React.JSX.Element {
  const [info, setInfo] = useState<SnapshotInfo>()
  const [error, setError] = useState<string>()
  const [step, setStep] = useState<Step>('overview')
  const [deleting, setDeleting] = useState(false)
  const [reads, setReads] = useState(0)

  useEffect(() => {
    let cancelled = false
    window.api.projects.getSnapshot(project.id).then(
      (found) => !cancelled && setInfo(found),
      (reason: unknown) =>
        !cancelled && setError(`Could not read the snapshot: ${errorText(reason)}`)
    )
    return (): void => {
      cancelled = true
    }
  }, [project.id, reads])

  const handleDelete = async (): Promise<void> => {
    setDeleting(true)
    setError(undefined)
    try {
      await window.api.projects.deleteSnapshot(project.id)
      setInfo(undefined)
      setReads((count) => count + 1)
    } catch (reason: unknown) {
      setError(`Could not delete the snapshot: ${errorText(reason)}`)
    }
    setDeleting(false)
    setStep('overview')
  }

  const snapshot = info?.snapshot
  // A site with an error may be half installed, and its snapshot would be too.
  const canTake = !!info && hasCode && !info.needed && project.status !== 'error'
  const waiting = deleting ? 'Deleting the snapshot…' : 'Looking for a snapshot…'

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Snapshot</DialogTitle>
          <DialogDescription>{project.name}</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 min-h-0 space-y-4 overflow-y-auto px-1">
          {(info || !error) && (
            <p
              role="status"
              className="flex items-center gap-3 text-sm text-ink [overflow-wrap:anywhere]"
            >
              {info && !deleting ? (
                step !== 'overview' && snapshot ? (
                  confirmText(step, snapshot)
                ) : (
                  overviewText(info)
                )
              ) : (
                <>
                  <RefreshCw
                    className="h-4 w-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                  {waiting}
                </>
              )}
            </p>
          )}
          {info && canTake && step === 'overview' && !deleting && (
            <p className="text-sm text-ink">
              {info.enoughSpace
                ? `Taking a snapshot saves the site's database, files and add-ons${size(info.newBytes)}. ` +
                  'The site will be unavailable while it is saved.'
                : `There is not enough free disk space for a new snapshot${size(info.newBytes)}.`}
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-danger [overflow-wrap:anywhere]">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          {step === 'overview' ? (
            <>
              {canTake && (
                <Button
                  onClick={() => (snapshot ? setStep('replace') : onTake())}
                  disabled={!info.enoughSpace}
                >
                  Take snapshot
                </Button>
              )}
              {snapshot && !info.needed && (
                <>
                  {snapshot.complete && (
                    <Button variant="outline" onClick={() => setStep('restore')}>
                      Restore
                    </Button>
                  )}
                  <Button variant="outline" onClick={() => setStep('delete')}>
                    Delete
                  </Button>
                </>
              )}
              <Button variant="outline" onClick={onClose}>
                Close
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" disabled={deleting} onClick={() => setStep('overview')}>
                Back
              </Button>
              {step === 'replace' && <Button onClick={onTake}>Replace snapshot</Button>}
              {step === 'restore' && (
                <Button variant="destructive" onClick={onRestore}>
                  Restore site
                </Button>
              )}
              {step === 'delete' && (
                <Button variant="destructive" disabled={deleting} onClick={handleDelete}>
                  Delete snapshot
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
