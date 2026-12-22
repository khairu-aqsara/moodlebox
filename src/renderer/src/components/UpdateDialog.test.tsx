// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Project, UpdateCheck } from '../types'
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

const open = (): void => {
  render(<UpdateDialog project={project} installedRelease="5.3.1" onClose={onClose} />)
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
      { status: 'available', installed: '5.3.1', latest: '5.3.2', branch: '5.3' },
      'Moodle 5.3.2 is available. This site is on 5.3.1.'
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

  it('closes from the Close button', () => {
    checkForUpdate.mockReturnValue(new Promise(() => {}))
    open()
    fireEvent.click(screen.getByText('Close', { selector: 'button' }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})
