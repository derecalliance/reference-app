// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import type { DeRecEvent } from '@derec-alliance/web'
import { describe, expect, it } from 'vitest'

import type { PairedParticipant, Secret } from '../../types'
import { withActivity } from '../activity'
import { secret as testSecret } from '../testSecret'
import { withoutChannel } from './pairing'
import { recordEventActivity, requestKey, type EventDelivery } from './activity'

function helper(n: number, name: string, withShares = true): PairedParticipant {
  return {
    id: `h${n}`,
    name,
    channelId: `90${n}`,
    transport: { protocol: 'https', uri: `http://localhost:5000/derec/h${n}` },
    secretShares: withShares ? [{ version: 1, status: 'confirmed', verified: true }] : [],
    connectionStatus: 'paired',
  }
}

const bob = helper(1, 'Bob')
const alex = helper(2, 'Alex')
const carol = helper(3, 'Carol')

/** Record `event` as the fold would: on the record it was folded into, from `before`. */
function record(before: Secret, event: DeRecEvent, delivery: EventDelivery = 'local', after = before): Secret {
  return recordEventActivity(before, after, event, { delivery, now: 1_000 })
}

/** Record events one after another, each folded into the record the last one left. */
function recordAll(start: Secret, ...steps: [DeRecEvent, EventDelivery?][]): Secret {
  return steps.reduce((current, [event, delivery]) => record(current, event, delivery), start)
}

/** An unpair of Bob this secret started, under `UnpairAck::Required`, waiting for Bob. */
function unpairing(): Secret {
  return record(testSecret({ participants: [bob, alex] }), { type: 'UnpairStarted', channel_id: '901', trace_id: '1' })
}

/**
 * `Unpaired` for Bob, folded as the reducer does: Bob's row is gone from the
 * record after it. `acknowledged` is what SDK 1.0 reports: whether the peer
 * answered `Ok` (or, on the responder, whether this device did).
 */
function unpaired(before: Secret, delivery: EventDelivery, acknowledged = false): Secret {
  return record(before, { type: 'Unpaired', channel_id: '901', acknowledged }, delivery, withoutChannel(before, '901'))
}

describe('activity from unpair events', () => {
  it('opens one row, waiting on the helper, when the owner unpairs', () => {
    const [row] = unpairing().activity ?? []

    expect(row).toMatchObject({ kind: 'unpairing', status: 'in_progress', title: 'Unpairing Bob' })
    expect(row.parties).toEqual([{ ref: '901', name: 'Bob', state: 'waiting' }])
    expect(row.alert).toBeUndefined()
  })

  it('settles it as confirmed, with an info alert, when the helper acknowledges', () => {
    const activity = unpaired(unpairing(), 'inbound', true).activity ?? []

    expect(activity).toHaveLength(1)
    expect(activity[0]).toMatchObject({
      status: 'done',
      title: 'Bob confirmed the unpair',
      alert: { severity: 'info', read: false },
    })
    expect(activity[0].parties?.[0].state).toBe('ok')
  })

  it('settles it as never acknowledged, with a critical alert, when the window runs out in the tick', () => {
    const [row] = unpaired(unpairing(), 'tick').activity ?? []

    expect(row).toMatchObject({
      status: 'attention',
      title: 'Unpaired Bob, who never acknowledged',
      alert: { severity: 'critical', read: false },
    })
    expect(row.detail).toContain('removed on this device alone')
    // Bob held shares: the owner is told the next version leaves him out.
    expect(row.detail).toContain('its shares of earlier versions')
    expect(row.detail).toContain('will not include Bob')
    expect(row.parties?.[0].state).toBe('timeout')
  })

  it('settles it as never acknowledged when the window ran out while processing a message', () => {
    // SDK 1.0 also sweeps a timed-out unpair from `process`: `acknowledged`
    // is what says the peer never answered, not which call reported it.
    const [row] = unpaired(unpairing(), 'inbound').activity ?? []

    expect(row).toMatchObject({ status: 'attention', title: 'Unpaired Bob, who never acknowledged' })
    expect(row.parties?.[0].state).toBe('timeout')
  })

  it('settles it quietly when this secret does not wait for an acknowledgement', () => {
    const [row] = unpaired(unpairing(), 'local').activity ?? []

    expect(row).toMatchObject({ status: 'done', title: 'Unpaired Bob' })
    expect(row.alert).toBeUndefined()
  })

  it('records a refusal as failed, with a critical alert, leaving the helper paired', () => {
    const [row] = record(unpairing(), { type: 'UnpairRejected', channel_id: '901', status: 1, memo: 'not now' }, 'inbound')
      .activity ?? []

    expect(row).toMatchObject({ status: 'failed', title: 'Bob refused the unpair', alert: { severity: 'critical' } })
    expect(row.detail).toContain('not now')
    expect(row.detail).toContain('Bob is still paired')
  })

  it('tells the owner when a helper holding shares unpaired on its own', () => {
    const before = testSecret({ participants: [bob, alex] })
    const [row] = unpaired(before, 'inbound', true).activity ?? []

    expect(row).toMatchObject({
      status: 'attention',
      title: 'Bob unpaired from this secret',
      alert: { severity: 'critical' },
    })
  })

  it('settles the request the owner accepted rather than reporting a second unpair', () => {
    const before = withActivity(testSecret({ participants: [bob] }), {
      kind: 'unpairing',
      status: 'in_progress',
      key: requestKey('unpair', '901'),
      title: 'Bob asks to unpair',
      alert: 'info',
    })
    const activity = unpaired(before, 'local', true).activity ?? []

    expect(activity).toHaveLength(1)
    expect(activity[0]).toMatchObject({ status: 'done', title: 'Unpaired from Bob at its request' })
  })

  it('ignores the recovery channels `restore` unpairs', () => {
    const before = testSecret({ participants: [bob] })
    const after = recordAll(
      before,
      [{ type: 'UnpairStarted', channel_id: '777', trace_id: '1' }],
      [{ type: 'UnpairFailed', channel_id: '777', error: 'gone' }],
      [{ type: 'Unpaired', channel_id: '777', acknowledged: false }],
    )

    expect(after.activity).toBeUndefined()
  })
})

