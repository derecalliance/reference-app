// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { VERSION_CONFLICT_STATUS } from '../../owner/protocol'
import { isShareTarget } from '../../ownerPairing'
import type { ActivityParty, ActivityPartyState, Secret, SecretActivity } from '../../types'
import {
  namesOf,
  openActivity,
  waitingParties,
  withActivity,
  withActivityUpdate,
  type ActivityInput,
} from '../activity'
import type { EventOf, EventType } from './context'
import { statusName } from './failures'
import { CORRUPTION_ADVICE, CORRUPTION_TEXT } from './recovery'

// ── Activity from protocol events ───────────────────────────────────────────
//
// Every event, mapped to what it adds to the Activity tab. Exhaustive like the
// fold's own table: an SDK upgrade that adds an event fails to compile here
// until someone decides whether the owner should hear about it.
//
// Alerts follow one rule. A counterparty's answer to something the owner is
// waiting on raises an `info` alert — the helper confirmed the unpair, every
// share of v4 was stored. A timeout, a refusal, a failure, or a counterparty
// acting on its own in a way the owner must know about raises a `critical`
// one. What the owner did themselves, and housekeeping, is recorded quietly.

/**
 * Which path delivered an event, which is sometimes all that tells its
 * meaning apart. The library reports an unpair the helper acknowledged and one
 * whose acknowledgement window ran out as the same `Unpaired`: the first
 * arrives with the helper's message, the second from `tick()`.
 */
export type EventDelivery = 'inbound' | 'tick' | 'local'

export interface ActivityContext {
  delivery: EventDelivery
  now: number
}

type Recorder<K extends EventType> = (before: Secret, after: Secret, event: EventOf<K>, ctx: ActivityContext) => Secret
type Recorders = { [K in EventType]: Recorder<K> }
type AnyRecorder = (before: Secret, after: Secret, event: unknown, ctx: ActivityContext) => Secret

/**
 * `after` — the record `event` was folded into — with what the event adds to
 * its activity. `before` is the record it was folded from, which still names
 * a helper an unpair has just removed.
 */
export function recordEventActivity(
  before: Secret,
  after: Secret,
  event: { type: EventType },
  ctx: ActivityContext,
): Secret {
  // Sound for the same reason as `foldEvent`'s cast: the table maps each type
  // to the recorder for that type.
  const record = RECORDERS[event.type] as AnyRecorder | undefined
  return record ? record(before, after, event, ctx) : after
}

/** An event with nothing to add to the Activity tab. */
const nothing = (_before: Secret, after: Secret): Secret => after

