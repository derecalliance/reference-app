// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SecretActivity } from '../types'
import { ActivityPanel } from './ActivityPanel'

const activity: SecretActivity[] = [
  {
    id: 'c',
    at: 3,
    updatedAt: 4,
    kind: 'unpairing',
    status: 'attention',
    title: 'Unpaired Bob, who never acknowledged',
    detail: 'Bob did not answer within the acknowledgement window',
    parties: [{ ref: '901', name: 'Bob', state: 'timeout' }],
    alert: { severity: 'critical', read: false, at: 4 },
    link: 'participants',
  },
  {
    id: 'b',
    at: 2,
    updatedAt: 2,
    kind: 'publishing',
    status: 'in_progress',
    title: 'Publishing v3',
    parties: [
      { ref: '902', name: 'Alex', state: 'ok' },
      { ref: '903', name: 'Carol', state: 'waiting' },
    ],
  },
  {
    id: 'a',
    at: 1,
    updatedAt: 1,
    kind: 'unpairing',
    status: 'done',
    title: 'Dave confirmed the unpair',
    alert: { severity: 'info', read: false, at: 1 },
  },
]

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function render(focusedId?: string, onMarkRead = vi.fn(), onOpenLink = vi.fn()) {
  act(() =>
    root.render(
      <ActivityPanel activity={activity} focusedId={focusedId} onMarkRead={onMarkRead} onOpenLink={onOpenLink} />,
    ),
  )
  return { onMarkRead, onOpenLink }
}

const rows = () => Array.from(host.querySelectorAll('tbody tr'))
function button(text: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === text)
  if (!found) throw new Error(`no button ${text}`)
  return found
}

describe('ActivityPanel', () => {
  it('lists every activity, newest first, with its status, counterparties and the unread alerts', () => {
    render()

    expect(rows()).toHaveLength(3)
    expect(rows()[0].textContent).toContain('Needs attention')
    expect(rows()[0].textContent).toContain('Bob: no answer')
    expect(rows()[1].textContent).toContain('Carol: waiting')
    expect(host.textContent).toContain('2 unread alerts, 1 critical')
  })

  it('filters to unread alerts, problems and what is in progress', () => {
    render()

    act(() => button('Unread').click())
    expect(rows()).toHaveLength(2)
    act(() => button('Problems').click())
    expect(rows()).toHaveLength(1)
    act(() => button('In progress').click())
    expect(rows().map(r => r.textContent)).toEqual([expect.stringContaining('Publishing v3')])
  })

  it('marks one read, all read, and opens the linked tab marking it read', () => {
    const { onMarkRead, onOpenLink } = render()

    act(() => rows()[2].querySelector('button')!.click())
    expect(onMarkRead).toHaveBeenCalledWith(['a'])

    act(() => button('Mark all read').click())
    expect(onMarkRead).toHaveBeenCalledWith('all')

    act(() => button('Open Channels').click())
    expect(onMarkRead).toHaveBeenCalledWith(['c'])
    expect(onOpenLink).toHaveBeenCalledWith('participants')
  })

  it('highlights and focuses the activity the bell opened, whatever the filter', () => {
    render('a')

    const focused = host.querySelector('.activity-row--focused')
    expect(focused?.textContent).toContain('Dave confirmed the unpair')
    expect(document.activeElement).toBe(focused)

    act(() => button('Problems').click())
    expect(rows().map(r => r.textContent)).toEqual([
      expect.stringContaining('Bob, who never acknowledged'),
      expect.stringContaining('Dave confirmed the unpair'),
    ])
  })
})
