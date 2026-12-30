// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Project, UpdateCheck, UpdateResult } from '../types'
import { UpdateDialog } from './UpdateDialog'

const project: Project = {
  id: 'p1',
  name: 'demo',
  moodleVersion: '5.3',
  port: 8080,
  phpMyAdminPort: 8081,
  status: 'stopped',
  path: '/sites/demo',
  createdAt: '2026-12-01T00:00:00.000Z'
}

const checkForUpdate = vi.fn<(id: string) => Promise<UpdateCheck>>()
const cancelUpdateCheck = vi.fn()
const onClose = vi.fn()

const onUpdate = vi.fn()

const open = (outcome?: UpdateResult): void => {
  render(
    <UpdateDialog
      project={project}
      installedRelease="5.3.1"
      outcome={outcome}
      onUpdate={onUpdate}
      onClose={onClose}
    />
  )
}

const available = {
  status: 'available' as const,
  installed: '5.3.1',
  latest: '5.3.2',
  branch: '5.3',
  snapshotBytes: 850_400_000,
  switchesToGit: false
}

beforeEach(() => {
  vi.stubGlobal('api', { projects: { checkForUpdate, cancelUpdateCheck } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe('UpdateDialog', () => {
  it('shows that it is checking, for the site it was opened on', () => {
    checkForUpdate.mockReturnValue(new Promise(() => {}))
    open()
    expect(screen.getByRole('status').textContent).toBe(
      'Checking for the latest Moodle 5.3 release…'
    )
    expect(checkForUpdate).toHaveBeenCalledWith('p1')
  })

  it.each<[string, UpdateCheck, string]>([
    [
      'an available update',
      available,
      'Moodle 5.3.2 is available. This site is on 5.3.1. The site will be unavailable during ' +
        'the update. MoodleDocks saves a snapshot first (850 MB) and restores it if the update fails.'
    ],
    [
      'the snapshot size of a large site in GB',
      { ...available, snapshotBytes: 2_340_000_000 },
      'Moodle 5.3.2 is available. This site is on 5.3.1. The site will be unavailable during ' +
        'the update. MoodleDocks saves a snapshot first (2.3 GB) and restores it if the update fails.'
    ],
    [
      'a weekly build',
      { status: 'weekly', installed: '5.1.1+' },
      'This site is on 5.1.1+, a weekly build. MoodleDocks can only update sites on a point release.'
    ],
    [
      'an up-to-date site',
      { status: 'current', installed: '5.3.2', latest: '5.3.2', branch: '5.3' },
      'This site is on 5.3.2, the latest 5.3 release.'
    ],
    [
      'GitHub being unreachable',
      { status: 'unreachable' },
      'Could not reach GitHub. Check your internet connection and try again.'
    ],
    [
      'Docker being stopped',
      { status: 'no-docker' },
      'Docker is not running. Start Docker and try again.'
    ],
    [
      'any other failure',
      { status: 'failed', message: 'git ls-remote stopped before it finished (exit 137).' },
      'Could not check for updates: git ls-remote stopped before it finished (exit 137).'
    ]
  ])('reports %s', async (_case, result, text) => {
    checkForUpdate.mockResolvedValue(result)
    open()
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(text))
  })

  it('reports a check that throws', async () => {
    checkForUpdate.mockRejectedValue(new Error('Project not found'))
    open()
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'Could not check for updates: Project not found'
      )
    )
  })

  it('cancels the check when it goes away', () => {
    checkForUpdate.mockReturnValue(new Promise(() => {}))
    open()
    expect(cancelUpdateCheck).not.toHaveBeenCalled()
    cleanup()
    expect(cancelUpdateCheck).toHaveBeenCalledWith('p1')
  })

  it('says that an older site switches to git', async () => {
    checkForUpdate.mockResolvedValue({ ...available, switchesToGit: true })
    open()
    expect(
      await screen.findByText(
        'This site was installed from a ZIP file. The update also switches its code to git, ' +
          'and your files stay as they are.'
      )
    ).toBeTruthy()
  })

  it('starts the update from its button, and lets the check that comes with it run', async () => {
    checkForUpdate.mockResolvedValue(available)
    open()
    fireEvent.click(await screen.findByText('Update to 5.3.2', { selector: 'button' }))
    expect(onUpdate).toHaveBeenCalledOnce()
    cleanup()
    expect(cancelUpdateCheck).not.toHaveBeenCalled()
  })

  it.each<UpdateCheck>([
    { status: 'current', installed: '5.3.2', latest: '5.3.2', branch: '5.3' },
    { status: 'weekly', installed: '5.3.1+' },
    { status: 'unreachable' }
  ])('offers no update for $status', async (result) => {
    checkForUpdate.mockResolvedValue(result)
    open()
    await waitFor(() => expect(screen.getByRole('status').textContent).not.toContain('Checking'))
    expect(screen.queryByText(/^Update to/)).toBeNull()
  })

  it.each<[string, UpdateResult, string]>([
    [
      'a restored site',
      { status: 'restored', installed: '5.3.1' },
      'The update failed and the site was restored to 5.3.1. Select View Logs for details.'
    ],
    [
      'an update that could not start',
      { status: 'not-started', installed: '5.3.1', message: 'disk full' },
      'Could not update the site. It is still on 5.3.1. disk full'
    ],
    [
      'GitHub being unreachable when the update starts',
      { status: 'unreachable' },
      'Could not reach GitHub. Check your internet connection and try again.'
    ]
  ])('shows how an update ended: %s', (_case, outcome, text) => {
    open(outcome)
    expect(screen.getByRole('status').textContent).toBe(text)
    expect(checkForUpdate).not.toHaveBeenCalled()
  })

  it('names the files that are in the way of an update', () => {
    open({ status: 'blocked', latest: '5.3.2', files: ['lib/new.php'] })
    expect(screen.getByRole('status').textContent).toBe(
      'This site has files with the same names as new files in Moodle 5.3.2, so the update has ' +
        'stopped. Move or delete these files and try again:'
    )
    expect(screen.getByRole('listitem').textContent).toBe('lib/new.php')
  })

  it('leaves out the size when it is not known', async () => {
    checkForUpdate.mockResolvedValue({ ...available, snapshotBytes: undefined })
    open()
    expect(await screen.findByText(/saves a snapshot first and restores it/)).toBeTruthy()
  })

  it('names files in git that the update would remove', () => {
    open({ status: 'extra', files: ['mod/addon/version.php'] })
    expect(screen.getByRole('status').textContent).toBe(
      "This site's git repository has files that are not part of Moodle, such as add-ons. The " +
        'update would remove them, so it has stopped. Take these files out of git and try again:'
    )
    expect(screen.getByRole('listitem').textContent).toBe('mod/addon/version.php')
  })

  it('lists the first ten edited files', () => {
    const files = Array.from({ length: 22 }, (_, i) => `lib/file${i + 1}.php`)
    open({ status: 'edited', files })
    expect(screen.getByRole('status').textContent).toBe(
      'Some Moodle core files in this site have been edited, so the update has stopped. ' +
        'Undo these changes and try again:'
    )
    const items = screen.getAllByRole('listitem').map((item) => item.textContent)
    expect(items).toHaveLength(11)
    expect(items[9]).toBe('lib/file10.php')
    expect(items[10]).toBe('and 12 more')
  })

  it('closes from the Close button', () => {
    checkForUpdate.mockReturnValue(new Promise(() => {}))
    open()
    fireEvent.click(screen.getByText('Close', { selector: 'button' }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})
