import { promises as fs } from 'fs'
import { join } from 'path'
import log from 'electron-log'
import { CRON_READY_MARKER } from '../constants'
import type { SnapshotMeta } from './snapshot'
import { tagFor } from './git-update'

export type UpdateOutcome =
  | { status: 'updated' }
  | { status: 'edited'; files: string[] }
  | { status: 'extra'; files: string[] }
  | { status: 'blocked'; latest: string; files: string[] }
  | { status: 'not-started'; installed: string; message: string }
  | { status: 'restored'; installed: string }

export interface UpdateRequest {
  path: string
  from: string
  to: string
  composer: boolean
  wasRunning: boolean
  /** To another version, such as 4.5 to 5.1, which can need other images */
  newVersion?: boolean
  /** To a version that serves its code from public/, from one that doesn't */
  newLayout?: boolean
  onStep: (phase: string, message: string) => void
  onLog: (line: string) => void
}

/** What an update does to one site, so the order and the recovery can be tested without Docker. */
export interface UpdateSteps {
  checkFolders: () => Promise<void>
  isGitSite: () => Promise<boolean>
  /** Stops commands that a closed app left behind */
  stopHelpers: () => Promise<void>
  clearGitLock: () => Promise<void>
  switchToGit: (tag: string) => Promise<void>
  ensureTag: (tag: string) => Promise<void>
  editedFiles: (tag: string) => Promise<string[]>
  extraFiles: (tag: string) => Promise<string[]>
  blockingFiles: (fromTag: string, toTag: string) => Promise<string[]>
  alignWithTag: (tag: string) => Promise<void>
  currentCommit: () => Promise<string>
  checkOut: (ref: string, force: boolean) => Promise<void>
  planMoves: (fromTag: string, toTag: string) => Promise<{ moves: string[]; conflicts: string[] }>
  leftoverFiles: (fromTag: string, toTag: string, newLayout: boolean) => Promise<string[]>
  moveAddOns: (files: string[], toPublic: boolean) => Promise<void>
  prepareVersion: () => Promise<void>
  changeVersion: () => Promise<void>
  createSnapshot: (meta: SnapshotMeta) => Promise<void>
  restoreSettings: () => Promise<void>
  restoreSnapshot: () => Promise<void>
  snapshotCommit: () => Promise<string>
  stop: () => Promise<void>
  startDatabase: () => Promise<void>
  startContainers: () => Promise<void>
  composerInstall: () => Promise<void>
  upgrade: () => Promise<void>
  finishStart: () => Promise<void>
}

const RESTORE_FAILED =
  'The update failed and the site could not be restored. Its snapshot is safe in the .snapshot ' +
  "folder inside the site's folder. Select Retry to try again."

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

// Exists from the first change to the site's code until the update or the restore is finished.
export const updateFile = (path: string): string => join(path, '.moodledocks', 'update.json')

