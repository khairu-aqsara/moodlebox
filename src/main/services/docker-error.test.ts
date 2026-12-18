import { describe, it, expect, vi } from 'vitest'
import { DockerService } from './docker-service'

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

// Compose writes this progress to stderr before any error.
const PROGRESS = [
  ' Network m51_default  Creating',
  ' Network m51_default  Created',
  ' Volume "m51_dbdata"  Creating',
  ' Volume "m51_dbdata"  Created',
  ' Container m51-db-1  Creating',
  ' Container m51-db-1  Created',
  ' Container m51-moodle-1  Starting',
  ' Container m51-moodle-1  Error',
  ''
].join('\n')

const parse = (stderr: string): string => DockerService.parseDockerError(1, stderr, ['up', '-d'])

describe('parseDockerError', () => {
  it('reports the host port from a bind failure, not the project name digits', () => {
    const message = parse(
      PROGRESS +
        'Error response from daemon: driver failed programming external connectivity on endpoint m51-moodle-1 (3f2a): Bind for 0.0.0.0:8080 failed: port is already allocated'
    )
    expect(message).toMatch(/^Port 8080 is already in use/)
  })

  it('reports the host port from an "address already in use" error', () => {
    const message = parse(
      'Error response from daemon: Ports are not available: exposing port TCP 0.0.0.0:8443 -> 0.0.0.0:0: listen tcp4 0.0.0.0:8443: bind: address already in use'
    )
    expect(message).toMatch(/^Port 8443 is already in use/)
  })

  it('reports the host port from ":<port> failed" without 0.0.0.0', () => {
    const message = parse('Bind for [::]:8090 failed: port is already allocated')
    expect(message).toMatch(/^Port 8090 is already in use/)
  })

  it('does not classify compose progress output as a network, container or volume error', () => {
    const message = parse(PROGRESS + 'Error response from daemon: unexpected EOF')
    expect(message).toMatch(/^Docker compose up failed/)
  })

  it.each([
    [
      'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
      /^Docker daemon is not running/
    ],
    [
      'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock',
      /^Docker permission error/
    ],
    [
      'Error response from daemon: manifest for mysql:9.9 not found: manifest unknown',
      /^Docker image not found/
    ],
    [
      'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io: no such host',
      /^Docker network error/
    ],
    [
      'Error response from daemon: Conflict. The container name "/m51-db-1" is already in use by container "9a1b".',
      /^Docker container error/
    ],
    [
      'Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /Users/me/m51/config',
      /^Docker volume\/filesystem error/
    ],
    ['write /var/lib/docker/tmp/x: no space left on device', /^Insufficient disk space/]
  ])('classifies %s', (error, expected) => {
    expect(parse(PROGRESS + error)).toMatch(expected)
  })
})