const RECORDERS: Recorders = {
  // ── Pairing ───────────────────────────────────────────────────────────────

  // Recorded by `startPairing`, which knows the peer's name; one started
  // anywhere else is recorded once it completes.
  PairingStarted: nothing,

  PairingCompleted: (before, after, event, ctx) => {
    const isPaired = (s: Secret) =>
      s.participants.some(p => p.channelId === event.channel_id && p.connectionStatus === 'paired')
    // Only on the transition to paired: a redelivered event records nothing.
    if (isPaired(before) || !isPaired(after)) return after
    const name = nameOn(after, event.channel_id)
    // A request the owner just accepted.
    const asked = requestKey('pair', event.pairing_channel_id)
    if (openActivity(after, asked)) {
      return withActivityUpdate(after, asked, { status: 'done', title: `Paired with ${name}`, detail: undefined }, ctx.now)
    }
    const key = pairingKey(event.pairing_channel_id)
    if (openActivity(after, key)) {
      return withActivityUpdate(
        after,
        key,
        {
          status: 'done',
          title: `Paired with ${name}`,
          detail: `${name} accepted the pairing.`,
          parties: [{ ref: event.pairing_channel_id, name, state: 'ok' }],
          alert: 'info',
        },
        ctx.now,
      )
    }
    return withActivity(
      after,
      { kind: 'pairing', status: 'done', title: `Paired with ${name}`, link: 'participants', key },
      ctx.now,
    )
  },

  PrePairRejected: (before, after, event, ctx) =>
    settleOrRecord(after, pairingKey(event.channel_id), {
      kind: 'pairing',
      status: 'failed',
      title: `${nameOn(before, event.channel_id)} refused the pre-pairing key exchange`,
      detail: refusal(event),
      link: 'participants',
      alert: 'critical',
    }, ctx),

  PairingRefused: (_before, after, event, ctx) =>
    withActivity(
      after,
      {
        kind: 'pairing',
        status: 'failed',
        title: 'Refused an incoming pairing request',
        detail: `${event.message} The requester was told why.`,
        link: 'participants',
        alert: 'info',
      },
      ctx.now,
    ),

  ReplicaPaired: nothing,

  // ── Unpairing ─────────────────────────────────────────────────────────────

  UnpairStarted: (before, after, event, ctx) => {
    // `restore` unpairs every recovery channel; only a paired peer is news.
    const peer = before.participants.find(p => p.channelId === event.channel_id)
    if (!peer) return after
    return startActivity(
      after,
      {
        kind: 'unpairing',
        status: 'in_progress',
        key: unpairKey(event.channel_id),
        title: `Unpairing ${peer.name}`,
        detail: `Waiting for ${peer.name} to acknowledge.`,
        link: 'participants',
      },
      { ref: event.channel_id, name: peer.name, state: 'waiting' },
      ctx,
    )
  },

  Unpaired: (before, after, event, ctx) => {
    const peer = before.participants.find(p => p.channelId === event.channel_id)
    const name = peer?.name ?? `the peer on channel ${event.channel_id}`
    const heldShares = peer !== undefined && isShareTarget(peer) && peer.secretShares.length > 0
    const sharesNote = heldShares ? ` The next version, published to the helpers that remain, will not include ${name}.` : ''
    const party = (state: ActivityPartyState): ActivityParty => ({ ref: event.channel_id, name, state })

    // The owner's own unpair. `acknowledged` (SDK 1.0) says whether the peer
    // answered; without it, an unpair finished by `process` or `tick` is one
    // the peer let time out, and one finished in the same call is
    // `UnpairAck::NotRequired`, which asks for no answer.
    const ownKey = unpairKey(event.channel_id)
    if (openActivity(after, ownKey)) {
      if (!event.acknowledged && (ctx.delivery === 'tick' || ctx.delivery === 'inbound')) {
        return withActivityUpdate(
          after,
          ownKey,
          {
            status: 'attention',
            title: `Unpaired ${name}, who never acknowledged`,
            detail:
              `${name} did not answer within the acknowledgement window, so the channel was removed on ` +
              `this device alone. ${name} may still hold its side of the channel` +
              `${heldShares ? ' and its shares of earlier versions' : ''}.${sharesNote}`,
            parties: [party('timeout')],
            alert: 'critical',
          },
          ctx.now,
        )
      }
      if (event.acknowledged) {
        return withActivityUpdate(
          after,
          ownKey,
          {
            status: 'done',
            title: `${name} confirmed the unpair`,
            detail: `${name} acknowledged and removed its side of the channel.${sharesNote}`,
            parties: [party('ok')],
            alert: 'info',
          },
          ctx.now,
        )
      }
      // `UnpairAck::NotRequired`: removed in the same call, without an answer.
      return withActivityUpdate(
        after,
        ownKey,
        {
          status: 'done',
          title: `Unpaired ${name}`,
          detail: `This secret does not wait for an acknowledgement, so the channel was removed at once.${sharesNote}`,
          parties: [party('ok')],
        },
        ctx.now,
      )
    }

    // Recovery channels `restore` tears down are no one's business.
    if (!peer) return after

    // The peer's own unpair, confirmed by the owner a moment ago…
    const asked = requestKey('unpair', event.channel_id)
    if (openActivity(after, asked)) {
      return withActivityUpdate(
        after,
        asked,
        { status: 'done', title: `Unpaired from ${name} at its request`, detail: sharesNote.trim() || undefined },
        ctx.now,
      )
    }
    // …or accepted automatically, which the owner has not seen yet.
    return withActivity(
      after,
      {
        kind: 'unpairing',
        status: heldShares ? 'attention' : 'done',
        title: `${name} unpaired from this secret`,
        detail: `${name} asked to unpair and this secret accepts that automatically.${sharesNote}`,
        link: 'participants',
        alert: heldShares ? 'critical' : 'info',
      },
      ctx.now,
    )
  },

  UnpairRejected: (before, after, event, ctx) => {
    const name = nameOn(before, event.channel_id)
    return settleOrRecord(
      after,
      unpairKey(event.channel_id),
      {
        kind: 'unpairing',
        status: 'failed',
        title: `${name} refused the unpair`,
        detail: `${refusal(event)}. ${name} is still paired.`,
        parties: [{ ref: event.channel_id, name, state: 'refused', note: refusal(event) }],
        link: 'participants',
        alert: 'critical',
      },
      ctx,
    )
  },

  // `restore` reports one per recovery channel whose helper has gone away;
  // only the owner's own unpair is news.
  UnpairFailed: (before, after, event, ctx) => {
    const name = nameOn(before, event.channel_id)
    return withActivityUpdate(
      after,
      unpairKey(event.channel_id),
      {
        status: 'failed',
        title: `The unpair could not be sent to ${name}`,
        detail: event.error,
        parties: [{ ref: event.channel_id, name, state: 'failed', note: event.error }],
        alert: 'critical',
      },
      ctx.now,
    )
  },

  // ── Identity updates ──────────────────────────────────────────────────────

  UpdateChannelInfoStarted: (before, after, event, ctx) =>
    startActivity(
      after,
      {
        kind: 'identity',
        status: 'in_progress',
        key: IDENTITY_KEY,
        title: 'Announcing your new name or endpoint',
        link: 'participants',
      },
      { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'waiting' },
      ctx,
    ),

  UpdateChannelInfoFailed: (before, after, event, ctx) =>
    identityAnswer(after, { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'failed', note: event.error }, ctx),

  ChannelInfoUpdateRejected: (before, after, event, ctx) =>
    identityAnswer(
      after,
      { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'refused', note: refusal(event) },
      ctx,
    ),

  ChannelInfoUpdated: (before, after, event, ctx) => {
    const open = openActivity(after, IDENTITY_KEY)
    if (open?.parties?.some(p => p.ref === event.channel_id && p.state === 'waiting')) {
      return identityAnswer(after, { ref: event.channel_id, name: nameOn(after, event.channel_id), state: 'ok' }, ctx)
    }
    const was = before.participants.find(p => p.channelId === event.channel_id)
    const now = after.participants.find(p => p.channelId === event.channel_id)
    if (!was || !now || was === now) return after
    const renamed = was.name !== now.name
    return withActivity(
      after,
      {
        kind: 'identity',
        status: 'done',
        title: renamed ? `${was.name} is now called ${now.name}` : `${now.name} moved to a new endpoint`,
        link: 'participants',
      },
      ctx.now,
    )
  },

  // ── Publishing ────────────────────────────────────────────────────────────

  ProtectSecretStarted: (before, after, event, ctx) =>
    startActivity(
      after,
      {
        kind: 'publishing',
        status: 'in_progress',
        key: publishKey(event.version),
        title: `Publishing v${event.version}`,
        link: 'secrets',
      },
      { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'waiting' },
      ctx,
    ),

  ProtectSecretFailed: (before, after, event, ctx) =>
    publishAnswer(after, event.version, {
      ref: event.channel_id,
      name: nameOn(before, event.channel_id),
      state: 'failed',
      note: event.error,
    }, ctx),

  ShareConfirmed: (before, after, event, ctx) =>
    publishAnswer(after, event.version, { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'ok' }, ctx),

  ShareRejected: (before, after, event, ctx) =>
    publishAnswer(after, event.version, {
      ref: event.channel_id,
      name: nameOn(before, event.channel_id),
      state: event.reason === 'TimedOut' ? 'timeout' : 'refused',
      note: event.reason === 'TimedOut' ? undefined : refusal(event),
    }, ctx),

  SharingComplete: (_before, after, event, ctx) => {
    const key = publishKey(event.version)
    const open = openActivity(after, key)
    // Already settled here — rolled back by the app's own backstop before the
    // library closed the round.
    if (!open && after.activity?.some(a => a.key === key)) return after
    // Whoever has not answered by now never will.
    const parties = (open?.parties ?? []).map(p => (p.state === 'waiting' ? { ...p, state: 'timeout' as const } : p))
    const problems = partyProblems(parties)
    const stored = parties.filter(p => p.state === 'ok')
    const settled: ActivityInput = event.threshold_met
      ? event.failed_count === 0
        ? {
            kind: 'publishing',
            status: 'done',
            title: `Published v${event.version}`,
            detail: stored.length > 0 ? `${namesOf(stored)} stored ${stored.length === 1 ? 'its share' : 'their shares'}.` : undefined,
            alert: 'info',
          }
        : {
            kind: 'publishing',
            status: 'attention',
            title: `Published v${event.version}, but not every helper stored its share`,
            detail: `${problems || `${event.failed_count} helper(s) did not store a share`}. The version is recoverable without them.`,
            alert: 'critical',
          }
      : {
          kind: 'publishing',
          status: 'failed',
          title: `v${event.version} was not published`,
          detail:
            `Too few helpers stored their shares to reach the threshold, so the secret stays at the version before. ` +
            (problems ? `${problems}.` : ''),
          alert: 'critical',
        }
    return settleOrRecord(after, key, { ...settled, parties, link: 'secrets' }, ctx)
  },

  // ── Verification ──────────────────────────────────────────────────────────

  VerifySharesStarted: (before, after, event, ctx) =>
    startActivity(
      after,
      {
        kind: 'verification',
        status: 'in_progress',
        key: verifyKey(event.version),
        title: `Verifying v${event.version}`,
        link: 'secrets',
      },
      { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'waiting' },
      ctx,
    ),

  VerifySharesFailed: (before, after, event, ctx) =>
    verifyAnswer(after, event.version, {
      ref: event.channel_id,
      name: nameOn(before, event.channel_id),
      state: 'failed',
      note: event.error,
    }, ctx),

  ShareVerified: (before, after, event, ctx) =>
    verifyAnswer(after, event.version, { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'ok' }, ctx),

  ShareVerifyRejected: (before, after, event, ctx) =>
    verifyAnswer(after, event.version, {
      ref: event.channel_id,
      name: nameOn(before, event.channel_id),
      state: 'refused',
      note: refusal(event),
    }, ctx),

  // A damaged or dishonest helper is news at once, not when the round ends.
  ShareVerifyInvalid: (before, after, event, ctx) => {
    const name = nameOn(before, event.channel_id)
    const party: ActivityParty = { ref: event.channel_id, name, state: 'failed', note: 'its proof does not match' }
    const flagged = withActivityUpdate(after, verifyKey(event.version), { alert: 'critical' }, ctx.now)
    if (flagged !== after) return verifyAnswer(flagged, event.version, party, ctx)
    return withActivity(
      after,
      {
        kind: 'verification',
        status: 'attention',
        title: `${name}'s share of v${event.version} failed verification`,
        detail: 'Its proof does not match the share this secret sent. Consider unpairing it and publishing a new version.',
        parties: [party],
        link: 'secrets',
        alert: 'critical',
      },
      ctx.now,
    )
  },

  // ── Recovery ──────────────────────────────────────────────────────────────

  DiscoveryStarted: (before, after, event, ctx) =>
    startActivity(
      after,
      {
        kind: 'recovery',
        status: 'in_progress',
        key: DISCOVERY_KEY,
        title: 'Asking helpers which versions they hold',
        link: 'recovery',
      },
      { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'waiting' },
      ctx,
    ),

  DiscoveryFailed: (before, after, event, ctx) =>
    discoveryAnswer(after, { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'failed', note: event.error }, ctx),

  SecretsDiscovered: (before, after, event, ctx) => {
    const versions = event.secrets.reduce((sum, s) => sum + s.versions.length, 0)
    return discoveryAnswer(after, {
      ref: event.channel_id,
      name: nameOn(before, event.channel_id),
      state: 'ok',
      note: versions === 0 ? 'holds nothing for this secret' : `holds ${versions} version${versions === 1 ? '' : 's'}`,
    }, ctx)
  },

  RecoverSecretStarted: (before, after, event, ctx) =>
    startActivity(
      after,
      {
        kind: 'recovery',
        status: 'in_progress',
        key: recoverKey(event.version),
        title: `Recovering v${event.version}`,
        link: 'recovery',
      },
      { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'waiting' },
      ctx,
    ),

  RecoveryShareReceived: (before, after, event, ctx) => {
    const version = before.recoveryProgress?.version
    if (version === undefined) return after
    return recoveryAnswer(after, version, { ref: event.channel_id, name: nameOn(before, event.channel_id), state: 'ok' }, ctx)
  },

  RecoveryShareRefused: (before, after, event, ctx) =>
    recoveryAnswer(after, event.version, {
      ref: event.channel_id,
      name: nameOn(before, event.channel_id),
      state: 'refused',
      note: refusal(event),
    }, ctx),

  RecoverSecretFailed: (before, after, event, ctx) =>
    recoveryAnswer(after, event.version, {
      ref: event.channel_id,
      name: nameOn(before, event.channel_id),
      state: event.reason === 'TimedOut' ? 'timeout' : 'failed',
      note: event.reason === 'TimedOut' ? undefined : event.error,
    }, ctx),

  RecoveryShareCorrupted: (before, after, event, ctx) => {
    const name = nameOn(before, event.channel_id)
    const party: ActivityParty = { ref: event.channel_id, name, state: 'failed', note: 'sent a corrupted share' }
    const flagged = withActivityUpdate(
      after,
      recoverKey(event.version),
      { parties: [party], alert: 'critical' },
      ctx.now,
    )
    // `Forged` arrives with the decision, after the recovery's row closed.
    return withActivity(
      flagged,
      {
        kind: 'recovery',
        status: 'attention',
        title: `${name} sent a corrupted share of v${event.version}`,
        detail: `It sent ${CORRUPTION_TEXT[event.reason]}, which was set aside. ${CORRUPTION_ADVICE[event.reason]}`,
        link: 'participants',
        alert: 'critical',
      },
      ctx.now,
    )
  },

  SecretRecovered: (before, after, _event, ctx) => {
    const version = before.recoveryProgress?.version
    if (version === undefined) return after
    return settleRecovery(after, version, {
      status: 'done',
      title: `Recovered v${version}`,
      detail: 'Check it on the Recovery tab before restoring it.',
      alert: 'info',
    }, ctx)
  },

  RecoveryDisputed: (_before, after, event, ctx) =>
    settleRecovery(after, event.version, {
      status: 'attention',
      title: `Recovered v${event.version}, but helpers disagree`,
      detail:
        `${event.disputed_by.length} helper(s) hold shares of a different secret. Make sure the recovered ` +
        'secret is yours before restoring it.',
      alert: 'critical',
    }, ctx),

  RecoveryConflict: (_before, after, event, ctx) =>
    settleRecovery(after, event.version, {
      status: 'attention',
      title: `Recovery of v${event.version} rebuilt ${event.candidates.length} different secrets`,
      detail: 'Helpers working together can forge a secret. Pick the one that is yours on the Recovery tab.',
      alert: 'critical',
    }, ctx),

  RecoveryIncomplete: (_before, after, event, ctx) =>
    settleRecovery(after, event.version, {
      status: 'failed',
      title: `Recovery of v${event.version} failed`,
      detail: `The ${event.shares_received} share(s) received do not rebuild the secret.`,
      alert: 'critical',
    }, ctx),

  PeerNotRestored: (_before, after, event, ctx) =>
    event.reason === 'ReplicaGroupDropped'
      ? withActivity(
          after,
          {
            kind: 'recovery',
            status: 'attention',
            title: `Replica ${event.replica_id ?? event.channel_id} was left out of the restore`,
            detail:
              'Restoring never rebuilds the replica group: this device now publishes as a lone owner. ' +
              'Pair the devices you still have with it again to rejoin them.',
            link: 'replicas',
            alert: 'info',
          },
          ctx.now,
        )
      : withActivity(
          after,
          {
            kind: 'recovery',
            status: 'attention',
            title:
              event.replica_id !== undefined
                ? `Replica ${event.replica_id} could not be restored`
                : `The helper on channel ${event.channel_id} could not be restored`,
            detail: 'The recovered roster names no endpoint for it. Pair with it again to reach it.',
            link: 'participants',
            alert: 'critical',
          },
          ctx.now,
        ),

  // ── Helping other owners ──────────────────────────────────────────────────

  ShareStored: (before, after, event, ctx) => {
    if ((before.heldShares ?? []).some(s => s.channelId === event.channel_id && s.version === event.version)) {
      return after
    }
    const name = nameOn(before, event.channel_id)
    return settleOrRecord(after, requestKey('store', event.channel_id, event.version), {
      kind: 'helping',
      status: 'done',
      title: `Stored ${name}'s share of v${event.version}`,
      link: 'shares',
    }, ctx)
  },

  ShareRefused: (before, after, event, ctx) =>
    withActivity(
      after,
      {
        kind: 'helping',
        status: 'failed',
        title: `Refused ${nameOn(before, event.channel_id)}'s share of v${event.version}`,
        detail: `${refusal(event)}. Nothing was stored, and the owner was told why.`,
        link: 'shares',
        alert: 'info',
      },
      ctx.now,
    ),

  // ── Replicas ──────────────────────────────────────────────────────────────

  ReplicaSecretReceived: (_before, after, event, ctx) => mirroredCopy(after, event, ctx),
  ReplicaSecretInstalled: (_before, after, event, ctx) => mirroredCopy(after, event, ctx),

  ReplicaSecretAcked: (_before, after, event, ctx) =>
    replicaAnswer(after, event.version, {
      ref: event.from_replica_id,
      name: `Replica ${event.from_replica_id}`,
      state: event.status === 0 ? 'ok' : 'refused',
      note: event.status === 0 ? undefined : refusal(event),
    }, ctx),

  ReplicaSyncRejected: (_before, after, event, ctx) => {
    const answered = replicaAnswer(after, event.version, {
      ref: event.replica_id,
      name: `Replica ${event.replica_id}`,
      state: 'refused',
      note: refusal(event),
    }, ctx)
    if (event.status !== VERSION_CONFLICT_STATUS) return answered
    return withActivity(
      answered,
      {
        kind: 'replica',
        status: 'attention',
        title: `Replica ${event.replica_id} already holds a different v${event.version}`,
        detail: 'Publishing from this secret is paused until you resolve the conflict.',
        link: 'secrets',
        alert: 'critical',
      },
      ctx.now,
    )
  },

  ReplicaSyncFailed: (_before, after, event, ctx) =>
    replicaAnswer(after, event.version, {
      ref: event.replica_id,
      name: `Replica ${event.replica_id}`,
      state: event.reason === 'TimedOut' ? 'timeout' : 'failed',
      note: event.reason === 'TimedOut' ? undefined : event.error,
    }, ctx),

  ReplicaSyncComplete: (_before, after, event, ctx) => {
    const behind = event.behind.length
    return settleOrRecord(after, replicaSyncKey(event.version), {
      kind: 'replica',
      status: behind === 0 ? 'done' : 'attention',
      title:
        behind === 0
          ? `Every replica holds v${event.version}`
          : `${behind} replica${behind === 1 ? '' : 's'} did not receive v${event.version}`,
      detail:
        behind === 0
          ? undefined
          : 'Replicas are best-effort: they stay behind until they are reachable and you use Sync now.',
      link: 'replicas',
      ...(behind === 0 ? {} : { alert: 'info' as const }),
    }, ctx)
  },

  ReplicaVersionConflict: (_before, after, event, ctx) =>
    withActivity(
      after,
      {
        kind: 'replica',
        status: 'attention',
        title: `Replica ${event.from_replica_id} holds a different copy of v${event.version}`,
        detail: 'Publishing from this secret is paused until you resolve the conflict.',
        link: 'secrets',
        alert: 'critical',
      },
      ctx.now,
    ),

  ReplicaSecretRefused: (_before, after, event, ctx) =>
    withActivity(
      after,
      {
        kind: 'replica',
        status: 'failed',
        title: `Refused replica ${event.from_replica_id}'s copy of v${event.version}`,
        detail: `${refusal(event)}. Nothing was written.`,
        link: 'replicas',
        alert: 'critical',
      },
      ctx.now,
    ),

  ReplicaDiscoveryComplete: (_before, after, event, ctx) =>
    event.fetched_from === undefined
      ? after
      : withActivity(
          after,
          {
            kind: 'replica',
            status: 'done',
            title: `Caught up to v${event.group_version} from the replica group`,
            detail: `Fetched from replica ${event.fetched_from}; this device held v${event.local_version}.`,
            link: 'replicas',
          },
          ctx.now,
        ),

  ReplicaRemoved: (_before, after, event, ctx) =>
    withActivity(
      after,
      { kind: 'replica', status: 'done', title: `Replica ${event.replica_id} left the group`, link: 'replicas', alert: 'info' },
      ctx.now,
    ),

  ReplicaSourceChanged: (_before, after, event, ctx) =>
    withActivity(
      after,
      {
        kind: 'replica',
        status: 'done',
        title: `Replica ${event.replica_id} is now the group's source`,
        link: 'replicas',
        alert: 'info',
      },
      ctx.now,
    ),

  SelfRemovedFromGroup: (_before, after, event, ctx) =>
    withActivity(
      after,
      {
        kind: 'replica',
        status: 'failed',
        title: 'This device was removed from its replica group',
        detail: `Another member removed it at v${event.version}, and the protocol erased this device's copy of the secret.`,
        link: 'replicas',
        alert: 'critical',
      },
      ctx.now,
    ),

  // ── Failures and protocol housekeeping ────────────────────────────────────

  RequestFailed: (before, after, event, ctx) =>
    withActivity(
      after,
      {
        kind: 'protocol',
        status: 'failed',
        title: `A ${event.action_kind} request from ${nameOn(before, event.channel_id)} could not be handled`,
        detail: event.message,
        alert: 'critical',
      },
      ctx.now,
    ),

  ErrorResponseReceived: (before, after, event, ctx) =>
    withActivity(
      after,
      {
        kind: 'protocol',
        status: 'failed',
        title: `${nameOn(before, event.channel_id)} could not process a message from this secret`,
        detail: refusal(event),
        alert: 'critical',
      },
      ctx.now,
    ),

  // Rare: only a peer paired before it upgraded, or a 0.x peer, raises its
  // stored version after pairing. Worth a line, since the library now uses
  // the newer behaviours (key rotation, linked unpair) toward it.
  PeerVersionChanged: (before, after, event, ctx) =>
    withActivity(
      after,
      {
        kind: 'protocol',
        status: 'done',
        title:
          event.replica_id !== undefined
            ? `Replica ${event.replica_id} now speaks DeRec ${event.to}`
            : `${nameOn(before, event.channel_id)} now speaks DeRec ${event.to}`,
        detail: `It was on protocol ${event.from}. Newer protocol features are used with it from now on.`,
        link: event.replica_id !== undefined ? 'replicas' : 'participants',
        alert: 'info',
      },
      ctx.now,
    ),

  // Routed before the fold — see `secret/inbound.ts`, which records them.
  ActionRequired: nothing,
  AutoAccepted: nothing,
  MessageIgnored: nothing,
  NoOp: nothing,
}

