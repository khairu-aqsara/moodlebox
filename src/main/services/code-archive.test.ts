import { describe, expect, it, vi } from 'vitest'
import { codeCommandArgs } from './code-archive'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

describe('codeCommandArgs', () => {
  const args = codeCommandArgs('/sites/demo', 'php:8.3', ['tar', '--create', '--file=-'], 'files-1')

  it("sees only the code, without the site's mounts, settings or network", () => {
    expect(args[0]).toBe('run')
    expect(args[args.indexOf('-v') + 1]).toBe('/sites/demo/moodlecode:/code')
    expect(args.filter((arg) => arg === '-v')).toHaveLength(1)
    expect(args[args.indexOf('--network') + 1]).toBe('none')
  })

  it('runs the command itself, in a container that can be found again', () => {
    expect(args[args.indexOf('--entrypoint') + 1]).toBe('tar')
    expect(args[args.indexOf('--name') + 1]).toBe('files-1')
    expect(args.slice(args.indexOf('php:8.3') + 1)).toEqual(['--create', '--file=-'])
  })

  it('starts git outside the code, whose settings could make it run other commands', () => {
    const git = codeCommandArgs('/sites/demo', 'php:8.3', ['git', '-C', '/code'], 'git-1')
    expect(git[git.indexOf('--workdir') + 1]).toBe('/')
  })
})
