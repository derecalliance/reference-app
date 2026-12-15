// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { bagVersionOf } from '../owner/bag'
import { recoverability } from '../owner/recoverability'
import { randomId } from '../randomId'
import type {
  ActivityKind,
  ActivityLink,
  ActivityParty,
  ActivityStatus,
  AlertSeverity,
  AutoVerificationResult,
  PendingAutoVerification,
  Secret,
  SecretActivity,
} from '../types'

// ── Activity ──────────────────────────────────────────────────────────────────
//
// What happened to a secret, kept as one list: the Activity tab shows every
// entry, and the header bell the ones carrying an alert. There is no second
// list of notifications to keep in step — an alert is a field of the activity
// it is about, so opening one from the bell lands on the row that explains it.
//
// An activity that waits on counterparties — a publish round, an unpair under
// `UnpairAck::Required`, a verification — is recorded once, `in_progress`, and
// updated in place under its `key` as answers arrive, rather than written as a
// new entry per event.

/** The most activities a secret keeps; settled, read ones go first. */
export const MAX_ACTIVITY = 200

/** What recording an activity, or a change to one, takes. */
export interface ActivityInput {
  kind: ActivityKind
  status: ActivityStatus
  title: string
  detail?: string
  key?: string
  /** Counterparties to add, or to update by `ref`. */
  parties?: readonly ActivityParty[]
  link?: ActivityLink
  /** Raise an alert of this severity — unread, even if an earlier one was read. */
  alert?: AlertSeverity
}

/** A change to an activity already in progress; what it leaves out is kept. */
export type ActivityUpdate = Partial<Omit<ActivityInput, 'key' | 'kind'>>

/**
 * `secret` with `input` recorded: merged into the activity in progress under
 * its key when there is one, otherwise added as the newest.
 */
export function withActivity(secret: Secret, input: ActivityInput, now = Date.now()): Secret {
  const open = input.key ? openActivity(secret, input.key) : undefined
  if (open) return replaced(secret, open, merged(open, input, now))
  const { alert, parties, ...rest } = input
  const activity: SecretActivity = {
    id: randomId(),
    at: now,
    updatedAt: now,
    ...rest,
    ...(parties && parties.length > 0 ? { parties: [...parties] } : {}),
    ...(alert ? { alert: { severity: alert, read: false, at: now } } : {}),
  }
  return { ...secret, activity: capped([activity, ...(secret.activity ?? [])]) }
}

/**
 * `secret` with the activity in progress under `key` changed by `update`; the
 * same record when none is in progress — an answer that arrives after its
 * activity closed changes nothing.
 */
export function withActivityUpdate(
  secret: Secret,
  key: string,
  update: ActivityUpdate | ((activity: SecretActivity) => ActivityUpdate | null),
  now = Date.now(),
): Secret {
  const open = openActivity(secret, key)
  if (!open) return secret
  const change = typeof update === 'function' ? update(open) : update
  if (!change) return secret
  return replaced(secret, open, merged(open, change, now))
}

/** The activity in progress under `key`, if any. */
export function openActivity(secret: Secret, key: string): SecretActivity | undefined {
  return secret.activity?.find(a => a.key === key && a.status === 'in_progress')
}

/** The counterparties of `activity` still to answer. */
export function waitingParties(activity: SecretActivity): ActivityParty[] {
  return (activity.parties ?? []).filter(p => p.state === 'waiting')
}

/** `secret` with the alerts on `ids` — or every one — marked read. */
export function withAlertsRead(secret: Secret, ids: readonly string[] | 'all'): Secret {
  const activity = secret.activity ?? []
  const marks = (a: SecretActivity) => a.alert !== undefined && !a.alert.read && (ids === 'all' || ids.includes(a.id))
  if (!activity.some(marks)) return secret
  return {
    ...secret,
    activity: activity.map(a => (marks(a) && a.alert ? { ...a, alert: { ...a.alert, read: true } } : a)),
  }
}

export interface UnreadCount {
  total: number
  critical: number
}

export function unreadCount(activity: readonly SecretActivity[] | undefined): UnreadCount {
  let total = 0
  let critical = 0
  for (const a of activity ?? []) {
    if (!a.alert || a.alert.read) continue
    total += 1
    if (a.alert.severity === 'critical') critical += 1
  }
  return { total, critical }
}

/** The activities that raised an alert, the most recently raised first. */
export function alertedActivity(activity: readonly SecretActivity[] | undefined): SecretActivity[] {
  return (activity ?? []).filter(a => a.alert).sort((a, b) => (b.alert?.at ?? 0) - (a.alert?.at ?? 0))
}