describe('activity from a publish round', () => {
  const start = testSecret({ participants: [bob, alex, carol] })
  const started = (version: number) =>
    recordAll(
      start,
      [{ type: 'ProtectSecretStarted', channel_id: '901', version, trace_id: '1', weight: 1 }],
      [{ type: 'ProtectSecretStarted', channel_id: '902', version, trace_id: '1', weight: 1 }],
      [{ type: 'ProtectSecretStarted', channel_id: '903', version, trace_id: '1', weight: 1 }],
    )

  it('follows each helper on one row, then settles it with an info alert when all stored', () => {
    let v = started(4)
    v = record(v, { type: 'ShareConfirmed', channel_id: '901', version: 4 }, 'inbound')
    expect(v.activity?.[0].detail).toBe('1 of 3 helpers answered; waiting for Alex and Carol.')

    v = recordAll(
      v,
      [{ type: 'ShareConfirmed', channel_id: '902', version: 4 }, 'inbound'],
      [{ type: 'ShareConfirmed', channel_id: '903', version: 4 }, 'inbound'],
      [{ type: 'SharingComplete', version: 4, confirmed_count: 3, failed_count: 0, threshold_met: true }, 'inbound'],
    )

    expect(v.activity).toHaveLength(1)
    expect(v.activity?.[0]).toMatchObject({
      status: 'done',
      title: 'Published v4',
      detail: 'Bob, Alex and Carol stored their shares.',
      alert: { severity: 'info' },
    })
  })

  it('names the helper that timed out and the one that refused', () => {
    const v = recordAll(
      started(5),
      [{ type: 'ShareConfirmed', channel_id: '901', version: 5 }, 'inbound'],
      [{ type: 'ShareConfirmed', channel_id: '902', version: 5 }, 'inbound'],
      [{ type: 'ShareRejected', channel_id: '903', version: 5, reason: 'TimedOut', status: 0, memo: '' }, 'tick'],
      [{ type: 'SharingComplete', version: 5, confirmed_count: 2, failed_count: 1, threshold_met: true }, 'tick'],
    )
    const [row] = v.activity ?? []

    expect(row).toMatchObject({ status: 'attention', alert: { severity: 'critical' } })
    expect(row.detail).toContain('Carol did not answer in time')
    expect(row.parties?.find(p => p.name === 'Carol')?.state).toBe('timeout')
  })

  it('records a round below threshold as not published', () => {
    const v = recordAll(
      started(6),
      [{ type: 'ShareRejected', channel_id: '901', version: 6, reason: 'Refused', status: 1, memo: 'full' }, 'inbound'],
      [{ type: 'SharingComplete', version: 6, confirmed_count: 0, failed_count: 3, threshold_met: false }, 'tick'],
    )
    const [row] = v.activity ?? []

    expect(row).toMatchObject({ status: 'failed', title: 'v6 was not published', alert: { severity: 'critical' } })
    expect(row.detail).toContain('Bob refused')
    expect(row.detail).toContain('Alex did not answer in time')
  })

  it('does not reset a helper that already answered when the start events are recorded twice', () => {
    let v = record(started(7), { type: 'ShareConfirmed', channel_id: '901', version: 7 }, 'inbound')
    v = record(v, { type: 'ProtectSecretStarted', channel_id: '901', version: 7, trace_id: '1', weight: 1 })

    expect(v.activity?.[0].parties?.find(p => p.ref === '901')?.state).toBe('ok')
  })
})

