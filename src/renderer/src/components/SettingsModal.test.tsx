// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '../store/settings-store'
import { NewProjectModal } from './NewProjectModal'
import { SettingsModal } from './SettingsModal'

const update = vi.fn(async (changes: object) => ({
  theme: 'dark',
  workspaceFolder: '/sites',
  ...changes
}))
let saved: object

beforeEach(() => {
  saved = { theme: 'dark', workspaceFolder: '/sites' }
  vi.stubGlobal('api', {
    settings: { get: async () => saved, update, selectFolder: async () => '/other' },
    projects: {}
  })
  useSettingsStore.setState({ showDevelopmentVersions: false })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('development versions', () => {
  it('are off until the user turns them on in Settings', async () => {
    render(<SettingsModal onClose={() => {}} />)
    const box = screen.getByRole<HTMLInputElement>('checkbox')
    expect(box.checked).toBe(false)
    fireEvent.click(box)
    await act(async () => void fireEvent.click(screen.getByText('Save Changes')))
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ showDevelopmentVersions: true }))
    expect(useSettingsStore.getState().showDevelopmentVersions).toBe(true)
  })

  it('stay chosen when the user then picks a folder', async () => {
    render(<SettingsModal onClose={() => {}} />)
    fireEvent.click(screen.getByRole('checkbox'))
    await act(async () => void fireEvent.click(screen.getByLabelText('Choose workspace folder')))
    expect(screen.getByText('/other')).toBeTruthy()
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(true)
  })

  it.each([
    [undefined, false],
    [true, true]
  ])('with the setting at %s, New project lists main: %s', async (setting, listed) => {
    saved = { ...saved, showDevelopmentVersions: setting }
    await act(async () => void render(<NewProjectModal onClose={() => {}} />))
    const trigger = screen.getByRole('combobox')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const names = (await screen.findAllByRole('option')).map((option) => option.textContent)
    expect(names.some((name) => name?.startsWith('Moodle main'))).toBe(listed)
    expect(names[0]).toContain('Moodle 5.3')
  })
})
