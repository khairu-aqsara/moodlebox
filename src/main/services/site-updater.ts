import { promises as fs } from 'fs'
import { join } from 'path'
import log from 'electron-log'
import { CRON_READY_MARKER } from '../constants'
import type { SnapshotMeta } from './snapshot'
import { buildRef, tagFor } from './git-update'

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
  /** The branch of a site that is on a development version */
  fromBranch?: string
  /** The commit to update to, for a development version; it has no tag */
  commit?: string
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
  checkFolders: (missingIsFine?: boolean) => Promise<void>
  isGitSite: () => Promise<boolean>
  /** Stops commands that a closed app left behind */
  stopHelpers: () => Promise<void>
  clearGitLock: () => Promise<void>
  switchToGit: (tag: string) => Promise<void>
  /** The build that a site on a development version has */
  installedBuild: (branch: string) => Promise<string>
  ensureTag: (tag: string) => Promise<void>
  compareCode: (ref: string) => Promise<{ edited: string[]; extra: string[]; deleted: string[] }>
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
  /**
   * Runs the checks before a restore with the snapshot's compose file, because the current one
   * can be the problem. It comes back when a check fails.
   */
  withSnapshotCompose: (checks: () => Promise<void>) => Promise<void>
  /** Stops containers of services that are not in the snapshot's compose file */
  stopOthers: () => Promise<void>
  restoreSettings: () => Promise<void>
  restoreSnapshot: () => Promise<void>
  snapshotCommit: () => Promise<string>
  hasCommit: (commit: string) => Promise<boolean>
  /**
   * For a restore that the user asked for; leaves folders mounted over the code alone. Gives
   * false when only git's list of files could be set, and not the files.
   */
  resetCode: (commit: string, newIndex: boolean) => Promise<boolean>
  /** Removes the add-ons and other files that are not part of Moodle */
  removeOwnCode: () => Promise<void>
  /** Makes the code as it was in the snapshot, on top of the snapshot's commit */
  restoreOwnCode: () => Promise<void>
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

const SNAPSHOT_NOT_RESTORED =
  'The site could not be restored. Its snapshot is safe in the .snapshot folder inside the ' +
  "site's folder. Select Retry to try again."

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

// Exists from the first change to the site's code until the update or the restore is finished.
export const updateFile = (path: string): string => join(path, '.moodledocks', 'update.json')

export interface InterruptedUpdate {
  from: string
  to: string
  /** What to check out for `to`, when that is not a release */
  ref?: string
  moves?: string[]
  /** Set when the user is restoring a snapshot: the commit that the site was on before */
  restoring?: string
}