describe('activity from a verification', () => {
  const start = testSecret({ participants: [bob, alex] })

  it('settles once every helper answered, critically when one refused', () => {
    const v = recordAll(
      start,
      [{ type: 'VerifySharesStarted', channel_id: '901', version: 2, trace_id: '1' }],
      [{ type: 'VerifySharesStarted', channel_id: '902', version: 2, trace_id: '1' }],
      [{ type: 'ShareVerified', channel_id: '901', version: 2 }, 'inbound'],
      [{ type: 'ShareVerifyRejected', channel_id: '902', version: 2, status: 1, memo: 'no share' }, 'inbound'],
    )
    const [row] = v.activity ?? []

    expect(row).toMatchObject({
      status: 'attention',
      title: 'Verification of v2 found problems',
      alert: { severity: 'critical' },
    })
    expect(row.detail).toContain('Alex refused')
    expect(row.detail).toContain('Bob proved its share')
  })

  it('raises a critical alert at once for an invalid proof', () => {
    const v = recordAll(
      start,
      [{ type: 'VerifySharesStarted', channel_id: '901', version: 2, trace_id: '1' }],
      [{ type: 'VerifySharesStarted', channel_id: '902', version: 2, trace_id: '1' }],
      [{ type: 'ShareVerifyInvalid', channel_id: '901', version: 2 }, 'inbound'],
    )
    const [row] = v.activity ?? []

    expect(row.status).toBe('in_progress')
    expect(row.alert).toMatchObject({ severity: 'critical', read: false })
  })

  it('leaves a scheduled run for its own report to settle', () => {
    const v = recordAll(
      testSecret({
        participants: [bob],
        pendingAutoVerification: { version: 2, startedAt: 0, reportBy: 1, channelIds: ['901'], notReachedChannelIds: [] },
      }),
      [{ type: 'VerifySharesStarted', channel_id: '901', version: 2, trace_id: '1' }],
      [{ type: 'ShareVerified', channel_id: '901', version: 2 }, 'inbound'],
    )

    expect(v.activity?.[0].status).toBe('in_progress')
  })
})

describe('activity from a recovery', () => {
  it('settles the recovery with the decision, naming who timed out', () => {
    const start = testSecret({
      participants: [bob, alex],
      recoveryProgress: { secretId: '42', version: 3, sharesReceived: 0, totalRequested: 2, error: null },
    })
    const v = recordAll(
      start,
      [{ type: 'RecoverSecretStarted', channel_id: '901', version: 3, trace_id: '1' }],
      [{ type: 'RecoverSecretStarted', channel_id: '902', version: 3, trace_id: '1' }],
      [{ type: 'RecoveryShareReceived', channel_id: '901', shares_received: 1 }, 'inbound'],
      [{ type: 'RecoverSecretFailed', channel_id: '902', version: 3, reason: 'TimedOut', error: 'timed out' }, 'tick'],
      [{ type: 'RecoveryIncomplete', secret_id: '42', version: 3, shares_received: 1 }, 'tick'],
    )
    const [row] = v.activity ?? []

    expect(row).toMatchObject({ status: 'failed', title: 'Recovery of v3 failed', alert: { severity: 'critical' } })
    expect(row.detail).toContain('Alex did not answer in time')
  })
})
