import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CRON_READY_MARKER } from '../constants'
import { prepareRestore, SiteDownError, takeSnapshot } from './site-snapshot'
import { interruptedUpdate, type UpdateSteps } from './site-updater'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

describe('snapshots that the user asks for', () => {
  let path: string
  let calls: string[]
  let answers: Record<string, unknown>
  /** Every step records its name; an Error as its answer makes it fail. */
  const steps = new Proxy({} as UpdateSteps, {
    get:
      (_target, name: string) =>
      async (...args: unknown[]) => {
        if (name === 'withSnapshotCompose') return (args[0] as () => Promise<void>)()
        calls.push([name, ...args.filter((arg) => typeof arg === 'string')].join(' '))
        if (answers[name] instanceof Error) throw answers[name]
        return answers[name]
      }
  })
  const request = (wasRunning = true): Parameters<typeof takeSnapshot>[0] => ({
    path,
    release: '5.3.1',
    wasRunning,
    onStep: () => {},
    onLog: () => {}
  })
  const snapshot = { release: '4.5.17', commit: 'old', createdAt: '2026-12-30T01:00:00.000Z' }

  beforeEach(async () => {
    path = await fs.mkdtemp(join(tmpdir(), 'moodledocks-site-snapshot-'))
    await fs.mkdir(join(path, 'moodledata'))
    await fs.writeFile(join(path, 'moodledata', CRON_READY_MARKER), '')
    calls = []
    answers = { isGitSite: true, currentCommit: 'now', hasCommit: true }
  })
  afterEach(() => fs.rm(path, { recursive: true, force: true }))

  it('starts a running site again after the snapshot', async () => {
    await takeSnapshot(request(), steps)
    expect(calls).toEqual([
      'checkFolders',
      'clearGitLock',
      'isGitSite',
      'currentCommit',
      'stop',
      'createSnapshot',
      'startContainers',
      'finishStart'
    ])
  })

  it('leaves a stopped site stopped', async () => {
    await takeSnapshot(request(false), steps)
    expect(calls.at(-1)).toBe('createSnapshot')
  })

  it('switches a ZIP site to git, which brings its code back in a restore', async () => {
    answers.isGitSite = false
    await takeSnapshot(request(), steps)
    expect(calls).toContain('switchToGit v5.3.1')
  })

  it('refuses a site that never finished its installation', async () => {
    await fs.rm(join(path, 'moodledata', CRON_READY_MARKER))
    await expect(takeSnapshot(request(false), steps)).rejects.toThrow(
      'Start this site once, then take the snapshot.'
    )
    expect(calls).toEqual([])
  })

  it('starts the site again when the snapshot fails', async () => {
    answers.createSnapshot = new Error('disk full')
    const attempt = takeSnapshot(request(), steps)
    await expect(attempt).rejects.toThrow('disk full')
    await expect(attempt).rejects.not.toBeInstanceOf(SiteDownError)
    expect(calls.at(-1)).toBe('finishStart')
  })

  it.each([
    [undefined, 'The snapshot was saved, but the site could not start again: port in use'],
    [
      new Error('disk full'),
      'The snapshot could not be saved: disk full\nAlso, the site could not start again: port in use'
    ]
  ])('tells whether there is a snapshot when the site stays down', async (failure, message) => {
    answers.createSnapshot = failure
    answers.startContainers = new Error('port in use')
    await expect(takeSnapshot(request(), steps)).rejects.toThrow(new SiteDownError(message))
  })

  it('records a restore only after all checks, so Retry can finish it', async () => {
    await prepareRestore(request(), snapshot, steps)
    expect(calls).not.toContain('stop')
    expect(await interruptedUpdate(path)).toEqual({ from: '4.5.17', to: '', restoring: 'now' })
  })

  it.each([
    ['hasCommit', false, "no longer in the site's git repository"],
    ['isGitSite', false, 'has no git repository'],
    ['checkFolders', new Error('moodledata is a link'), 'moodledata is a link']
  ])('changes nothing when %s stops the restore', async (step, answer, message) => {
    answers[step] = answer
    await expect(prepareRestore(request(), snapshot, steps)).rejects.toThrow(message)
    expect(await interruptedUpdate(path)).toBeUndefined()
  })
})