/** Counterparties as "Alex, Bob and Carol". */
export function namesOf(parties: readonly Pick<ActivityParty, 'name'>[]): string {
  const names = parties.map(p => p.name)
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

function merged(open: SecretActivity, change: ActivityUpdate, now: number): SecretActivity {
  const { alert, parties, ...rest } = change
  const raised = alert ? { severity: strongest(open.alert?.severity, alert), read: false, at: now } : open.alert
  return {
    ...open,
    ...rest,
    updatedAt: now,
    ...(parties ? { parties: withParties(open.parties ?? [], parties) } : {}),
    ...(raised ? { alert: raised } : {}),
  }
}

/** `parties` with each of `changes` updated by `ref`, or added after them. */
function withParties(parties: readonly ActivityParty[], changes: readonly ActivityParty[]): ActivityParty[] {
  const next = [...parties]
  for (const change of changes) {
    const at = next.findIndex(p => p.ref === change.ref)
    if (at === -1) next.push(change)
    else next[at] = { ...next[at], ...change }
  }
  return next
}

function strongest(a: AlertSeverity | undefined, b: AlertSeverity): AlertSeverity {
  return a === 'critical' || b === 'critical' ? 'critical' : 'info'
}

function replaced(secret: Secret, old: SecretActivity, next: SecretActivity): Secret {
  return { ...secret, activity: (secret.activity ?? []).map(a => (a === old ? next : a)) }
}

/**
 * Newest first, at most `MAX_ACTIVITY`: the oldest settled activities with
 * nothing unread go first, then the oldest of the rest.
 */
function capped(activity: SecretActivity[]): SecretActivity[] {
  if (activity.length <= MAX_ACTIVITY) return activity
  const excess = activity.length - MAX_ACTIVITY
  const disposable = (a: SecretActivity) => a.status !== 'in_progress' && (!a.alert || a.alert.read)
  const oldestFirst = activity.filter(disposable).reverse()
  const dropped = new Set(oldestFirst.slice(0, excess).map(a => a.id))
  return activity.filter(a => !dropped.has(a.id)).slice(0, MAX_ACTIVITY)
}

/** A notification as records saved before the Activity tab carry it. */
export interface LegacyNotification {
  id: string
  at: number
  severity: AlertSeverity
  title: string
  detail?: string
  read: boolean
  link?: 'secrets'
}

/**
 * Each notification of a record saved before the Activity tab, as the
 * activity it stood for, its read state kept. Every one was raised by a
 * scheduled verification or a failed proof.
 */
export function activityFromNotifications(notifications: readonly LegacyNotification[]): SecretActivity[] {
  return notifications.map(n => ({
    id: n.id,
    at: n.at,
    updatedAt: n.at,
    kind: 'verification',
    status: n.severity === 'critical' ? 'attention' : 'done',
    title: n.title,
    ...(n.detail ? { detail: n.detail } : {}),
    alert: { severity: n.severity, read: n.read, at: n.at },
    ...(n.link ? { link: n.link } : {}),
  }))
}

/**
 * How a scheduled verification ended, read from the answers folded into the
 * bag: each challenged helper verified, refused, sent an invalid proof, or
 * said nothing before its challenge expired. It passed only if every helper
 * that holds the version proved its share.
 */
export function autoVerificationResult(
  secret: Secret,
  pending: PendingAutoVerification,
  now = Date.now(),
): AutoVerificationResult {
  const { version } = pending
  const bagVersion = bagVersionOf(secret.itemBag, version)
  const nameOf = (channelId: string) =>
    secret.participants.find(p => p.channelId === channelId)?.name ?? `channel ${channelId}`
  const idOf = (channelId: string) => secret.participants.find(p => p.channelId === channelId)?.id

  const problems: string[] = []
  let verified = 0
  for (const channelId of pending.channelIds) {
    const id = idOf(channelId)
    if (id && bagVersion?.verifiedParticipantIds.includes(id)) {
      verified += 1
      continue
    }
    const rejection = id ? bagVersion?.verifyRejections?.find(r => r.id === id) : undefined
    if (id && bagVersion?.invalidProofParticipantIds?.includes(id)) {
      problems.push(`${nameOf(channelId)}'s proof is invalid`)
    } else if (rejection) {
      problems.push(`${nameOf(channelId)} rejected it (${rejection.memo || `status ${rejection.status}`})`)
    } else {
      problems.push(`${nameOf(channelId)} did not answer within ${formatWindow(pending.reportBy - pending.startedAt)}`)
    }
  }
  for (const channelId of pending.notReachedChannelIds) problems.push(`${nameOf(channelId)} could not be reached`)

  const helpers = pending.channelIds.length + pending.notReachedChannelIds.length
  const passed = problems.length === 0
  const counted = `${verified}/${helpers} helper${helpers === 1 ? '' : 's'} verified`
  const recoverable = bagVersion ? recoverabilityText(bagVersion) : 'the version is no longer on this device'
  return {
    version,
    at: now,
    passed,
    summary: passed ? `${counted}, ${recoverable}` : `${problems.join('; ')}. ${counted}, ${recoverable}.`,
  }
}

function recoverabilityText(version: Parameters<typeof recoverability>[0]): string {
  const verdict = recoverability(version)
  if (!verdict) return 'no helper proved its share'
  if (verdict.kind === 'recoverable') return `recoverable (${verdict.verified} of ${verdict.threshold} subshares)`
  if (verdict.kind === 'short') {
    return `not recoverable from verified helpers alone (${verdict.verified} of ${verdict.threshold} subshares)`
  }
  return 'recoverability unknown'
}

/** "45 s", "5 min", "2 h": how long a run waited for its answers. */
export function formatWindow(ms: number): string {
  const secs = Math.round(ms / 1000)
  if (secs < 120) return `${secs} s`
  const mins = Math.round(secs / 60)
  return mins < 120 ? `${mins} min` : `${Math.round(mins / 60)} h`
}