// ── Keys ────────────────────────────────────────────────────────────────────

const IDENTITY_KEY = 'identity'
const DISCOVERY_KEY = 'discovery'

export const pairingKey = (channelId: string) => `pair:${channelId}`
export const unpairKey = (channelId: string) => `unpair:${channelId}`
export const publishKey = (version: number) => `publish:v${version}`
export const verifyKey = (version: number) => `verify:v${version}`
export const recoverKey = (version: number) => `recover:v${version}`
const replicaSyncKey = (version: number) => `replica-sync:v${version}`

/** A counterparty's request waiting on the owner's decision. */
export const requestKey = (kind: 'pair' | 'store' | 'prove' | 'unpair', channelId: string, version?: number) =>
  `request:${kind}:${channelId}${version === undefined ? '' : `:v${version}`}`

// ── Helpers ─────────────────────────────────────────────────────────────────

/** The participant on `channelId` by name, or the channel itself. */
export function nameOn(secret: Secret, channelId: string): string {
  return secret.participants.find(p => p.channelId === channelId)?.name ?? `channel ${channelId}`
}

function refusal(event: { status: number; memo: string }): string {
  return event.memo ? `${statusName(event.status)}: ${event.memo}` : statusName(event.status)
}

/**
 * Open `input`'s activity, or add `party` to the one already open — but never
 * reset a counterparty that has answered: the start events of a round can be
 * recorded twice, by the command that started it and by the fold.
 */
