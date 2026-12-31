import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Project } from '../types'
import { ProjectCard } from './ProjectCard'

const project: Project = {
  id: 'p1',
  name: 'demo',
  moodleVersion: '5.3',
  port: 8080,
  phpMyAdminPort: 8081,
  status: 'error',
  errorMessage: 'Timeout waiting for Moodle to respond',
  path: '/sites/demo',
  createdAt: '2026-12-01T00:00:00.000Z'
}

describe('ProjectCard with an error', () => {
  it('offers Stop beside Retry, because the containers can still be running', () => {
    const html = renderToStaticMarkup(<ProjectCard project={project} />)

    expect(html).toContain('Retry')
    expect(html).toContain('aria-label="Stop Project"')
  })
})
