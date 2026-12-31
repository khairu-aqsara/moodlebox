import { MoodleVersion, Project, ProgressInfo } from '../types'
import { moveAddOns } from './add-on-mover'
import { DockerService } from './docker-service'
import { runSiteGit, type GitRunner } from './git-service'
import * as git from './git-update'
import { LifecycleManager } from './lifecycle-manager'
import { MoodleInstaller, UPDATE_IDLE_TIMEOUT_MS } from './moodle-installer'
import { stopHelpers } from './site-helpers'
import type { UpdateSteps } from './site-updater'
import { changeVersion, prepareVersion } from './site-version'
import {
  checkFolders,
  createSnapshot,
  readSnapshot,
  restoreSettings,
  restoreSnapshot
} from './snapshot'

// Only a download prints progress. The other commands can read all of Moodle's files silently,
// which takes long on a slow disk.
const DOWNLOAD_IDLE_TIMEOUT_MS = 10 * 60 * 1000
const SILENT_TIMEOUT_MS = 60 * 60 * 1000

/** Stops a git command that prints nothing for a long time; a slow download keeps printing. */
export const withIdleLimit =
  (runner: GitRunner): GitRunner =>
  async (path, args, onOutput) => {
    const limit = args[0] === 'fetch' ? DOWNLOAD_IDLE_TIMEOUT_MS : SILENT_TIMEOUT_MS
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const restartTimer = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => controller.abort(), limit)
    }
    restartTimer()
    try {
      await runner(
        path,
        args,
        (text, stream) => {
          restartTimer()
          onOutput?.(text, stream)
        },
        controller.signal
      )
    } finally {
      clearTimeout(timer)
    }
  }

const run = withIdleLimit(runSiteGit)

/** The real steps of an update, for one site. */
export function createUpdateSteps(
  project: Project,
  onProgress: (progress: ProgressInfo) => void,
  onLog: (line: string) => void,
  /** The version to upgrade to; without it, the site stays on its version */
  version?: MoodleVersion
): UpdateSteps {
  const { path } = project
  const docker = new DockerService()
  const installer = new MoodleInstaller()
  const lifecycle = new LifecycleManager()
  // The site keeps the status "updating"; only the step on its card changes.
  const onStatus = (
    _status: string,
    _error?: string,
    _detail?: string,
    step?: ProgressInfo
  ): void => step && onProgress(step)

  // Git's own output names the files behind a failed checkout.
  const runWithLog: GitRunner = (cwd, args) => run(cwd, args, onLog)

  return {
    checkFolders: () => checkFolders(path),
    isGitSite: () => git.isGitSite(path, run),
    stopHelpers: () => stopHelpers(path),
    clearGitLock: async () => {
      await stopHelpers(path)
      await git.clearGitLock(path)
    },
    switchToGit: (tag) => git.switchToGit(path, tag, run),
    ensureTag: (tag) => git.ensureTag(path, tag, run),
    editedFiles: (tag) => git.editedFiles(path, tag, run),
    extraFiles: (tag) => git.extraFiles(path, tag, run),
    blockingFiles: (from, to) => git.blockingFiles(path, from, to, run),
    alignWithTag: (tag) => git.alignWithTag(path, tag, run),
    currentCommit: () => git.currentCommit(path, run),
    checkOut: (ref, force) => git.checkOut(path, ref, { run: runWithLog, force }),
    planMoves: (from, to) => git.planMoves(path, from, to, run),
    leftoverFiles: (from, to, newLayout) => git.leftoverFiles(path, from, to, newLayout, run),
    moveAddOns: (files, toPublic) => moveAddOns(path, files, toPublic),
    prepareVersion: async () => version && prepareVersion(path, version, onLog),
    changeVersion: async () => version && changeVersion(path, version),
    createSnapshot: (meta) => createSnapshot(path, meta),
    restoreSettings: () => restoreSettings(path),
    restoreSnapshot: () => restoreSnapshot(path),
    snapshotCommit: async () => {
      const snapshot = await readSnapshot(path)
      if (!snapshot) throw new Error(`No snapshot found in ${path}`)
      return snapshot.commit
    },
    stop: async () => {
      const options = { cwd: path, onStdout: onLog, onStderr: onLog }
      await docker.stopDatabase(options)
      await docker.composeStop(options)
    },
    startDatabase: async () => {
      onLog('⏳ Waiting for the database...')
      await docker.startDatabase({ cwd: path, onStdout: onLog, onStderr: onLog })
    },
    startContainers: () => lifecycle.startContainers(project, onStatus, onLog),
    composerInstall: () => installer.runComposerInstall(path, onLog, UPDATE_IDLE_TIMEOUT_MS),
    upgrade: () => installer.upgrade(path, onLog),
    finishStart: () => lifecycle.finishStart(project, onStatus, onLog)
  }
}