function startActivity(secret: Secret, input: ActivityInput, party: ActivityParty, ctx: ActivityContext): Secret {
  const open = input.key ? openActivity(secret, input.key) : undefined
  if (open?.parties?.some(p => p.ref === party.ref)) return secret
  return withActivity(secret, { ...input, parties: [party] }, ctx.now)
}

/** Settle the activity open under `key` with `input`, or record it as a new one. */
function settleOrRecord(secret: Secret, key: string, input: ActivityInput, ctx: ActivityContext): Secret {
  return withActivity(secret, { ...input, key }, ctx.now)
}

/** "Carol refused (Rejected: full); Dave did not answer in time" — every counterparty that did not answer `ok`. */
export function partyProblems(parties: readonly ActivityParty[]): string {
  return parties
    .flatMap(p => {
      switch (p.state) {
        case 'refused':
          return [`${p.name} refused${p.note ? ` (${p.note})` : ''}`]
        case 'timeout':
          return [`${p.name} did not answer in time`]
        case 'failed':
          return [`${p.name} could not be reached${p.note ? ` (${p.note})` : ''}`]
        default:
          return []
      }
    })
    .join('; ')
}

/** "2 of 3 answered; waiting for Carol" — the detail of an activity still waiting. */
function progressDetail(activity: SecretActivity, answered: string): string {
  const parties = activity.parties ?? []
  const waiting = waitingParties(activity)
  const done = parties.length - waiting.length
  return waiting.length === 0
    ? `${done} of ${parties.length} ${answered}.`
    : `${done} of ${parties.length} ${answered}; waiting for ${namesOf(waiting)}.`
}

