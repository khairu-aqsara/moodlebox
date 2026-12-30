import { spawn, type ChildProcess } from 'child_process'
import { promises as fs } from 'fs'
import { join } from 'path'
import { helperName } from './site-helpers'

export interface SnapshotMeta {
  release: string
  commit: string
  createdAt: string
}

/** Runs a shell script in the project folder and returns what it prints. */
export type ShellRunner = (
  projectPath: string,
  script: string,
  signal?: AbortSignal
) => Promise<string>

// The site's code is not in here, because git can bring back any version of it. The Composer
// files are, so a site can be restored without an internet connection.
const COMPOSE_FILE = 'docker-compose.yml'
const CONFIG = 'config'
const FOLDERS = ['moodledata', 'mysql_data', 'moodlecode/vendor']
const ITEMS = [...FOLDERS, CONFIG, COMPOSE_FILE]
// Not every site has these: MoodleDocks 1.2.6 and earlier made no config folder.
const OPTIONAL = [CONFIG, 'moodlecode/vendor']

const SNAPSHOT = '.snapshot'
const NEW_SNAPSHOT = '.snapshot.partial'
const OLD_SNAPSHOT = '.snapshot.old'
const META_FILE = 'snapshot.json'

// On macOS -c makes an APFS clone, which takes disk space only for files that change later.
const COPY = process.platform === 'darwin' ? 'cp -cRp' : 'cp -a'

/**
 * On macOS the project files belong to the user, so the script runs on the computer. On Linux
 * the database files belong to the container's user, and Windows has no shell, so there the
 * script runs as root in the site's container.
 */
export function shellCommand(
  projectPath: string,
  script: string,
  platform: NodeJS.Platform,
  containerName: string
): { command: string; args: string[] } {
  // The name shows in the process list, so stopHelpers can find a script that is left over.
  if (platform === 'darwin') return { command: '/bin/sh', args: ['-c', script, containerName] }
  return {
    command: 'docker',
    args: [
      'compose',
      'run',
      '--rm',
      '--no-deps',
      '-T',
      '--entrypoint',
      'sh',
      '--name',
      containerName,
      '-v',
      `${projectPath}:/project`,
      '--workdir',
      '/project',
      'moodle',
      '-c',
      script
    ]
  }
}

/** On macOS the shell leads its own process group, so its commands stop together with it. */
function stopShell(proc: ChildProcess, containerName: string): void {
  if (process.platform === 'darwin') {
    try {
      if (proc.pid) process.kill(-proc.pid)
    } catch {
      // It has already stopped.
    }
    return
  }
  proc.kill()
  // Compose exits without stopping the container.
  spawn('docker', ['rm', '--force', containerName], { windowsHide: true }).on('error', () => {})
}

export const runProjectShell: ShellRunner = (projectPath, script, signal) =>
  new Promise((resolve, reject) => {
    const name = helperName('files', projectPath)
    const { command, args } = shellCommand(projectPath, script, process.platform, name)
    const proc = spawn(command, args, {
      cwd: projectPath,
      windowsHide: true,
      env: process.env,
      detached: process.platform === 'darwin'
    })
    const stop = (): void => stopShell(proc, name)
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (data: Buffer) => (stdout += data.toString()))
    proc.stderr.on('data', (data: Buffer) => (stderr = (stderr + data.toString()).slice(-2000)))
    proc.on('error', reject)
    proc.on('close', (code) => {
      signal?.removeEventListener('abort', stop)
      if (code === 0) resolve(stdout)
      else reject(new Error(stderr.trim() || `exit code ${code}`))
    })
  })

const copyIfExists = (from: string, to: string): string =>
  `if [ -e ${from} ]; then ${COPY} ${from} ${to}; fi`

/**
 * A snapshot copies a link and not the files behind it, so it could not undo an update of a
 * site that keeps a folder somewhere else.
 */
