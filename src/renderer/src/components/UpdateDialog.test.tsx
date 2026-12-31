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
  describe('with main', () => {
    const main = { version: 'main', release: '6.0dev (Build: 20261215)', lts: false }
    const current = { status: 'current' as const, installed: '5.3.2', latest: '5.3.2' }
    const show = async (check: UpdateCheck): Promise<string> => {
      checkForUpdate.mockResolvedValue(check)
      open()
      await waitFor(() => expect(screen.queryByText(/Checking/)).toBeNull())
      return document.body.textContent ?? ''
    }

    it('warns before a stable site moves to main', async () => {
      const upgrades = { versions: [main], switchesToGit: false }
      const text = await show({ ...current, branch: '5.3', upgrades })
      expect(text).toContain('Main: Moodle 6.0dev (Build: 20261215)')
      expect(text).toContain('It changes every week and can break.')
      fireEvent.click(screen.getByText('Upgrade to 6.0dev (Build: 20261215)'))
      expect(onUpdate).toHaveBeenCalledWith('main')
    })

    it('says that a newer build of main closes the way to a stable version', async () => {
      const stable = { version: '6.0', release: '6.0', lts: false }
      const upgrades = { versions: [stable, main], switchesToGit: false }
      await show({ ...current, installed: '6.0dev (1)', branch: 'main', upgrades })
      expect(screen.getByRole('status').textContent).toContain('This site is on 6.0dev (1). You')
      expect(screen.queryByText(/can no longer move/)).toBeNull()
      fireEvent.click(screen.getByLabelText(/Main/))
      expect(screen.getByText(/can no longer move/)).toBeTruthy()
    })

    it('reports a site on the latest build', async () => {
      await show({ ...current, installed: '6.0dev', latest: '6.0dev', branch: 'main' })
      expect(screen.getByRole('status').textContent).toBe(
        'This site is on 6.0dev, the latest build of main.'
      )
    })
  })

  it('shows that it is checking, for the site it was opened on', () => {
    checkForUpdate.mockReturnValue(new Promise(() => {}))
    open()
    expect(screen.getByRole('status').textContent).toBe(
      'Checking for the latest Moodle 5.3 release…'
    )
    expect(checkForUpdate).toHaveBeenCalledWith('p1')
  })

  it('says that the update replaces the snapshot the site has', async () => {
    const replaces = new Date(2026, 11, 30, 9, 5).toISOString()
    checkForUpdate.mockResolvedValue({ ...available, replaces })
    open()
    expect(await screen.findByText(/replaces the one from/)).toHaveProperty(
      'textContent',
      'The new snapshot replaces the one from 30 Dec 2026, 09:05.'
    )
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
      'Some files in this site are in the way of Moodle 5.3.2, so the update has stopped. ' +
        'Move or delete these files and try again:'
    )
    expect(screen.getByRole('listitem').textContent).toBe('lib/new.php')
  })

  describe('on the highest point release', () => {
    const current = {
      status: 'current' as const,
      installed: '4.5.17',
      latest: '4.5.17',
      branch: '4.5',
      upgrades: {
        versions: [
          { version: '5.1', release: '5.1.10', lts: false },
          { version: '5.3', release: '5.3.2', lts: true }
        ],
        snapshotBytes: 189_000_000,
        switchesToGit: false,
        addOns: ['local/mine', 'mod/board']
      }
    }
    const choose = async (): Promise<HTMLInputElement[]> =>
      (await screen.findAllByRole('radio')) as HTMLInputElement[]

    it('offers the very next version first, and marks LTS versions', async () => {
      checkForUpdate.mockResolvedValue(current)
      open()
      const radios = await choose()
      expect(radios.map((radio) => radio.checked)).toEqual([true, false])
      expect(screen.getByLabelText('Moodle 5.1.10')).toBe(radios[0])
      expect(screen.getByLabelText('Moodle 5.3.2 (LTS)')).toBe(radios[1])
      expect(screen.getByRole('status').textContent).toBe(
        'This site is on 4.5.17, the latest 4.5 release. You can upgrade it to a newer version:'
      )
      expect(
        screen.getByText(
          'The site will be unavailable during the upgrade. MoodleDocks saves a snapshot first ' +
            '(189 MB) and restores it if the upgrade fails.'
        )
      ).toBeTruthy()
    })

    it('upgrades to the version the user chose', async () => {
      checkForUpdate.mockResolvedValue(current)
      open()
      fireEvent.click((await choose())[1])
      fireEvent.click(screen.getByText('Upgrade to 5.3.2', { selector: 'button' }))
      expect(onUpdate).toHaveBeenCalledWith('5.3')
    })

    it('names the add-ons, which can stop an upgrade', async () => {
      checkForUpdate.mockResolvedValue(current)
      open()
      await choose()
      expect(
        screen.getByText(
          'Check that these add-ons support the new version. They can stop the upgrade:'
        )
      ).toBeTruthy()
      expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
        'local/mine',
        'mod/board'
      ])
    })

    it('says that the upgrade updates the Docker settings of an old site', async () => {
      const text =
        'This site was created with an older version of MoodleDocks. The upgrade also updates ' +
        'its Docker settings.'
      checkForUpdate.mockResolvedValueOnce(current)
      open()
      await choose()
      expect(screen.queryByText(text)).toBeNull()
      cleanup()
      checkForUpdate.mockResolvedValue({
        ...current,
        upgrades: { ...current.upgrades, updatesDocker: true }
      })
      open()
      await choose()
      expect(screen.getByText(text)).toBeTruthy()
    })

    const removal = /Chat and Survey/
    it('warns that Moodle 5.0 removed two activities', async () => {
      checkForUpdate.mockResolvedValue(current)
      open()
      await choose()
      expect(screen.getByText(removal).textContent).toBe(
        'Moodle 5.0 removed the Chat and Survey activities. The upgrade deletes these ' +
          'activities and their data from your courses.'
      )
    })

    it('does not warn about them for an upgrade to a version that still has them', async () => {
      const versions = [
        { version: '4.5', release: '4.5.17', lts: true },
        ...current.upgrades.versions
      ]
      checkForUpdate.mockResolvedValue({
        ...current,
        installed: '4.4.12',
        branch: '4.4',
        upgrades: { ...current.upgrades, versions }
      })
      open()
      const radios = await choose()
      expect(screen.queryByText(removal)).toBeNull()
      fireEvent.click(radios[1])
      expect(screen.getByText(removal)).toBeTruthy()
    })

    it('does not warn about them on a site that is past Moodle 5.0', async () => {
      checkForUpdate.mockResolvedValue({ ...current, installed: '5.1.10', branch: '5.1' })
      open()
      await choose()
      expect(screen.queryByText(removal)).toBeNull()
    })

    it('says nothing about add-ons when there are none', async () => {
      checkForUpdate.mockResolvedValue({
        ...current,
        upgrades: { ...current.upgrades, addOns: [] }
      })
      open()
      await choose()
      expect(screen.queryByText(/add-ons/)).toBeNull()
    })

    it('gives general advice for a ZIP site, whose add-ons are not known yet', async () => {
      const upgrades = { ...current.upgrades, addOns: undefined }
      checkForUpdate.mockResolvedValue({
        ...current,
        upgrades: { ...upgrades, switchesToGit: true }
      })
      open()
      await choose()
      expect(
        screen.getByText(
          'If you installed add-ons, check that they support the new version. They can stop the upgrade.'
        )
      ).toBeTruthy()
      expect(screen.getByText(/installed from a ZIP file/)).toBeTruthy()
    })

    it('offers nothing after an update found the site current', () => {
      open(current)
      expect(screen.queryByRole('radio')).toBeNull()
      expect(screen.getByRole('status').textContent).toBe(
        'This site is on 4.5.17, the latest 4.5 release.'
      )
    })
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
