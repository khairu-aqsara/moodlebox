import log from 'electron-log'
import { readInstalledRelease } from './installed-release'
import { resolveLatestTag, runGitInContainer } from './git-service'

export type UpdateCheck =
  | { status: 'available' | 'current'; installed: string; latest: string; branch: string }
  | { status: 'no-docker' | 'unreachable' }
  | { status: 'failed'; message: string }

// "5.3", "5.3.1" or the weekly build "5.3.1+". Development versions ("6.0dev") don't match.
const STABLE_RELEASE = /^(\d+\.\d+)(?:\.(\d+))?\+?$/

/**
 * Compares the installed release with the latest tag of the same branch. A weekly build counts
 * as its point release, so 5.3.1+ is behind 5.3.2 and 5.3.2+ is not.
 */
export function compareReleases(
  installed: string,
  latestTag: string
): { latest: string; updateAvailable: boolean } {
  const installedPatch = Number(STABLE_RELEASE.exec(installed)?.[2] ?? 0)
  const latestPatch = Number(latestTag.slice(latestTag.lastIndexOf('.') + 1))
  return {
    // Moodle calls the first release "5.3", while its tag is v5.3.0.
    latest: latestTag.replace(/^v/, '').replace(/^(\d+\.\d+)\.0$/, '$1'),
    updateAvailable: latestPatch > installedPatch
  }
}

const CANCELLED = 'The check was cancelled.'

/** Long enough for a slow connection; a check normally takes a second or two. */
const CHECK_TIMEOUT_SECONDS = 60

type TagResolver = (projectPath: string, majorMinor: string, signal: AbortSignal) => Promise<string>

const resolveTagWithLimits: TagResolver = (projectPath, majorMinor, signal) =>
  resolveLatestTag(projectPath, majorMinor, (path, args, onOutput) =>
    runGitInContainer(path, args, onOutput, signal)
  )

// git starts every HTTPS failure with "unable to access", also certificate and server errors,
// so only the part that names a connection problem counts.
const NO_CONNECTION =
  /could not resolve (host|proxy)|failed to connect|couldn't connect|connection (timed out|refused|reset)|network is unreachable/i

interface RunningCheck {
  cancel: () => void
  done: Promise<UpdateCheck>
}
const runningChecks = new Map<string, RunningCheck>()

/** Stops a site's running check and waits until its container is gone. */
export async function cancelUpdateCheck(projectPath: string): Promise<void> {
  const check = runningChecks.get(projectPath)
  check?.cancel()
  await check?.done
}

/**
 * Looks up the latest point release for a site. It only reads: the site stays as it is.
 * A site has one check at a time, so a new check first stops the one before it.
 */
export async function checkForUpdate(
  projectPath: string,
  isDockerRunning: () => Promise<boolean>,
  resolveTag: TagResolver = resolveTagWithLimits
): Promise<UpdateCheck> {
  const previous = runningChecks.get(projectPath)
  previous?.cancel()
  const controller = new AbortController()
  const done = Promise.resolve(previous?.done).then(() =>
    runCheck(projectPath, isDockerRunning, resolveTag, controller.signal)
  )
  const check = { cancel: () => controller.abort(), done }
  runningChecks.set(projectPath, check)
  try {
    return await done
  } finally {
    if (runningChecks.get(projectPath) === check) runningChecks.delete(projectPath)
  }
}

async function runCheck(
  projectPath: string,
  isDockerRunning: () => Promise<boolean>,
  resolveTag: TagResolver,
  cancelled: AbortSignal
): Promise<UpdateCheck> {
  const timedOut = AbortSignal.timeout(CHECK_TIMEOUT_SECONDS * 1000)
  const signal = AbortSignal.any([cancelled, timedOut])
  try {
    const installed = (await readInstalledRelease(projectPath))?.release
    if (!installed) {
      return { status: 'failed', message: 'The installed Moodle release could not be read.' }
    }
    const branch = STABLE_RELEASE.exec(installed)?.[1]
    if (!branch) {
      return {
        status: 'failed',
        message: `Moodle ${installed} is a development version, which has no point releases.`
      }
    }
    if (!(await isDockerRunning())) return { status: 'no-docker' }
    if (cancelled.aborted) return { status: 'failed', message: CANCELLED }

    const { latest, updateAvailable } = compareReleases(
      installed,
      await resolveTag(projectPath, branch, signal)
    )
    return { status: updateAvailable ? 'available' : 'current', installed, latest, branch }
  } catch (error) {
    if (cancelled.aborted) return { status: 'failed', message: CANCELLED }
    const message = error instanceof Error ? error.message : String(error)
    log.warn(`Update check failed for ${projectPath}: ${message}`)
    if (timedOut.aborted) {
      return { status: 'failed', message: `No answer within ${CHECK_TIMEOUT_SECONDS} seconds.` }
    }
    if (NO_CONNECTION.test(message)) return { status: 'unreachable' }
    return { status: 'failed', message }
  }
}