/** The update that was cut off on this site, for example because the app was closed. */
export async function interruptedUpdate(
  path: string
): Promise<{ from: string; to: string; moves?: string[] } | undefined> {
  let text: string
  try {
    text = await fs.readFile(updateFile(path), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    // A file that was cut off while it was written still means that an update was running.
    return { from: 'the previous version', to: '' }
  }
}

export async function updateSite(
  request: UpdateRequest,
  steps: UpdateSteps
): Promise<UpdateOutcome> {
  const { path, from, to, onStep, onLog } = request
  const notStarted = (error: unknown): UpdateOutcome => {
    onLog(`❌ ${messageOf(error)}`)
    return { status: 'not-started', installed: from, message: messageOf(error) }
  }

  // Everything that needs the internet, or can find a problem, runs while the site is still up.
  let commit: string
  let moves: string[] = []
  try {
    onStep('prepare', 'Preparing the update...')
    // Written at the end of every start, so a site without it may not have finished installing.
    const installed = await fs.access(join(path, 'moodledata', CRON_READY_MARKER)).then(
      () => true,
      () => false
    )
    if (!installed) {
      throw new Error(
        request.wasRunning
          ? 'Stop this site and start it again, then update it.'
          : 'Start this site once, then update it.'
      )
    }
    await steps.checkFolders()
    await steps.clearGitLock()
    if (await steps.isGitSite()) {
      await steps.ensureTag(tagFor(from))
    } else {
      onLog("🔀 Switching the site's code to git...")
      await steps.switchToGit(tagFor(from))
    }
    const files = await steps.editedFiles(tagFor(from))
    if (files.length > 0) {
      onLog(`❌ Edited Moodle core files:\n${files.join('\n')}`)
      return { status: 'edited', files }
    }
    const extra = await steps.extraFiles(tagFor(from))
    if (extra.length > 0) {
      onLog(`❌ Files in git that are not part of Moodle:\n${extra.join('\n')}`)
      return { status: 'extra', files: extra }
    }
    onLog(`📥 Downloading Moodle ${to}...`)
    await steps.ensureTag(tagFor(to))
    const blocking = await steps.blockingFiles(tagFor(from), tagFor(to))
    if (request.newLayout) {
      const plan = await steps.planMoves(tagFor(from), tagFor(to))
      moves = plan.moves
      blocking.push(...plan.conflicts.filter((file) => !blocking.includes(file)))
    }
    if (request.newVersion) {
      const left = await steps.leftoverFiles(tagFor(from), tagFor(to), !!request.newLayout)
      blocking.push(...left.filter((file) => !blocking.includes(file)))
    }
    if (blocking.length > 0) {
      onLog(`❌ Files in the way of Moodle ${to}:\n${blocking.join('\n')}`)
      return { status: 'blocked', latest: to, files: blocking }
    }
    if (request.newVersion) await steps.prepareVersion()
    await steps.alignWithTag(tagFor(from))
    commit = await steps.currentCommit()
  } catch (error) {
    return notStarted(error)
  }

  try {
    onStep('snapshot', 'Saving a snapshot...')
    onLog('💾 Stopping the site and saving a snapshot...')
    // A newer MySQL can't open data that was not closed cleanly, for example after a power cut.
    if (request.newVersion && !request.wasRunning) await steps.startDatabase()
    await steps.stop()
    await steps.createSnapshot({ release: from, commit, createdAt: new Date().toISOString() })
  } catch (error) {
    if (request.wasRunning) {
      try {
        await steps.startContainers()
        await steps.finishStart()
      } catch (startError) {
        onLog(`❌ ${messageOf(error)}`)
        throw new Error(
          `The update could not start: ${messageOf(error)}\n` +
            `The site is still on ${from}, but it could not start again: ${messageOf(startError)}`
        )
      }
    }
    if (!request.wasRunning) await steps.stop().catch(() => undefined)
    return notStarted(error)
  }

  try {
    await fs.mkdir(join(path, '.moodledocks'), { recursive: true })
    await fs.writeFile(updateFile(path), JSON.stringify({ from, to, moves }))
    // Cron waits for this file, so it can't run in the middle of the upgrade.
    await fs.rm(join(path, 'moodledata', CRON_READY_MARKER), { force: true })
    onStep('code', `Updating the code to Moodle ${to}...`)
    onLog(`🔀 Checking out Moodle ${to}...`)
    await steps.checkOut(tagFor(to), false)
    if (moves.length > 0) await steps.moveAddOns(moves, true)
    if (request.newVersion) {
      await steps.changeVersion()
      await steps.startDatabase()
    }
    await steps.startContainers()
    onStep('upgrade', `Upgrading to Moodle ${to}...`)
    if (request.composer) await steps.composerInstall()
    await steps.upgrade()
    await steps.finishStart()
    await fs.rm(updateFile(path), { force: true })
    onLog(`✅ Updated to Moodle ${to}`)
    return { status: 'updated' }
  } catch (error) {
    log.error(`Update of ${path} failed:`, error)
    onLog(`❌ The update failed: ${messageOf(error)}`)
  }

  await restoreInterrupted(request, steps)
  try {
    await steps.startContainers()
    await steps.finishStart()
  } catch (error) {
    throw new Error(`The site was restored to ${from}, but it could not start: ${messageOf(error)}`)
  }
  onLog(`✅ The site was restored to Moodle ${from}`)
  return { status: 'restored', installed: from }
}

/** Brings a site back to its snapshot after an update that failed or was cut off. */
export async function restoreInterrupted(
  request: Pick<UpdateRequest, 'path' | 'onStep' | 'onLog'>,
  steps: UpdateSteps
): Promise<void> {
  try {
    request.onStep('restore', 'Restoring the site...')
    request.onLog('⏪ Restoring the site from its snapshot...')
    await steps.stop()
    await steps.stopHelpers()
    // Git runs in the site's container, which needs these files.
    await steps.restoreSettings()
    await steps.clearGitLock()
    // A checkout that was cut off leaves new files that git doesn't know about. Finishing it
    // first lets git remove them. Files of the user can't be in the way: that was checked.
    const { to, moves } = (await interruptedUpdate(request.path)) ?? {}
    if (to) {
      try {
        await steps.checkOut(tagFor(to), true)
      } catch (error) {
        request.onLog(`⚠️ ${messageOf(error)}`)
        await steps.clearGitLock()
      }
    }
    await steps.checkOut(await steps.snapshotCommit(), true)
    if (moves?.length) await steps.moveAddOns(moves, false)
    await steps.restoreSnapshot()
    await fs.rm(updateFile(request.path), { force: true })
  } catch (error) {
    log.error(`Restore of ${request.path} failed:`, error)
    request.onLog(`❌ The restore failed: ${messageOf(error)}`)
    throw new Error(RESTORE_FAILED)
  }
}
