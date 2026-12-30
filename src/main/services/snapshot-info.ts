import { promises as fs } from 'fs'
import type { SnapshotInfo } from '../types'
import { interruptedUpdate } from './site-updater'
import {
  codeArchive,
  leftoverSize,
  readSnapshot,
  runProjectShell,
  savedSnapshotSize,
  snapshotSize,
  type ShellRunner
} from './snapshot'
import { optional } from './update-check'

const SIZE_TIMEOUT_MS = 20_000

export async function readSnapshotInfo(
  path: string,
  run: ShellRunner = runProjectShell,
  platform: NodeJS.Platform = process.platform
): Promise<SnapshotInfo> {
  const measure = (size: typeof savedSnapshotSize): Promise<number | undefined> =>
    optional(path, SIZE_TIMEOUT_MS, (limit) => size(path, (cwd, script) => run(cwd, script, limit)))
  const saved = await readSnapshot(path)
  const [bytes, newBytes, leftBytes, interrupted, complete, disk] = await Promise.all([
    saved ? measure(savedSnapshotSize) : undefined,
    measure(snapshotSize),
    platform === 'darwin' ? 0 : measure(leftoverSize),
    interruptedUpdate(path),
    fs.access(codeArchive(path)).then(
      () => true,
      () => false
    ),
    fs.statfs(path)
  ])
  const free = disk.bavail * disk.bsize + (leftBytes ?? 0)
  return {
    snapshot: saved && { release: saved.release, createdAt: saved.createdAt, bytes, complete },
    needed: interrupted !== undefined,
    newBytes,
    // On macOS a copy takes disk space only for files that change later.
    enoughSpace: platform === 'darwin' || (newBytes ?? 0) < free
  }
}
