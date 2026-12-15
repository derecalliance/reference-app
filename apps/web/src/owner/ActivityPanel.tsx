// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { useEffect, useRef, useState } from 'react'

import type { ActivityLink, ActivityParty, ActivityPartyState, ActivityStatus, SecretActivity } from '../types'
import { unreadCount } from '../secret/activity'

type ActivityFilter = 'all' | 'unread' | 'in_progress' | 'problems'

interface ActivityPanelProps {
  activity: readonly SecretActivity[]
  /**
   * The activity the header bell opened this tab on: scrolled to, focused and
   * highlighted. Shown whatever the filter, so it is never hidden by one.
   */
  focusedId?: string
  /** Mark the alerts on `ids` — or every one — read. */
  onMarkRead: (ids: readonly string[] | 'all') => void
  /** Open the tab an activity is about. */
  onOpenLink: (link: ActivityLink) => void
}

const FILTERS: readonly { id: ActivityFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'unread', label: 'Unread' },
  { id: 'problems', label: 'Problems' },
  { id: 'in_progress', label: 'In progress' },
]

const LINK_LABELS: Record<ActivityLink, string> = {
  secrets: 'Items',
  participants: 'Channels',
  recovery: 'Recovery',
  replicas: 'Replicas',
  shares: 'Shares',
  settings: 'Settings',
}

const STATUS_LABELS: Record<ActivityStatus, string> = {
  in_progress: 'In progress',
  done: 'Done',
  attention: 'Needs attention',
  failed: 'Failed',
}

const PARTY_LABELS: Record<ActivityPartyState, string> = {
  waiting: 'waiting',
  ok: 'answered',
  refused: 'refused',
  timeout: 'no answer',
  failed: 'unreachable',
}

/**
 * Everything that happened to this secret, newest first: what the owner did,
 * what counterparties answered, and what went wrong. An activity that waits on
 * counterparties is one row that follows each answer, not one row per message.
 * The rows that raised an alert are what the header bell lists; picking one
 * there opens this tab on it.
 */
export function ActivityPanel({ activity, focusedId, onMarkRead, onOpenLink }: ActivityPanelProps) {
  const [filter, setFilter] = useState<ActivityFilter>('all')
  const focusedRow = useRef<HTMLTableRowElement>(null)
  const unread = unreadCount(activity)
  const shown = activity.filter(a => a.id === focusedId || matches(a, filter))

  useEffect(() => {
    const row = focusedRow.current
    if (!row) return
    row.scrollIntoView?.({ block: 'center' })
    row.focus({ preventScroll: true })
  }, [focusedId])

  if (activity.length === 0) {
    return (
      <div className="tab-empty-state">
        <p>
          Nothing has happened yet. Pairing, publishing, verifying, unpairing and recovering are recorded here,
          with each counterparty's answer.
        </p>
      </div>
    )
  }

  return (
    <div className="card-list">
      <div className="detail-card">
        <div className="card-header">
          <span className="card-title">Activity</span>
          <span className="empty-hint">
            {unread.total === 0
              ? 'No unread alerts'
              : `${unread.total} unread alert${unread.total === 1 ? '' : 's'}${unread.critical > 0 ? `, ${unread.critical} critical` : ''}`}
          </span>
        </div>
        <div className="card-body">
          <div className="copies-toolbar">
            <div className="activity-filters" role="group" aria-label="Show">
              {FILTERS.map(f => (
                <button
                  key={f.id}
                  type="button"
                  className={`secondary small${filter === f.id ? ' activity-filter--active' : ''}`}
                  aria-pressed={filter === f.id}
                  onClick={() => setFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="secondary small"
              onClick={() => onMarkRead('all')}
              disabled={unread.total === 0}
            >
              Mark all read
            </button>
          </div>

          {shown.length === 0 ? (
            <p className="empty-hint">Nothing to show for this filter.</p>
          ) : (
            <div className="versions-table-wrap">
              <table className="versions-table activity-table">
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Status</th>
                    <th scope="col">Activity</th>
                    <th scope="col" className="versions-table__actions-th" aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {shown.map(a => {
                    const focused = a.id === focusedId
                    const unreadAlert = a.alert !== undefined && !a.alert.read
                    const link = a.link
                    return (
                      <tr
                        key={a.id}
                        ref={focused ? focusedRow : undefined}
                        tabIndex={focused ? -1 : undefined}
                        aria-current={focused || undefined}
                        className={
                          'versions-table__row' +
                          (unreadAlert ? ` activity-row--unread activity-row--${a.alert?.severity}` : '') +
                          (focused ? ' activity-row--focused' : '')
                        }
                      >
                        <td title={new Date(a.updatedAt).toLocaleString()}>{formatTime(a.at)}</td>
                        <td>
                          <span className={`activity-status activity-status--${a.status}`}>{STATUS_LABELS[a.status]}</span>
                        </td>
                        <td className="activity-table__message">
                          <span className="activity-table__title">
                            {unreadAlert && a.alert?.severity === 'critical' && (
                              <span className="visually-hidden">Critical: </span>
                            )}
                            {a.title}
                          </span>
                          {a.detail && <span className="activity-table__detail">{a.detail}</span>}
                          {a.parties && a.parties.length > 0 && <PartyList parties={a.parties} />}
                        </td>
                        <td className="versions-table__actions">
                          {link && (
                            <button
                              type="button"
                              className="secondary small"
                              onClick={() => {
                                if (unreadAlert) onMarkRead([a.id])
                                onOpenLink(link)
                              }}
                            >
                              Open {LINK_LABELS[link]}
                            </button>
                          )}
                          {unreadAlert && (
                            <button type="button" className="secondary small" onClick={() => onMarkRead([a.id])}>
                              Mark read
                            </button>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** Each counterparty of an activity and how it answered, in words as well as colour. */
function PartyList({ parties }: { parties: readonly ActivityParty[] }) {
  return (
    <ul className="activity-parties" aria-label="Counterparties">
      {parties.map(p => (
        <li key={p.ref} className={`activity-party activity-party--${p.state}`} title={p.note}>
          {p.name}: {PARTY_LABELS[p.state]}
        </li>
      ))}
    </ul>
  )
}

function matches(activity: SecretActivity, filter: ActivityFilter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'unread':
      return activity.alert !== undefined && !activity.alert.read
    case 'in_progress':
      return activity.status === 'in_progress'
    case 'problems':
      return activity.status === 'attention' || activity.status === 'failed'
  }
}

/** Today's as a time, older ones with their date. */
function formatTime(at: number): string {
  const date = new Date(at)
  const today = new Date().toDateString() === date.toDateString()
  return today
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
