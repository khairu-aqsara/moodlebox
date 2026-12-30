import { spawn } from 'child_process'
import { helperName } from './site-helpers'

// Moves each file it is given, and skips what is already there, so it can run again after it was
// cut off. The names come in as data and are never part of a script. xargs splits a long list,
// because Windows and Linux limit the length of a command.
const MOVE = `
set -e
from="$1"; to="$2"; shift 2
for file; do
  if [ ! -e "$from/$file" ] && [ ! -L "$from/$file" ]; then continue; fi
  if [ -e "$to/$file" ] || [ -L "$to/$file" ]; then echo "$file exists in both places" >&2; exit 255; fi
  folder="$to/$file"; folder="\${folder%/*}"
  [ -d "$folder" ] || mkdir -p "$folder"
  mv "$from/$file" "$to/$file"
done
`
export const MOVE_SCRIPT = `
set -e
xargs -0 sh -c '${MOVE}' sh "$1" "$2"
if [ "$1" = ./public ] && [ -d public ]; then find public -depth -type d -empty -delete; fi
`

export const moveInput = (files: string[]): string => files.map((file) => `${file}\0`).join('')

/** The site's own container moves the files, so a link in the site can't lead outside it. */
export function moveAddOns(path: string, files: string[], toPublic: boolean): Promise<void> {
  const folders = toPublic ? ['.', './public'] : ['./public', '.']
  const args = ['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh']
  const name = ['--name', helperName('files', path), '--workdir', '/var/www/html', 'moodle']
  return new Promise((resolve, reject) => {
    const proc = spawn('docker', [...args, ...name, '-c', MOVE_SCRIPT, 'sh', ...folders], {
      cwd: path,
      windowsHide: true,
      env: process.env
    })
    proc.stdin.on('error', () => {}) // docker has stopped; its exit code tells why
    proc.stdin.end(moveInput(files))
    let errors = ''
    proc.stderr.on('data', (data: Buffer) => (errors = (errors + data.toString()).slice(-2000)))
    proc.on('error', reject)
    proc.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`Could not move the add-ons: ${errors.trim()}`))
    )
  })
}
