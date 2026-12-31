import { spawn, type ChildProcess } from 'child_process'
import { promises as fs } from 'fs'
import { join } from 'path'
import { helperName } from './site-helpers'

export interface SnapshotMeta {
  release: string
  commit: string
  createdAt: string
  /** The site was on Moodle's main branch, whose release text can look like a stable one */
  onMain?: boolean
  /** Files of Moodle that the user had deleted; git would bring them back */
  deleted?: string[]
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
// The site's own file, during the checks before a restore
const COMPOSE_BACKUP = `${COMPOSE_FILE}.before-restore`
const CONFIG = 'config'
const FOLDERS = ['moodledata', 'mysql_data', 'moodlecode/vendor']
const ITEMS = [...FOLDERS, CONFIG, COMPOSE_FILE]
// Not every site has these: MoodleDocks 1.2.6 and earlier made no config folder.
const OPTIONAL = [CONFIG, 'moodlecode/vendor']

const SNAPSHOT = '.snapshot'
const NEW_SNAPSHOT = '.snapshot.partial'
const OLD_SNAPSHOT = '.snapshot.old'
const META_FILE = 'snapshot.json'
const CODE_ARCHIVE = 'code.tar'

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
export async function checkFolders(projectPath: string, missingIsFine = false): Promise<void> {
  for (const folder of ['moodlecode', CONFIG, ...FOLDERS]) {
    const stats = await fs.lstat(join(projectPath, folder)).catch((error) => {
      if ((missingIsFine || OPTIONAL.includes(folder)) && error.code === 'ENOENT') return undefined
      throw error
    })
    if (stats?.isSymbolicLink()) {
      throw new Error(`${folder} is a link to another folder, which a snapshot can't include.`)
    }
  }
}

/** The site's add-ons and changed files; missing in a snapshot from an older MoodleDocks */
export const codeArchive = (projectPath: string): string =>
  join(projectPath, SNAPSHOT, CODE_ARCHIVE)

/** Saves the site's data. The previous snapshot is replaced once the new one is complete. */
export async function createSnapshot(
  projectPath: string,
  meta: SnapshotMeta,
  run: ShellRunner = runProjectShell,
  saveCode?: (archive: string) => Promise<void>
): Promise<void> {
  await run(projectPath, `rm -rf ${NEW_SNAPSHOT} ${OLD_SNAPSHOT}`)
  await fs.mkdir(join(projectPath, NEW_SNAPSHOT))
  await fs.writeFile(join(projectPath, NEW_SNAPSHOT, META_FILE), JSON.stringify(meta, null, 2))
  try {
    await saveCode?.(join(projectPath, NEW_SNAPSHOT, CODE_ARCHIVE))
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

const RESTORE_SETTINGS = [
  `${COPY} ${SNAPSHOT}/${COMPOSE_FILE} ${COMPOSE_FILE}.partial`,
  `mv -f ${COMPOSE_FILE}.partial ${COMPOSE_FILE}`,
  `rm -f ${COMPOSE_BACKUP}`,
  `rm -rf ${CONFIG}.partial`,
  `if [ -e ${SNAPSHOT}/${CONFIG} ]; then`,
  `  ${COPY} ${SNAPSHOT}/${CONFIG} ${CONFIG}.partial`,
  `  mkdir -p ${CONFIG}`,
  `  for item in ${CONFIG}.partial/* ${CONFIG}.partial/.[!.]*; do`,
  '    if [ ! -e "$item" ] && [ ! -L "$item" ]; then continue; fi',
  `    old="${CONFIG}/\${item##*/}"`,
  // mv can't replace a folder (Docker makes one for a missing file) or a link to the same file,
  // and can't put a folder in place of a file.
  '    if [ -d "$item" ] || [ -d "$old" ] || [ -L "$old" ]; then rm -rf "$old"; fi',
  `    mv -f "$item" ${CONFIG}/`,
  '  done',
  `  rm -rf ${CONFIG}.partial`,
  'fi',
  // An upgrade adds these files to a site from MoodleDocks 1.2.6 or earlier.
  `if ! grep -q 'config/apache\\.conf' ${COMPOSE_FILE}; then`,
  '  for item in apache.conf php.ini mysql.cnf; do',
  `    saved="${SNAPSHOT}/${CONFIG}/$item"`,
  `    [ -e "$saved" ] || [ -L "$saved" ] || rm -rf "${CONFIG}/$item"`,
  '  done',
  `  rmdir ${CONFIG} 2>/dev/null || true`,
  'fi'
].join('\n')

async function restore(projectPath: string, script: string, run: ShellRunner): Promise<void> {
  if (!(await readSnapshot(projectPath))) throw new Error(`No snapshot found in ${projectPath}`)
  await run(projectPath, `set -e\n${script}`)
}

/**
 * Runs the checks before a restore with the snapshot's compose file, because the current one
 * can be the reason for the restore. When a check fails, the site gets its own file back.
 */
export async function withSnapshotCompose(
  projectPath: string,
  checks: () => Promise<void>
): Promise<void> {
  const file = join(projectPath, COMPOSE_FILE)
  const backup = join(projectPath, COMPOSE_BACKUP)
  await fs.copyFile(join(projectPath, SNAPSHOT, COMPOSE_FILE), `${file}.partial`)
  const hadFile = await fs.rename(file, backup).then(
    () => true,
    (error) => {
      if (error.code === 'ENOENT') return false
      throw error
    }
  )
  try {
    await fs.rename(`${file}.partial`, file)
    await checks()
  } catch (error) {
    if (hadFile) await fs.rename(backup, file)
    throw error
  }
  await fs.rm(backup, { force: true })
}

/**
 * For a site where the app was closed during those checks: the restore never began. Must not
 * run while an interrupted restore is on record, because that one goes on.
 */
export async function undoSnapshotCompose(projectPath: string): Promise<void> {
  try {
    await fs.rename(join(projectPath, COMPOSE_BACKUP), join(projectPath, COMPOSE_FILE))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/**
 * Puts only the compose file and the config files back. Docker needs them to run git, so this
 * comes before the code is restored. Each file is replaced in one step, so a restore that is
 * cut off can run again.
 */
export const restoreSettings = (
  projectPath: string,
  run: ShellRunner = runProjectShell
): Promise<void> => restore(projectPath, RESTORE_SETTINGS, run)

/**
 * Puts the settings and the data of the snapshot back; the site must be stopped. The snapshot
 * stays as it is, so a restore that is cut off can simply run again. The damaged data goes
 * first, so the restore needs no extra disk space.
 */
export const restoreSnapshot = (
  projectPath: string,
  run: ShellRunner = runProjectShell
): Promise<void> => {
  const folders = FOLDERS.map(
    (item) => `rm -rf ${item}\n${copyIfExists(`${SNAPSHOT}/${item}`, item)}`
  )
  return restore(projectPath, [RESTORE_SETTINGS, 'mkdir -p moodlecode', ...folders].join('\n'), run)
}

/** The renamed folder is no longer a snapshot, so a delete that is cut off leaves no half one. */
export async function deleteSnapshot(
  projectPath: string,
  run: ShellRunner = runProjectShell
): Promise<void> {
  const script = [
    'set -e',
    `rm -rf ${OLD_SNAPSHOT} ${NEW_SNAPSHOT}`,
    `if [ -e ${SNAPSHOT} ]; then mv ${SNAPSHOT} ${OLD_SNAPSHOT}; fi`,
    `rm -rf ${OLD_SNAPSHOT}`
  ]
  await run(projectPath, script.join('\n'))
}

/** The size of the data that a new snapshot of this site holds, in bytes. */
export async function snapshotSize(
  projectPath: string,
  run: ShellRunner = runProjectShell,
  items = ITEMS
): Promise<number> {
  const script = `for item in ${items.join(' ')}; do if [ -e "$item" ]; then du -sk "$item"; fi; done`
  const kilobytes = (await run(projectPath, script))
    .split('\n')
    .reduce((total, line) => total + (parseInt(line, 10) || 0), 0)
  return kilobytes * 1024
}

/** What a new snapshot removes first, because an earlier one was cut off. */
export const leftoverSize = (
  projectPath: string,
  run: ShellRunner = runProjectShell
): Promise<number> => snapshotSize(projectPath, run, [NEW_SNAPSHOT, OLD_SNAPSHOT])

/** The size of the snapshot that the site has, in bytes. */
export const savedSnapshotSize = (
  projectPath: string,
  run: ShellRunner = runProjectShell
): Promise<number> => snapshotSize(projectPath, run, [SNAPSHOT])