export async function checkFolders(projectPath: string): Promise<void> {
  for (const folder of ['moodlecode', CONFIG, ...FOLDERS]) {
    const stats = await fs.lstat(join(projectPath, folder)).catch((error) => {
      if (OPTIONAL.includes(folder) && error.code === 'ENOENT') return undefined
      throw error
    })
    if (stats?.isSymbolicLink()) {
      throw new Error(`${folder} is a link to another folder, which a snapshot can't include.`)
    }
  }
}

/** Saves the site's data. The previous snapshot is replaced once the new one is complete. */
export async function createSnapshot(
  projectPath: string,
  meta: SnapshotMeta,
  run: ShellRunner = runProjectShell
): Promise<void> {
  await run(projectPath, `rm -rf ${NEW_SNAPSHOT} ${OLD_SNAPSHOT}`)
  await fs.mkdir(join(projectPath, NEW_SNAPSHOT))
  await fs.writeFile(join(projectPath, NEW_SNAPSHOT, META_FILE), JSON.stringify(meta, null, 2))
  try {
    await run(
      projectPath,
      [
        'set -e',
        `mkdir -p ${NEW_SNAPSHOT}/moodlecode`,
        ...ITEMS.map((item) => copyIfExists(item, `${NEW_SNAPSHOT}/${item}`)),
        `if [ -e ${SNAPSHOT} ]; then mv ${SNAPSHOT} ${OLD_SNAPSHOT}; fi`,
        `mv ${NEW_SNAPSHOT} ${SNAPSHOT}`,
        `rm -rf ${OLD_SNAPSHOT}`
      ].join('\n')
    )
  } catch (error) {
    await run(projectPath, `rm -rf ${NEW_SNAPSHOT}`).catch(() => undefined)
    throw error
  }
}

export async function readSnapshot(projectPath: string): Promise<SnapshotMeta | undefined> {
  try {
    return JSON.parse(await fs.readFile(join(projectPath, SNAPSHOT, META_FILE), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Puts the snapshot's data back; the site must be stopped. The snapshot stays as it is, so a
 * restore that is cut off can simply run again. The damaged data goes first, so the restore
 * needs no extra disk space. The compose file and the config files are each replaced in one
 * step, because Docker needs them to stop the site and to run git when the restore runs again.
 */
export async function restoreSnapshot(
  projectPath: string,
  run: ShellRunner = runProjectShell
): Promise<void> {
  if (!(await readSnapshot(projectPath))) throw new Error(`No snapshot found in ${projectPath}`)
  await run(
    projectPath,
    [
      'set -e',
      `${COPY} ${SNAPSHOT}/${COMPOSE_FILE} ${COMPOSE_FILE}.partial`,
      `mv -f ${COMPOSE_FILE}.partial ${COMPOSE_FILE}`,
      `rm -rf ${CONFIG}.partial`,
      `if [ -e ${SNAPSHOT}/${CONFIG} ]; then`,
      `  ${COPY} ${SNAPSHOT}/${CONFIG} ${CONFIG}.partial`,
      `  mkdir -p ${CONFIG}`,
      `  for item in ${CONFIG}.partial/* ${CONFIG}.partial/.[!.]*; do`,
      '    if [ ! -e "$item" ] && [ ! -L "$item" ]; then continue; fi',
      `    if [ -d "$item" ]; then rm -rf "${CONFIG}/\${item##*/}"; fi`,
      `    mv -f "$item" ${CONFIG}/`,
      '  done',
      `  rm -rf ${CONFIG}.partial`,
      'fi',
      'mkdir -p moodlecode',
      ...FOLDERS.map((item) => `rm -rf ${item}\n${copyIfExists(`${SNAPSHOT}/${item}`, item)}`)
    ].join('\n')
  )
}

/** The size of the data that a snapshot of this site holds, in bytes. */
export async function snapshotSize(
  projectPath: string,
  run: ShellRunner = runProjectShell
): Promise<number> {
  const script = `for item in ${ITEMS.join(' ')}; do if [ -e "$item" ]; then du -sk "$item"; fi; done`
  const kilobytes = (await run(projectPath, script))
    .split('\n')
    .reduce((total, line) => total + (parseInt(line, 10) || 0), 0)
  return kilobytes * 1024
}