/** The update that was cut off on this site, for example because the app was closed. */
export async function interruptedUpdate(path: string): Promise<InterruptedUpdate | undefined> {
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

/** Written in one step, because a file that is cut off would mean that an update was running. */
export async function writeUpdateFile(path: string, update: InterruptedUpdate): Promise<void> {
  const file = updateFile(path)
  await fs.mkdir(join(path, '.moodledocks'), { recursive: true })
  try {
    await fs.writeFile(`${file}.partial`, JSON.stringify(update))
    await fs.rename(`${file}.partial`, file)
  } catch (error) {
    await fs.rm(`${file}.partial`, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Fails for a site that may not have finished installing. */
export async function assertInstalled(
  path: string,
  wasRunning: boolean,
  next: string
): Promise<void> {
  try {
    // Written at the end of every start
    await fs.access(join(path, 'moodledata', CRON_READY_MARKER))
  } catch {
    throw new Error(
      wasRunning ? `Stop this site and start it again, ${next}.` : `Start this site once, ${next}.`
    )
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
  const toRef = request.commit ? buildRef(request.commit) : tagFor(to)
  let commit: string
  let moves: string[] = []
  try {
    onStep('prepare', 'Preparing the update...')
    await assertInstalled(path, request.wasRunning, 'then update it')
    await steps.checkFolders()
    await steps.clearGitLock()
    const isGit = await steps.isGitSite()
    if (request.fromBranch && !isGit) throw new Error("The site's code has no git repository.")
    const fromRef = request.fromBranch
      ? await steps.installedBuild(request.fromBranch)
      : tagFor(from)
    if (isGit) {
      if (!request.fromBranch) await steps.ensureTag(fromRef)
    } else {
      onLog("🔀 Switching the site's code to git...")
      await steps.switchToGit(fromRef)
    }
    const { edited, deleted, extra } = await steps.compareCode(fromRef)
    const files = [...edited, ...deleted].sort()
    if (files.length > 0) {
      onLog(`❌ Edited Moodle core files:\n${files.join('\n')}`)
      return { status: 'edited', files }
    }
    if (extra.length > 0) {
      onLog(`❌ Files in git that are not part of Moodle:\n${extra.join('\n')}`)
      return { status: 'extra', files: extra }
    }
    onLog(`📥 Downloading Moodle ${to}...`)
    await steps.ensureTag(toRef)
    const blocking = await steps.blockingFiles(fromRef, toRef)
    if (request.newLayout) {
      const plan = await steps.planMoves(fromRef, toRef)
      moves = plan.moves
      blocking.push(...plan.conflicts.filter((file) => !blocking.includes(file)))
    }
    if (request.newVersion) {
      const left = await steps.leftoverFiles(fromRef, toRef, !!request.newLayout)
      blocking.push(...left.filter((file) => !blocking.includes(file)))
    }
    if (blocking.length > 0) {
      onLog(`❌ Files in the way of Moodle ${to}:\n${blocking.join('\n')}`)
      return { status: 'blocked', latest: to, files: blocking }
    }
    if (request.newVersion) await steps.prepareVersion()
    await steps.alignWithTag(fromRef)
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
    await writeUpdateFile(path, { from, to, ref: request.commit && toRef, moves })
    // Cron waits for this file, so it can't run in the middle of the upgrade.
    await fs.rm(join(path, 'moodledata', CRON_READY_MARKER), { force: true })
    onStep('code', `Updating the code to Moodle ${to}...`)
    onLog(`🔀 Checking out Moodle ${to}...`)
    await steps.checkOut(toRef, false)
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

/**
 * Brings a site back to its snapshot: after an update that failed or was cut off, or because
 * the user asked for it.
 */
export async function restoreInterrupted(
  request: Pick<UpdateRequest, 'path' | 'onStep' | 'onLog'>,
  steps: UpdateSteps
): Promise<void> {
  let restoring: string | undefined
  try {
    request.onStep('restore', 'Restoring the site...')
    request.onLog('⏪ Restoring the site from its snapshot...')
    const update = await interruptedUpdate(request.path)
    const moves = update?.moves
    restoring = update?.restoring
    await steps.stop()
    if (restoring) await steps.stopOthers()
    await steps.stopHelpers()
    // Git runs in the site's container, which needs these files.
    await steps.restoreSettings()
    await steps.clearGitLock()
    // A checkout that was cut off leaves new files that git doesn't know about. Finishing it
    // first lets git remove them. Files of the user can't be in the way: that was checked.
    const newest = update?.to
    if (newest) {
      try {
        await steps.checkOut(update.ref ?? tagFor(newest), true)
      } catch (error) {
        request.onLog(`⚠️ ${messageOf(error)}`)
        await steps.clearGitLock()
      }
    }
    const commit = await steps.snapshotCommit()
    if (restoring) {
      const isReset = await steps.resetCode(restoring, true)
      await steps.removeOwnCode()
      if (!isReset || restoring !== commit) await steps.resetCode(commit, false)
      await steps.restoreOwnCode()
    } else {
      await steps.checkOut(commit, true)
    }
    if (moves?.length) await steps.moveAddOns(moves, false)
    await steps.restoreSnapshot()
    await fs.rm(updateFile(request.path), { force: true })
  } catch (error) {
    log.error(`Restore of ${request.path} failed:`, error)
    request.onLog(`❌ The restore failed: ${messageOf(error)}`)
    throw new Error(restoring ? SNAPSHOT_NOT_RESTORED : RESTORE_FAILED)
  }
}
