// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { describe, expect, it } from 'vitest'

import type { BagVersion, PairedParticipant, PendingAutoVerification, Secret } from '../types'
import {
  MAX_ACTIVITY,
  activityFromNotifications,
  autoVerificationResult,
  openActivity,
  unreadCount,
  withActivity,
  withActivityUpdate,
  withAlertsRead,
} from './activity'
import { secret as testSecret } from './testSecret'

function participant(n: number): PairedParticipant {
  return {
    id: `h${n}`,
    name: `Helper ${n}`,
    channelId: `90${n}`,
    transport: { protocol: 'https', uri: `http://localhost:5000/derec/h${n}` },
    secretShares: [],
    connectionStatus: 'paired',
  }
}

function withVersion(overrides: Partial<BagVersion>): Secret {
  const version: BagVersion = {
    version: 5,
    participantIds: ['h1', 'h2', 'h3'],
    verifiedParticipantIds: [],
    failedParticipantIds: [],
    items: [],
    rawBytes: '',
    helpers: [],
    ...overrides,
  }
  return testSecret({
    participants: [participant(1), participant(2), participant(3)],
    itemBag: { secretId: '42', threshold: 2, currentVersion: version, previousVersions: [] },
  })
}

const pending: PendingAutoVerification = {
  version: 5,
  startedAt: 0,
  reportBy: 60_000,
  channelIds: ['901', '902', '903'],
  notReachedChannelIds: [],
}

describe('secret activity', () => {
  it('adds newest first; only the ones raising an alert count as unread, and they are marked read by id or all', () => {
    let v = withActivity(testSecret(), { kind: 'pairing', status: 'done', title: 'quiet' }, 1)
    v = withActivity(v, { kind: 'unpairing', status: 'done', title: 'one', alert: 'info' }, 2)
    v = withActivity(v, { kind: 'publishing', status: 'failed', title: 'two', alert: 'critical' }, 3)

    expect(v.activity?.map(a => a.title)).toEqual(['two', 'one', 'quiet'])
    expect(unreadCount(v.activity)).toEqual({ total: 2, critical: 1 })

    v = withAlertsRead(v, [v.activity![0].id])
    expect(unreadCount(v.activity)).toEqual({ total: 1, critical: 0 })
    v = withAlertsRead(v, 'all')
    expect(unreadCount(v.activity)).toEqual({ total: 0, critical: 0 })
  })

  it('returns the same record when nothing changes', () => {
    const v = withAlertsRead(withActivity(testSecret(), { kind: 'pairing', status: 'done', title: 'one', alert: 'info' }), 'all')
    expect(withAlertsRead(v, 'all')).toBe(v)
    expect(withActivityUpdate(v, 'unpair:1', { status: 'done' })).toBe(v)
  })

  it('updates the activity in progress under a key in place, merging its counterparties', () => {
    let v = withActivity(
      testSecret(),
      {
        kind: 'publishing',
        status: 'in_progress',
        key: 'publish:v2',
        title: 'Publishing v2',
        parties: [
          { ref: '901', name: 'Alex', state: 'waiting' },
          { ref: '902', name: 'Bob', state: 'waiting' },
        ],
      },
      1,
    )
    const id = v.activity![0].id
    v = withActivityUpdate(v, 'publish:v2', { parties: [{ ref: '902', name: 'Bob', state: 'ok' }] }, 2)
    v = withActivity(v, { kind: 'publishing', status: 'done', key: 'publish:v2', title: 'Published v2', alert: 'info' }, 3)

    expect(v.activity).toHaveLength(1)
    expect(v.activity![0]).toMatchObject({
      id,
      at: 1,
      updatedAt: 3,
      status: 'done',
      title: 'Published v2',
      alert: { severity: 'info', read: false, at: 3 },
    })
    expect(v.activity![0].parties?.map(p => [p.name, p.state])).toEqual([
      ['Alex', 'waiting'],
      ['Bob', 'ok'],
    ])
    // Settled: the next activity under the key is a row of its own.
    expect(openActivity(v, 'publish:v2')).toBeUndefined()
    v = withActivity(v, { kind: 'publishing', status: 'in_progress', key: 'publish:v2', title: 'Publishing v2' }, 4)
    expect(v.activity).toHaveLength(2)
  })

  it('never lowers an alert, and raises a read one again as unread', () => {
    let v = withActivity(
      testSecret(),
      { kind: 'verification', status: 'in_progress', key: 'verify:v1', title: 'Verifying v1', alert: 'critical' },
      1,
    )
    v = withAlertsRead(v, 'all')
    v = withActivityUpdate(v, 'verify:v1', { status: 'attention', alert: 'info' }, 2)

    expect(v.activity![0].alert).toEqual({ severity: 'critical', read: false, at: 2 })
  })

  it('keeps at most the cap, dropping settled read ones before unread or running ones', () => {
    let v = withActivity(testSecret(), { kind: 'unpairing', status: 'done', title: 'oldest unread', alert: 'critical' }, 0)
    v = withActivity(v, { kind: 'publishing', status: 'in_progress', key: 'publish:v9', title: 'oldest running' }, 0)
    for (let i = 1; i <= MAX_ACTIVITY; i++) {
      v = withActivity(v, { kind: 'pairing', status: 'done', title: `quiet ${i}` }, i)
    }

    expect(v.activity).toHaveLength(MAX_ACTIVITY)
    expect(v.activity!.some(a => a.title === 'oldest unread')).toBe(true)
    expect(v.activity!.some(a => a.title === 'oldest running')).toBe(true)
    expect(v.activity!.some(a => a.title === 'quiet 1')).toBe(false)
  })

  it('carries notifications saved before the Activity tab over, read state kept', () => {
    const [activity] = activityFromNotifications([
      { id: 'n1', at: 5, severity: 'critical', title: 'Automatic verification of v2 failed', read: true, link: 'secrets' },
    ])

    expect(activity).toMatchObject({
      id: 'n1',
      at: 5,
      kind: 'verification',
      status: 'attention',
      title: 'Automatic verification of v2 failed',
      alert: { severity: 'critical', read: true, at: 5 },
      link: 'secrets',
    })
  })
})

