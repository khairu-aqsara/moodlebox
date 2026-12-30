// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Project, SnapshotInfo } from '../types'
import { SnapshotDialog } from './SnapshotDialog'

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
const saved = {
  release: '4.5.17',
  createdAt: new Date(2026, 11, 30, 9, 5).toISOString(),
  bytes: 850_000_000,
  complete: true
}
const none: SnapshotInfo = { needed: false, newBytes: 900_000_000, enoughSpace: true }
const withSnapshot: SnapshotInfo = { ...none, snapshot: saved }

const getSnapshot = vi.fn<(id: string) => Promise<SnapshotInfo>>()
const deleteSnapshot = vi.fn<(id: string) => Promise<void>>()
const onTake = vi.fn()
const onRestore = vi.fn()
const onClose = vi.fn()

const open = (info: SnapshotInfo, status: Project['status'] = 'stopped', hasCode = true): void => {
  getSnapshot.mockResolvedValueOnce(info)
  render(
    <SnapshotDialog
      project={{ ...project, status }}
      hasCode={hasCode}
      onTake={onTake}
      onRestore={onRestore}
      onClose={onClose}
    />
  )
}
const press = (name: string): void => void fireEvent.click(screen.getByRole('button', { name }))
const ready = (): Promise<HTMLElement> => screen.findByText(/^This site has/)
/** The dialog's own buttons, without the cross in the corner */
const names = (): (string | null)[] =>
  [...document.querySelectorAll('[role=dialog] button')]
    .map((button) => button.textContent)
    .filter((name) => ['Take snapshot', 'Restore', 'Delete'].includes(name ?? ''))

beforeEach(() => vi.stubGlobal('api', { projects: { getSnapshot, deleteSnapshot } }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe('SnapshotDialog', () => {
  it('takes the first snapshot of a site without another question', async () => {
    open(none)
    expect((await ready()).textContent).toContain('This site has no snapshot.')
    expect(screen.getByText(/900 MB/).textContent).toContain('will be unavailable')
    expect(names()).toEqual(['Take snapshot'])
    press('Take snapshot')
    expect(onTake).toHaveBeenCalledOnce()
  })

  it('shows the snapshot with its version, date and size', async () => {
    open(withSnapshot)
    expect((await ready()).textContent).toBe(
      'This site has a snapshot of Moodle 4.5.17, saved on 30 Dec 2026, 09:05 (850 MB).'
    )
    expect(names()).toEqual(['Take snapshot', 'Restore', 'Delete'])
  })

  it('asks before it replaces the snapshot', async () => {
    open(withSnapshot)
    await ready()
    press('Take snapshot')
    expect(onTake).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toContain('replaces the one from 30 Dec 2026')
    press('Replace snapshot')
    expect(onTake).toHaveBeenCalledOnce()
  })

  it('warns what is lost before it restores, and Back changes nothing', async () => {
    open(withSnapshot)
    await ready()
    press('Restore')
    expect(screen.getByRole('status').textContent).toMatch(/Moodle 4\.5\.17.*will be lost/)
    press('Back')
    expect(names()).toEqual(['Take snapshot', 'Restore', 'Delete'])
    expect(onRestore).not.toHaveBeenCalled()
    press('Restore')
    press('Restore site')
    expect(onRestore).toHaveBeenCalledOnce()
  })

  it('deletes after a question, and then shows the site without a snapshot', async () => {
    open(withSnapshot)
    await ready()
    press('Delete')
    expect(deleteSnapshot).not.toHaveBeenCalled()
    getSnapshot.mockResolvedValueOnce(none)
    deleteSnapshot.mockResolvedValueOnce()
    press('Delete snapshot')
    expect(await screen.findByText(/This site has no snapshot/)).toBeTruthy()
    expect(deleteSnapshot).toHaveBeenCalledWith('p1')
  })

  it('shows why a delete failed, and keeps the snapshot on screen', async () => {
    open(withSnapshot)
    await ready()
    press('Delete')
    deleteSnapshot.mockRejectedValueOnce(
      new Error("Error invoking remote method 'projects:deleteSnapshot': Error: no Docker")
    )
    press('Delete snapshot')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not delete the snapshot: no Docker'
    )
    expect(names()).toEqual(['Take snapshot', 'Restore', 'Delete'])
  })

  it('offers nothing while the site needs its snapshot to recover', async () => {
    open({ ...withSnapshot, needed: true }, 'error')
    expect((await ready()).textContent).toContain('Select Retry')
    expect(names()).toEqual([])
  })

  it('can restore a site with an error, but takes no snapshot of it', async () => {
    open(withSnapshot, 'error')
    await ready()
    expect(names()).toEqual(['Restore', 'Delete'])
  })

  it('can restore a site whose code is damaged, but takes no snapshot of it', async () => {
    open(withSnapshot, 'stopped', false)
    await ready()
    expect(names()).toEqual(['Restore', 'Delete'])
  })

  it("does not restore a snapshot without the site's add-ons", async () => {
    open({ ...none, snapshot: { ...saved, complete: false } })
    expect((await ready()).textContent).toContain("without the site's add-ons")
    expect(names()).toEqual(['Take snapshot', 'Delete'])
  })

  it('takes no snapshot without enough disk space', async () => {
    open({ ...none, enoughSpace: false })
    await ready()
    expect(screen.getByText(/not enough free disk space/).textContent).toContain('900 MB')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Take snapshot' }).disabled).toBe(
      true
    )
  })

  it('shows why the snapshot could not be read', async () => {
    getSnapshot.mockRejectedValueOnce(new Error('EACCES'))
    render(<SnapshotDialog project={project} hasCode {...{ onTake, onRestore, onClose }} />)
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not read the snapshot: EACCES'
    )
  })
})