/** Record `party`'s answer on the activity open under `key`, with its progress. */
function answer(
  secret: Secret,
  key: string,
  party: ActivityParty,
  answered: string,
  ctx: ActivityContext,
): Secret {
  const updated = withActivityUpdate(secret, key, { parties: [party] }, ctx.now)
  return withActivityUpdate(updated, key, a => ({ detail: progressDetail(a, answered) }), ctx.now)
}

function publishAnswer(secret: Secret, version: number, party: ActivityParty, ctx: ActivityContext): Secret {
  // Settled by `SharingComplete`, which also knows whether the threshold was met.
  return answer(secret, publishKey(version), party, 'helpers answered', ctx)
}

/**
 * Record a verification answer, and settle the verification once every helper
 * has answered. A scheduled run is the exception: `announceAutoVerification`
 * settles it with the result the schedule reports.
 */
function verifyAnswer(secret: Secret, version: number, party: ActivityParty, ctx: ActivityContext): Secret {
  const key = verifyKey(version)
  const next = answer(secret, key, party, 'helpers answered', ctx)
  if (next.pendingAutoVerification?.version === version) return next
  return settleVerificationIfAnswered(next, version, ctx.now)
}

/** Settle the verification of `version` once none of its helpers is still waiting. */
export function settleVerificationIfAnswered(secret: Secret, version: number, now: number): Secret {
  return withActivityUpdate(
    secret,
    verifyKey(version),
    open => {
      if (waitingParties(open).length > 0) return null
      const parties = open.parties ?? []
      const proved = parties.filter(p => p.state === 'ok')
      if (proved.length === parties.length) {
        return {
          status: 'done',
          title: `v${version} verified`,
          detail: `${namesOf(proved)} proved ${proved.length === 1 ? 'it holds its share' : 'they hold their shares'}.`,
          alert: 'info',
        }
      }
      return {
        status: 'attention',
        title: `Verification of v${version} found problems`,
        detail: `${partyProblems(parties)}.${proved.length > 0 ? ` ${namesOf(proved)} proved ${proved.length === 1 ? 'its share' : 'their shares'}.` : ''}`,
        alert: 'critical',
      }
    },
    now,
  )
}