describe('autoVerificationResult', () => {
  it('passes when every challenged helper proved its share', () => {
    const v = withVersion({
      verifiedParticipantIds: ['h1', 'h2', 'h3'],
      verifiedSubshares: { h1: 1, h2: 1, h3: 1 },
      verifiedThreshold: 2,
    })

    const result = autoVerificationResult(v, pending, 10)

    expect(result).toMatchObject({ version: 5, at: 10, passed: true })
    expect(result.summary).toBe('3/3 helpers verified, recoverable (3 of 2 subshares)')
  })

  it('fails naming each helper that did not prove its share, and why', () => {
    const v = withVersion({
      verifiedParticipantIds: ['h1'],
      verifiedSubshares: { h1: 1 },
      verifiedThreshold: 2,
      verifyRejections: [{ id: 'h2', status: 3, memo: 'unknown version' }],
    })

    const result = autoVerificationResult(v, pending)

    expect(result.passed).toBe(false)
    expect(result.summary).toContain('Helper 2 rejected it (unknown version)')
    expect(result.summary).toContain('Helper 3 did not answer')
    expect(result.summary).toContain('1/3 helpers verified, not recoverable from verified helpers alone (1 of 2 subshares)')
  })

  it('fails on an invalid proof and on a helper that could not be reached', () => {
    const v = withVersion({ verifiedParticipantIds: ['h1'], invalidProofParticipantIds: ['h2'] })

    const result = autoVerificationResult(v, { ...pending, channelIds: ['901', '902'], notReachedChannelIds: ['903'] })

    expect(result.passed).toBe(false)
    expect(result.summary).toContain("Helper 2's proof is invalid")
    expect(result.summary).toContain('Helper 3 could not be reached')
  })
})
