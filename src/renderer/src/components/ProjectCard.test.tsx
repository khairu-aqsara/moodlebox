// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Project } from '../types'
import { ProjectCard } from './ProjectCard'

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

const getInstalledRelease = vi.fn()
const checkForUpdate = vi.fn<() => Promise<unknown>>(() => new Promise(() => {}))
const update = vi.fn()
const clearUpdateResult = vi.fn()

const show = async (changes: Partial<Project> = {}): Promise<void> => {
  // act waits for the installed release, which the card reads when it appears
  await act(async () => {
    render(<ProjectCard project={{ ...project, ...changes }} />)
  })
}

/** The card's buttons from left to right, with the greyed-out ones marked. */
const buttons = (): string[] =>
  screen
    .getAllByRole<HTMLButtonElement>('button')
    .filter((button) => !['Site address and login', 'Error details'].includes(label(button)))
    .map((button) => label(button) + (button.disabled ? ' (off)' : ''))

const label = (button: HTMLElement): string =>
  button.getAttribute('aria-label') ?? button.textContent ?? ''

beforeEach(() => {
  getInstalledRelease.mockResolvedValue({ release: '5.3.1', buildDate: '2026-11-12' })
  vi.stubGlobal('api', {
    projects: {
      getInstalledRelease,
      checkForUpdate,
      cancelUpdateCheck: vi.fn(),
      update,
      clearUpdateResult
    }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('ProjectCard version', () => {
  it('marks a site on main as a development version', async () => {
    getInstalledRelease.mockResolvedValue({ release: '6.0dev', buildDate: '2026-12-15' })
    await show({ moodleVersion: 'main' })
    expect(screen.getByText('Dev')).toBeTruthy()
    expect(screen.getByText('6.0dev · built 15 Dec 2026')).toBeTruthy()
  })

  it('leaves the mark out for a stable site', async () => {
    await show()
    expect(screen.queryByText('Dev')).toBeNull()
  })
})

describe('ProjectCard buttons', () => {
  it.each<[Project['status'], string[]]>([
    [
      'ready',
      [
        'Open Moodle',
        'Open phpMyAdmin',
        'View Logs',
        'Open Folder',
        'Stop project demo',
        'Check for updates',
        'Snapshot',
        'Delete Project'
      ]
    ],
    [
      'stopped',
      ['Open Folder', 'Start project demo', 'Check for updates', 'Snapshot', 'Delete Project']
    ],
    [
      'error',
      [
        'View Logs',
        'Open Folder',
        'Stop Project',
        'Retry',
        'Check for updates (off)',
        'Snapshot',
        'Delete Project'
      ]
    ],
    [
      'stopping',
      [
        'View Logs',
        'Open Folder',
        'Stopping… (off)',
        'Check for updates (off)',
        'Snapshot (off)',
        'Delete Project (off)'
      ]
    ],
    [
      'deleting',
      [
        'Open Folder (off)',
        'Deleting… (off)',
        'Check for updates (off)',
        'Snapshot (off)',
        'Delete Project (off)'
      ]
    ]
  ])('shows the right buttons in order when %s', async (status, expected) => {
    await show({ status })
    expect(buttons()).toEqual(expected)
  })

  it.each<Project['status']>(['provisioning', 'installing', 'starting', 'waiting'])(
    'keeps the same row while %s',
    async (status) => {
      await show({ status })
      expect(buttons()).toEqual([
        'View Logs',
        'Open Folder',
        'Processing… (off)',
        'Check for updates (off)',
        'Snapshot (off)',
        'Delete Project'
      ])
    }
  )

  it('turns off everything that changes the site while it is updating', async () => {
    await show({ status: 'updating' })
    expect(buttons()).toEqual([
      'View Logs',
      'Open Folder',
      'Updating… (off)',
      'Check for updates (off)',
      'Snapshot (off)',
      'Delete Project (off)'
    ])
  })

  it.each([
    ['prepare', 'Preparing update'],
    ['snapshot', 'Saving snapshot'],
    ['code', 'Updating code'],
    ['upgrade', 'Upgrading Moodle'],
    ['restore', 'Restoring site']
  ])('names the update step %s', async (phase, text) => {
    await show({ status: 'updating', progress: { phase } })
    expect(screen.getByText(text)).toBeTruthy()
  })

  describe('update', () => {
    const start = async (): Promise<void> => {
      await show()
      fireEvent.click(screen.getByLabelText('Check for updates'))
      const button = await screen.findByText('Update to 5.3.2', { selector: 'button' })
      await act(async () => {
        fireEvent.click(button)
      })
    }
    beforeEach(() => {
      checkForUpdate.mockResolvedValueOnce({
        status: 'available',
        installed: '5.3.1',
        latest: '5.3.2',
        branch: '5.3',
        snapshotBytes: 1,
        switchesToGit: false
      })
    })

    it('closes the dialog and stays quiet when the update worked', async () => {
      update.mockResolvedValue({ status: 'updated' })
      await start()
      expect(update).toHaveBeenCalledWith('p1', undefined)
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('passes on the version that the user chose', async () => {
      checkForUpdate.mockReset()
      checkForUpdate.mockResolvedValueOnce({
        status: 'current',
        installed: '4.5.17',
        latest: '4.5.17',
        branch: '4.5',
        upgrades: {
          versions: [{ version: '5.1', release: '5.1.10', lts: false }],
          switchesToGit: false
        }
      })
      await show()
      fireEvent.click(screen.getByLabelText('Check for updates'))
      const button = await screen.findByText('Upgrade to 5.1.10', { selector: 'button' })
      await act(async () => void fireEvent.click(button))
      expect(update).toHaveBeenCalledWith('p1', '5.1')
    })

    it('shows a result that is waiting, until the user closes it', async () => {
      await show({ updateResult: { status: 'restored', installed: '5.3.1' } })
      expect(screen.getByRole('dialog').textContent).toContain('restored to 5.3.1')
      fireEvent.click(screen.getByText('Close', { selector: 'button' }))
      expect(clearUpdateResult).toHaveBeenCalledWith('p1')
    })

    it('leaves a failed restore to the error on the card', async () => {
      update.mockResolvedValue({ status: 'error' })
      await start()
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })

  it('turns Check for updates off until the site has Moodle code', async () => {
    getInstalledRelease.mockResolvedValue(undefined)
    await show()
    expect(buttons()).toContain('Check for updates (off)')
  })

  it('opens the update dialog and runs a new check each time', async () => {
    await show()
    expect(checkForUpdate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText('Check for updates'))
    expect(screen.getByRole('dialog').textContent).toContain('Checking for the latest Moodle 5.3')
    fireEvent.click(screen.getByText('Close', { selector: 'button' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByLabelText('Check for updates'))
    expect(checkForUpdate).toHaveBeenCalledTimes(2)
  })
})

describe('ProjectCard name', () => {
  const hoverName = async (scrollWidth: number): Promise<void> => {
    await show()
    const heading = screen.getByRole('heading', { name: 'demo' })
    // The test page has no layout, so set the widths the browser would report.
    Object.defineProperty(heading, 'scrollWidth', { value: scrollWidth })
    Object.defineProperty(heading, 'clientWidth', { value: 200 })
    vi.useFakeTimers()
    try {
      fireEvent.pointerMove(heading, { pointerType: 'mouse' })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
    } finally {
      vi.useRealTimers()
    }
  }

  it('shows the full name on hover when it is cut off', async () => {
    await hoverName(400)
    expect(screen.getByRole('tooltip').textContent).toBe('demo')
  })

  it('shows nothing on hover when the name fits', async () => {
    await hoverName(200)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})
