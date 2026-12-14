import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react'
import type { Artifact } from '@potato-cannon/shared'
import { DetailsTab } from './DetailsTab'

/**
 * The pull request and Build's notes, where Review can see them.
 *
 * At CHA-26's Review the reader asked whether Build should put a link to the pull
 * request in the card's details. Build already had: `pr:` was on the card, folded
 * under a closed Record and printed as plain text. Files attached to the card were
 * listed only inside the same fold.
 */

const state = vi.hoisted(() => ({ artifacts: [] as Artifact[] }))

vi.mock('@/hooks/queries', () => ({
  useUpdateTicket: () => ({ mutate: vi.fn(), isPending: false }),
  useTicketArtifacts: () => ({ data: state.artifacts }),
  useSessions: () => ({ data: [] }),
  useProjects: () => ({ data: [] }),
  useSessionLog: () => ({ data: null, isLoading: false }),
}))

vi.mock('@/lib/markdown', () => ({
  renderMarkdown: (text: string) => `<p>${text}</p>`,
}))

// The viewer says which artifact it was asked to open, so a test can see the click land.
vi.mock('./ArtifactViewerFull', () => ({
  ArtifactViewerFull: ({ artifact }: { artifact: Artifact | null }) =>
    artifact ? <div data-testid="viewer-open">{artifact.filename}</div> : null,
}))

vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: () => null,
}))

vi.mock('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

const PR = 'https://github.com/rdryfoos/chalkup/pull/106'
const HISTORY = [
  { phase: 'Ideas', at: '2026-12-13T21:00:00.000Z', endedAt: '2026-12-13T21:01:00.000Z' },
  { phase: 'Build', at: '2026-12-13T21:01:00.000Z', endedAt: '2026-12-13T21:05:00.000Z' },
  { phase: 'Review', at: '2026-12-13T21:05:00.000Z' },
]

function notes(phase = 'Build'): Artifact {
  return { filename: 'review-notes.md', type: 'other' as Artifact['type'], phase, versionCount: 1 }
}

function show(description: string, artifacts: Artifact[] = []) {
  state.artifacts = artifacts
  render(
    <DetailsTab projectId="proj-1" ticketId="CHA-26" description={description} history={HISTORY} />
  )
}

describe('DetailsTab - the pull request link above the story', () => {
  afterEach(() => {
    cleanup()
    state.artifacts = []
  })

  it('shows the pr: line as a link labeled with the number, opening in a new tab', () => {
    show(`pr: ${PR}\nThe story.`)
    const link = screen.getByTestId('details-pr-link')
    expect(link.textContent).toBe('PR #106')
    expect(link.getAttribute('href')).toBe(PR)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it('keeps the pr: line in the record as well', () => {
    show(`pr: ${PR}\nThe story.`)
    fireEvent.click(screen.getByTestId('record-toggle'))
    const body = screen.getByTestId('record-body')
    expect(within(body).getByText('pr:')).toBeTruthy()
  })

  it('shows no link when the card has no pr: line', () => {
    show('ids: US-5.8.1\nThe story.')
    expect(screen.queryByTestId('details-pr-link')).toBeNull()
    expect(screen.queryByTestId('details-links')).toBeNull()
  })
})

describe('DetailsTab - web addresses in the open record', () => {
  afterEach(() => cleanup())

  it('renders a record value that is a web address as a link', () => {
    show('sent-back: see https://example.test/notes/1 for why\nThe story.')
    fireEvent.click(screen.getByTestId('record-toggle'))
    const link = within(screen.getByTestId('record-body')).getByRole('link')
    expect(link.getAttribute('href')).toBe('https://example.test/notes/1')
    expect(link.getAttribute('target')).toBe('_blank')
  })

  it('leaves a plain record value as text', () => {
    show('ids: US-5.8.1, AC-5.8.1.a\nThe story.')
    fireEvent.click(screen.getByTestId('record-toggle'))
    const body = screen.getByTestId('record-body')
    expect(within(body).queryByRole('link')).toBeNull()
    expect(within(body).getByText('US-5.8.1, AC-5.8.1.a')).toBeTruthy()
  })
})

describe("DetailsTab - Build's review notes beside the pull request", () => {
  afterEach(() => {
    cleanup()
    state.artifacts = []
  })

  it('links review-notes.md from Build and opens it in the artifact viewer', () => {
    show(`pr: ${PR}\nThe story.`, [notes()])
    const button = screen.getByTestId('details-review-notes')
    expect(screen.queryByTestId('viewer-open')).toBeNull()
    fireEvent.click(button)
    expect(screen.getByTestId('viewer-open').textContent).toBe('review-notes.md')
  })

  it('shows no notes link when Build attached none', () => {
    show(`pr: ${PR}\nThe story.`)
    expect(screen.queryByTestId('details-review-notes')).toBeNull()
  })

  it('ignores a review-notes.md attached in another phase', () => {
    show(`pr: ${PR}\nThe story.`, [notes('Spec')])
    expect(screen.queryByTestId('details-review-notes')).toBeNull()
  })
})
