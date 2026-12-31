import { execFile, spawn } from 'child_process'
import { createReadStream, createWriteStream } from 'fs'
import { join } from 'path'
import type { Readable, Writable } from 'stream'
import { pipeline } from 'stream/promises'
import { nameList } from './add-on-mover'
import { GIT_SAFETY, runGit, type GitRunner } from './git-service'
import { helperName } from './site-helpers'

// Only Linux keeps the real owner of a file; elsewhere every file belongs to the user.
const OWNER = process.platform === 'linux' ? '--same-owner' : '--no-same-owner'
// The names come in as data, so a name that starts with a dash is never an option.
const SAVE = ['tar', '--create', '--null', '--verbatim-files-from', '--files-from=-', '--file=-']
const EXTRACT = ['tar', '--extract', '--numeric-owner', OWNER, '--file=-']
// Folders that become empty go too, because Moodle stops at an activity without files.
const REMOVE_EACH = `
set -e
for file; do
  rm -rf -- "$file"
  case "$file" in
    */*) if [ -d "\${file%/*}" ]; then rmdir -p --ignore-fail-on-non-empty -- "\${file%/*}"; fi ;;
  esac
done
`
// The user can have told git to check out only a part of the code.
const WHOLE_CODE = ['-c', 'core.sparseCheckout=false']
const REMOVE = ['xargs', '-0', '-r', 'sh', '-c', REMOVE_EACH, 'sh']

/** File names from codeGit: one character for each byte, because a name can be in any encoding. */
const nameBytes = (files: string[]): Buffer => Buffer.from(nameList(files), 'latin1')

/** The image of the site's moodle service, which has git and tar. */
export const moodleImage = (path: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const args = ['compose', 'config', '--format', 'json']
    execFile('docker', args, { cwd: path, windowsHide: true }, (error, stdout) => {
      if (error) return reject(new Error('Docker could not read docker-compose.yml.'))
      const { name, services } = JSON.parse(stdout)
      // Compose gives an image that it builds itself this name.
      resolve(services?.moodle?.image ?? `${name}-moodle`)
    })
  })

/**
 * Runs one command on the code folder in a container that has nothing else: no other folder,
 * no settings and no network. The site's own container can have folders of the user mounted
 * over the code, such as an add-on they are developing, and a restore must not change those.
 */
export function codeCommandArgs(
  path: string,
  image: string,
  command: string[],
  name: string
): string[] {
  const [entrypoint, ...args] = command
  return [
    ...['run', '--rm', '--interactive', '--network', 'none', '--name', name],
    ...['--entrypoint', entrypoint, '-v', `${join(path, 'moodlecode')}:/code`],
    // Git starts outside the code; see gitInContainerArgs.
    ...['--workdir', entrypoint === 'git' ? '/' : '/code', image, ...args]
  ]
}

/** Runs git on the code folder itself. File names in its output are for nameBytes. */
export const codeGit =
  (image: string): GitRunner =>
  (path, gitArgs, onOutput, signal) => {
    const name = helperName('git', path)
    const command = ['git', '-C', '/code', ...GIT_SAFETY, ...WHOLE_CODE, ...gitArgs]
    const args = codeCommandArgs(path, image, command, name)
    return runGit(path, gitArgs[0], args, name, onOutput, signal, 'latin1')
  }

async function runOnCode(
  path: string,
  image: string,
  command: string[],
  input: Buffer | Readable,
  output?: Writable
): Promise<void> {
  const args = codeCommandArgs(path, image, command, helperName('files', path))
  const proc = spawn('docker', args, { cwd: path, windowsHide: true, env: process.env })
  let errors = ''
  proc.stderr.on('data', (data: Buffer) => (errors = (errors + data.toString()).slice(-2000)))
  const closed = new Promise<void>((resolve, reject) => {
    proc.on('error', reject)
    proc.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(errors.trim() || `exit code ${code}`))
    )
  })
  const copied = output ? pipeline(proc.stdout, output) : Promise.resolve(void proc.stdout.resume())
  const sent = pipeline(Buffer.isBuffer(input) ? [input] : input, proc.stdin)
  // In this order, because a full disk breaks the command, which then breaks the input.
  for (const result of await Promise.allSettled([copied, closed, sent])) {
    if (result.status === 'rejected') throw result.reason
  }
}

/** Saves these files and folders of the site's code in one archive. */
export const saveCode = (
  path: string,
  image: string,
  files: string[],
  archive: string
): Promise<void> => runOnCode(path, image, SAVE, nameBytes(files), createWriteStream(archive))

export const extractCode = (path: string, image: string, archive: string): Promise<void> =>
  runOnCode(path, image, EXTRACT, createReadStream(archive))

export const removeCode = (path: string, image: string, files: string[]): Promise<void> =>
  runOnCode(path, image, REMOVE, nameBytes(files))