function identityAnswer(secret: Secret, party: ActivityParty, ctx: ActivityContext): Secret {
  const next = answer(secret, IDENTITY_KEY, party, 'peers answered', ctx)
  return withActivityUpdate(
    next,
    IDENTITY_KEY,
    open => {
      if (waitingParties(open).length > 0) return null
      const parties = open.parties ?? []
      return parties.every(p => p.state === 'ok')
        ? { status: 'done', title: 'Every peer accepted your new name or endpoint', alert: 'info' }
        : {
            status: 'attention',
            title: 'Not every peer accepted your new name or endpoint',
            detail: `${partyProblems(parties)}. Resend the update from Edit identity.`,
            alert: 'critical',
          }
    },
    ctx.now,
  )
}

/**
 * `secret` with the counterparties on `refs` that are still waiting on the
 * identity update (`'identity'`) or the discovery (`'discovery'`) in progress
 * recorded as silent, settling it once nobody is left waiting. The app's own
 * timers decide when an answer is no longer coming; the library has no event
 * for it.
 */
export function withSilentParties(
  secret: Secret,
  activity: 'identity' | 'discovery',
  refs: readonly string[],
  now: number,
): Secret {
  const key = activity === 'identity' ? IDENTITY_KEY : DISCOVERY_KEY
  const settle = activity === 'identity' ? identityAnswer : discoveryAnswer
  const silent = (openActivity(secret, key)?.parties ?? []).filter(p => p.state === 'waiting' && refs.includes(p.ref))
  return silent.reduce(
    (next, party) => settle(next, { ...party, state: 'timeout' }, { delivery: 'local', now }),
    secret,
  )
}

