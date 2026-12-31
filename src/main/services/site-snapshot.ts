import { tagFor } from './git-update'
import {
  assertInstalled,
  messageOf,
  writeUpdateFile,
  type UpdateRequest,
  type UpdateSteps
} from './site-updater'
import type { SnapshotMeta } from './snapshot'

type SnapshotRequest = Pick<UpdateRequest, 'path' | 'wasRunning' | 'onStep' | 'onLog'>

/** The site is no longer as it was, so its card has to show the problem. */
export class SiteDownError extends Error {}

/** Saves a snapshot that the user asked for. A site that was running is started again. */
export async function takeSnapshot(
  request: SnapshotRequest & { release: string },
  steps: UpdateSteps
): Promise<void> {
  const { path, release, wasRunning, onStep, onLog } = request
  onStep('snapshot', 'Preparing the snapshot...')
  await assertInstalled(path, wasRunning, 'then take the snapshot')
  await steps.checkFolders()
  await steps.clearGitLock()
  if (!(await steps.isGitSite())) {
    onLog("🔀 Switching the site's code to git...")
    await steps.switchToGit(tagFor(release))
  }
  const commit = await steps.currentCommit()

  let failure: unknown
  try {
    onStep('snapshot', 'Saving a snapshot...')
    onLog('💾 Stopping the site and saving a snapshot...')
    await steps.stop()
    await steps.createSnapshot({ release, commit, createdAt: new Date().toISOString() })
    onLog('✅ The snapshot was saved')
  } catch (error) {
    onLog(`❌ The snapshot failed: ${messageOf(error)}`)
    failure = error
  }
  if (wasRunning) {
    try {
      await steps.startContainers()
      await steps.finishStart()
    } catch (error) {
      const start = `the site could not start again: ${messageOf(error)}`
      throw new SiteDownError(
        failure
          ? `The snapshot could not be saved: ${messageOf(failure)}\nAlso, ${start}`
          : `The snapshot was saved, but ${start}`
      )
    }
  }
  if (failure) throw failure
}

/**
 * Checks that the snapshot can be restored while the site is still as it was. From the moment
 * the update file exists, Retry finishes a restore that is cut off.
 */
export async function prepareRestore(
  request: Pick<SnapshotRequest, 'path' | 'onStep'>,
  snapshot: SnapshotMeta,
  steps: UpdateSteps
): Promise<void> {
  const { path, onStep } = request
  onStep('restore', 'Preparing to restore the site...')
  await steps.withSnapshotCompose(async () => {
    await steps.checkFolders(true)
    await steps.clearGitLock()
    if (!(await steps.isGitSite())) throw new Error("The site's code has no git repository.")
    if (!(await steps.hasCommit(snapshot.commit))) {
      throw new Error("The snapshot's version of Moodle is no longer in the site's git repository.")
    }
    const restoring = await steps.currentCommit()
    await writeUpdateFile(path, { from: snapshot.release, to: '', restoring })
  })
}
