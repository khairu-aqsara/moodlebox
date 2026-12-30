import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { spawn } from 'child_process'
import { EventEmitter } from 'events'
import { DockerService } from './docker-service'
import { DOCKER } from '../constants'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

interface FakeProcess extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  kill: ReturnType<typeof vi.fn>
}

const processes: FakeProcess[] = []

// A docker process that never exits by itself. kill() makes it close like a stopped process.
vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    const proc = new EventEmitter() as FakeProcess
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = vi.fn(() => proc.emit('close', null))
    processes.push(proc)
    return proc
  })
}))

const MINUTE = 60000

describe('DockerService timeouts', () => {
  beforeEach(() => {
    processes.length = 0
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not stop compose up while it keeps writing output, such as a slow image pull', async () => {
    const up = new DockerService().composeUp({ cwd: '/tmp' })
    const proc = processes[0]

    for (let minute = 0; minute < 12; minute++) {
      vi.advanceTimersByTime(MINUTE)
      proc.stderr.emit('data', Buffer.from(' 8a1e25ce7c4f Downloading [==>  ] 12MB/50MB\n'))
    }
    expect(proc.kill).not.toHaveBeenCalled()

    proc.emit('close', 0)
    await expect(up).resolves.toBeUndefined()
  })

  it('gives only the database extra time to stop, because cron always uses all of it', () => {
    void new DockerService().stopDatabase({ cwd: '/tmp' })
    void new DockerService().composeStop({ cwd: '/tmp' })
    const commands = vi
      .mocked(spawn)
      .mock.calls.slice(-2)
      .map(([, args]) => args.join(' '))
    expect(commands).toEqual(['compose stop --timeout 120 db', 'compose stop'])
  })

  it('waits much longer for a database that upgrades its data', async () => {
    const service = new DockerService()
    const wait = vi.spyOn(service, 'waitForHealthy').mockResolvedValue()
    const started = service.startDatabase({ cwd: '/tmp' })
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[1].join(' ')).toBe('compose up -d db')
    processes[0].emit('close', 0)
    await started
    expect(wait).toHaveBeenCalledWith('db', '/tmp', 60 * MINUTE)
  })

  it('stops waiting for a container that has exited', async () => {
    const service = new DockerService()
    const states = service as unknown as Record<string, () => Promise<unknown>>
    states.checkContainerHealth = async () => false
    states.getContainerStatus = async () => 'stopped (health: unhealthy)'
    await expect(service.waitForHealthy('db', '/tmp')).rejects.toThrow('db stopped')
  })

  it('stops compose up after the timeout with no output', async () => {
    const up = new DockerService().composeUp({ cwd: '/tmp' })
    const proc = processes[0]

    proc.stdout.emit('data', Buffer.from(' Container m51-db-1  Starting\n'))
    vi.advanceTimersByTime(DOCKER.COMPOSE_COMMAND_TIMEOUT_MS - 1)
    expect(proc.kill).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(proc.kill).toHaveBeenCalled()
    await expect(up).rejects.toThrow('Docker compose up wrote no output for 5 minutes')
  })

  it('reports Docker as unavailable when docker info does not answer', async () => {
    const info = new DockerService().checkDockerInstalled()

    vi.advanceTimersByTime(DOCKER.INFO_TIMEOUT_MS)
    expect(processes[0].kill).toHaveBeenCalled()
    await expect(info).resolves.toBe(false)
  })
})
