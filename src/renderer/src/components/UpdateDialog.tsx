import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { Project, UpdateCheck } from '../types'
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
  onClose: () => void
}

function resultText(result: UpdateCheck): string {
  switch (result.status) {
    case 'available':
      return `Moodle ${result.latest} is available. This site is on ${result.installed}.`
    case 'current':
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
  onClose
}: UpdateDialogProps): React.JSX.Element {
  const [result, setResult] = useState<UpdateCheck>()
  const branch = /^\d+\.\d+/.exec(installedRelease ?? project.moodleVersion)?.[0] ?? ''

  useEffect(() => {
    let cancelled = false
    window.api.projects
      .checkForUpdate(project.id)
      .catch((error: unknown): UpdateCheck => ({
        status: 'failed',
        message: error instanceof Error ? error.message : 'Unknown error'
      }))
      .then((check) => {
        if (!cancelled) setResult(check)
      })
    return (): void => {
      cancelled = true
      void window.api.projects.cancelUpdateCheck(project.id)
    }
  }, [project.id])

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Check for updates</DialogTitle>
          <DialogDescription>{project.name}</DialogDescription>
        </DialogHeader>
        <p
          role="status"
          className="flex items-center gap-3 text-sm text-ink [overflow-wrap:anywhere]"
        >
          {result ? (
            resultText(result)
          ) : (
            <>
              <RefreshCw
                className="h-4 w-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                aria-hidden="true"
              />
              Checking for the latest Moodle {branch} release…
            </>
          )}
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
