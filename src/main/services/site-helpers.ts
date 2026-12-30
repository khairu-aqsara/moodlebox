import { execFile } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { promises as fs } from 'fs'

// The helpers of an update keep running when the app is closed: a copy script on macOS, and
// one-off containers everywhere. Their names carry the site, so they can be found again.
const sitePrefix = (path: string): string =>
  createHash('sha256').update(path).digest('hex').slice(0, 16)

export const helperName = (kind: 'git' | 'files', path: string): string =>
  `moodledocks-${kind}-${sitePrefix(path)}-${randomUUID()}`

type Command = (args: string[]) => Promise<string>

const command =
  (file: string): Command =>
  (args) =>
    new Promise((resolve, reject) =>
      execFile(file, args, { windowsHide: true, timeout: 60_000 }, (error, stdout) =>
        error ? reject(error) : resolve(stdout)
      )
    )

const lines = (output: string): string[] => output.split(/\s+/).filter(Boolean)

/** Stops the copy script of a site together with the commands it started, and waits for it. */
async function stopScripts(path: string): Promise<void> {
  const name = `moodledocks-files-${sitePrefix(path)}`
  // pgrep fails when nothing matches
  const pids = lines(await command('/usr/bin/pgrep')(['-f', name]).catch(() => '')).map(Number)
  for (const pid of pids) {
    try {
      // Each script leads its own process group.
      process.kill(-pid, 'SIGKILL')
      for (let i = 0; i < 100; i++) {
        process.kill(-pid, 0)
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    } catch {
      // No such process: it has stopped.
    }
  }
}

/** Stops what an earlier run of the app left behind, so two helpers never change one site. */
export async function stopHelpers(path: string, docker = command('docker')): Promise<void> {
  if (process.platform === 'darwin') await stopScripts(path)
  const name = `name=moodledocks-(git|files)-${sitePrefix(path)}`
  const ids = lines(await docker(['ps', '--all', '--quiet', '--filter', name]))
  if (ids.length > 0) await docker(['rm', '--force', ...ids])
}

/** Removes containers that still run for a site after Compose has stopped the services it knows. */
export async function removeOthers(path: string, docker = command('docker')): Promise<void> {
  // Compose writes down the real path when the site is reached through a link.
  const real = await fs.realpath(path).catch(() => path)
  const ids = new Set<string>()
  for (const folder of new Set([path, real])) {
    const label = `label=com.docker.compose.project.working_dir=${folder}`
    for (const id of lines(await docker(['ps', '--quiet', '--filter', label]))) ids.add(id)
  }
  if (ids.size > 0) await docker(['rm', '--force', ...ids])
}