function discoveryAnswer(secret: Secret, party: ActivityParty, ctx: ActivityContext): Secret {
  const next = answer(secret, DISCOVERY_KEY, party, 'helpers answered', ctx)
  return withActivityUpdate(
    next,
    DISCOVERY_KEY,
    open => {
      if (waitingParties(open).length > 0) return null
      const answered = (open.parties ?? []).filter(p => p.state === 'ok')
      return {
        status: answered.length === (open.parties ?? []).length ? 'done' : 'attention',
        title: 'Helpers answered which versions they hold',
        detail: answered.map(p => `${p.name} ${p.note ?? 'answered'}`).join('; ') || undefined,
      }
    },
    ctx.now,
  )
}

function recoveryAnswer(secret: Secret, version: number, party: ActivityParty, ctx: ActivityContext): Secret {
  // Settled by the library's decision — see `settleRecovery`.
  return answer(secret, recoverKey(version), party, 'helpers answered', ctx)
}

function settleRecovery(
  secret: Secret,
  version: number,
  outcome: Pick<ActivityInput, 'status' | 'title' | 'detail' | 'alert'>,
  ctx: ActivityContext,
): Secret {
  const open = openActivity(secret, recoverKey(version))
  const parties = (open?.parties ?? []).map(p => (p.state === 'waiting' ? { ...p, state: 'timeout' as const } : p))
  const problems = partyProblems(parties)
  return withActivity(
    secret,
    {
      kind: 'recovery',
      key: recoverKey(version),
      link: 'recovery',
      ...outcome,
      detail: [outcome.detail, problems ? `${problems}.` : ''].filter(Boolean).join(' ') || undefined,
      parties,
    },
    ctx.now,
  )
}

function replicaAnswer(secret: Secret, version: number, party: ActivityParty, ctx: ActivityContext): Secret {
  const key = replicaSyncKey(version)
  const opened = openActivity(secret, key)
    ? secret
    : withActivity(
        secret,
        { kind: 'replica', status: 'in_progress', key, title: `Mirroring v${version} to the replica group`, link: 'replicas' },
        ctx.now,
      )
  return answer(opened, key, party, 'replicas answered', ctx)
}

function mirroredCopy(
  secret: Secret,
  event: EventOf<'ReplicaSecretReceived' | 'ReplicaSecretInstalled'>,
  ctx: ActivityContext,
): Secret {
  const own = event.secret_id === secret.secretId
  return withActivity(
    secret,
    {
      kind: 'replica',
      status: 'done',
      title: own
        ? `Applied v${event.version} from replica ${event.from_replica_id}`
        : `Replica ${event.from_replica_id} offered its copy of the secret (v${event.version})`,
      link: own ? 'secrets' : 'replicas',
    },
    ctx.now,
  )
}
