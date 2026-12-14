// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { StatusEnum, type DeRecEvent, type PendingActionKind } from '@derec-alliance/web'

import { classifyInboundPairing } from '../inboundPairing'
import type { Secret, SecretConfig } from '../types'
import { withActivity } from './activity'
import type { ChannelUpdateClock } from './channelUpdates'
import { requestKey } from './fold/activity'
import type { Attention, StoreShareRequest, SecretLogger, VerifyShareRequest } from './types'

type ActionRequired = Extract<DeRecEvent, { type: 'ActionRequired' }>

/** What handling an inbound request did. */
export interface InboundOutcome {
  secret: Secret
  /**
   * A confirmation was raised: the batch must stop here and keep the rest of
   * its messages until the owner decides. The mailbox is destructive, so they
   * cannot simply be dropped.
   */
  holdBack: boolean
}

/** Everything routing an inbound request may reach. */
export interface InboundContext {
  readonly log: SecretLogger
  raiseAttention(item: Omit<Attention, 'id' | 'raisedAt'>): string
  /** What this secret runs with — read per request, so a Settings change applies at once. */
  config(): SecretConfig
  /** Accept `action` and fold what it produces. Reports rather than throws. */
  acceptAndFold(
    action: Uint8Array,
    current: Secret,
    failure: string,
    context: Record<string, unknown>,
  ): Promise<Secret>
  /**
   * Accept a share-storage request and fold it, recording the share with the
   * secret id and description the bare fold would not. Reports rather than throws.
   */
  acceptStoreShare(request: StoreShareRequest, current: Secret): Promise<Secret>
  /** Refuse `action`, answering the peer with `status` and `memo`. Reports rather than throws. */
  reject(action: Uint8Array, status: StatusEnum, memo: string, context: Record<string, unknown>): Promise<void>
  /**
   * When the envelope that carried the request being routed was sent, in Unix
   * seconds, or `null` when it could not be read.
   */
  readonly sentAt: number | null
  /** The newest contact update accepted on each channel. */
  readonly channelUpdates: ChannelUpdateClock
}

type InboundHandler = (
  event: ActionRequired,
  current: Secret,
  ctx: InboundContext,
) => InboundOutcome | Promise<InboundOutcome>

/** The name of the paired participant on `channelId`, for prompts and logs. */
function peerNameOn(current: Secret, channelId: string): string {
  return current.participants.find(h => h.channelId === channelId)?.name || 'Unknown peer'
}

/**
 * `current` with a counterparty's request recorded as waiting on the owner's
 * decision. Settled by the decision — see `SecretRuntime.acceptAttention` and
 * `rejectAttention` — under the same key.
 */
function awaitingDecision(
  current: Secret,
  key: string,
  request: { kind: 'pairing' | 'helping' | 'unpairing'; title: string; link: 'participants' | 'shares' },
): Secret {
  return withActivity(current, {
    ...request,
    key,
    status: 'in_progress',
    detail: 'Waiting for your decision.',
    alert: 'info',
  })
}

/** A request the protocol can answer without asking anyone. */
const acceptAutomatically: InboundHandler = async (event, current, ctx) => ({
  secret: await ctx.acceptAndFold(
    event.action,
    current,
    `Failed to auto-accept ${event.action_kind ?? 'a protocol'} request`,
    { channelId: event.channel_id },
  ),
  holdBack: false,
})

/**
 * How each kind of inbound request is handled: raised for the owner to decide,
 * or accepted automatically. Store-share, verify-share and unpair are decided by
 * the secret's configuration.
 *
 * Exhaustive over `PendingActionKind`, so a new kind from an SDK upgrade fails to
 * compile here until someone decides whether it needs the owner — rather than
 * falling into "accept" unexamined.
 */
const INBOUND: Record<PendingActionKind, InboundHandler> = {
  Pairing: (event, current, ctx) => {
    // An inbound pairing is always from a browser peer — this secret initiates
    // with provisioned actors itself. Which confirmation it needs depends on the
    // kind the initiator declared: a replica pairing cannot be linked and, on
    // the destination side, commits this device's secret.
    const channelId = event.channel_id
    const peerName = event.peer_communication_info?.name || 'Unknown peer'
    const confirmation = classifyInboundPairing(
      { peerName, channelId, action: event.action },
      event.sender_kind,
    )
    ctx.raiseAttention({ kind: 'pairing', blocksDrain: true, payload: confirmation })
    const asking = awaitingDecision(current, requestKey('pair', channelId), {
      kind: 'pairing',
      title: confirmation.replica ? `${peerName} asks to pair as a replica` : `${peerName} asks to pair`,
      link: 'participants',
    })
    ctx.log({
      role: 'owner',
      flow: 'pairing',
      step: confirmation.replica ? 'replica_pairing_confirmation_pending' : 'pairing_confirmation_pending',
      description: confirmation.replica
        ? `Replica pairing request from "${peerName}" — this device would be the ${confirmation.replica.localRole} — waiting for user confirmation`
        : `Pairing request from "${peerName}" — waiting for user confirmation`,
      payload: { channelId, senderKind: event.sender_kind, localRole: confirmation.replica?.localRole ?? null },
    })
    return { secret: asking, holdBack: true }
  },

  StoreShare: async (event, current, ctx) => {
    const channelId = event.channel_id
    const peerName = peerNameOn(current, channelId)
    const request: StoreShareRequest = {
      peerName,
      channelId,
      secretId: event.share_secret_id ?? '0',
      version: event.version ?? 0,
      description: event.share_description || '',
      action: event.action,
    }

    if (ctx.config().autoAcceptStoreShareRequests) {
      ctx.log({
        role: 'owner',
        flow: 'sharing',
        step: 'store_share_auto_accepted',
        description: `Share storage request from "${peerName}" (version ${request.version}) — auto-accepting`,
        payload: { channelId, version: request.version },
      })
      return { secret: await ctx.acceptStoreShare(request, current), holdBack: false }
    }

    ctx.raiseAttention({ kind: 'store-share', blocksDrain: true, payload: request })
    ctx.log({
      role: 'owner',
      flow: 'sharing',
      step: 'store_share_confirmation_pending',
      description: `Share storage request from "${peerName}" — waiting for confirmation`,
      payload: { channelId, version: event.version },
    })
    return {
      secret: awaitingDecision(current, requestKey('store', channelId, request.version), {
        kind: 'helping',
        title: `${peerName} asks this secret to store its share of v${request.version}`,
        link: 'shares',
      }),
      holdBack: true,
    }
  },

  VerifyShare: async (event, current, ctx) => {
    const channelId = event.channel_id
    const peerName = peerNameOn(current, channelId)
    const request: VerifyShareRequest = {
      peerName,
      channelId,
      version: event.version ?? 0,
      secretId: event.share_secret_id ?? '0',
      action: event.action,
    }

    if (ctx.config().autoAcceptVerifyShareRequests) {
      ctx.log({
        role: 'owner',
        flow: 'verification',
        step: 'verify_share_auto_accepted',
        description: `Verification request from "${peerName}" (version ${request.version}) — auto-accepting`,
        payload: { channelId, version: request.version },
      })
      const answered = await ctx.acceptAndFold(event.action, current, 'Failed to auto-accept verification request', {
        channelId,
        version: request.version,
      })
      return {
        secret: withActivity(answered, {
          kind: 'helping',
          status: 'done',
          title: `Proved to ${peerName} that this secret holds its share of v${request.version}`,
          link: 'shares',
        }),
        holdBack: false,
      }
    }

    ctx.raiseAttention({ kind: 'verify-share', blocksDrain: true, payload: request })
    ctx.log({
      role: 'owner',
      flow: 'verification',
      step: 'verify_share_confirmation_pending',
      description: `Verification request from "${peerName}" — waiting for confirmation`,
      payload: { channelId, version: event.version },
    })
    return {
      secret: awaitingDecision(current, requestKey('prove', channelId, request.version), {
        kind: 'helping',
        title: `${peerName} asks this secret to prove it holds its share of v${request.version}`,
        link: 'shares',
      }),
      holdBack: true,
    }
  },

  Unpair: async (event, current, ctx) => {
    // Configuration decides whether a peer-initiated unpair is accepted outright
    // or shown to the owner first.
    const channelId = event.channel_id
    const peerName = peerNameOn(current, channelId)
    const autoAccept = ctx.config().autoAcceptUnpairRequests
    ctx.log({
      role: 'owner',
      flow: 'unpairing',
      step: 'unpair_action_required',
      description: `Incoming Unpair from "${peerName}" — ${autoAccept ? 'auto-accepting' : 'showing modal'}`,
      payload: { channelId, autoAcceptUnpairRequests: autoAccept },
    })

    if (autoAccept) {
      return {
        secret: await ctx.acceptAndFold(event.action, current, 'Failed to auto-accept incoming unpair request', {
          channelId,
        }),
        holdBack: false,
      }
    }

    ctx.raiseAttention({ kind: 'unpair', blocksDrain: true, payload: { peerName, channelId, action: event.action } })
    ctx.log({
      role: 'owner',
      flow: 'unpairing',
      step: 'unpair_confirmation_pending',
      description: `Unpair request from "${peerName}" — waiting for confirmation`,
      payload: { channelId },
    })
    return {
      secret: awaitingDecision(current, requestKey('unpair', channelId), {
        kind: 'unpairing',
        title: `${peerName} asks to unpair`,
        link: 'participants',
      }),
      holdBack: true,
    }
  },

  PrePair: acceptAutomatically,

  Discovery: async (event, current, ctx) => {
    const outcome = await acceptAutomatically(event, current, ctx)
    return {
      ...outcome,
      secret: withActivity(outcome.secret, {
        kind: 'helping',
        status: 'done',
        title: `Told ${peerNameOn(current, event.channel_id)} which of its shares this secret holds`,
        link: 'shares',
      }),
    }
  },

  // Someone recovering their secret with the share this secret holds: worth
  // telling the owner, who may know whether that someone should be.
  GetShare: async (event, current, ctx) => {
    const outcome = await acceptAutomatically(event, current, ctx)
    const peerName = peerNameOn(current, event.channel_id)
    return {
      ...outcome,
      secret: withActivity(outcome.secret, {
        kind: 'helping',
        status: 'done',
        title: `Sent ${peerName} its share${event.version === undefined ? '' : ` of v${event.version}`} for a recovery`,
        detail: `${peerName} is recovering its secret. If that is unexpected, tell ${peerName} through another channel.`,
        link: 'shares',
        alert: 'info',
      }),
    }
  },

  // Accepted without asking, unless it is older than an update already
  // applied on the channel: delivered late, it would move the peer back to
  // endpoints it has left (SDK 0.0.11 leaves this check to the application).
  UpdateChannelInfo: async (event, current, ctx) => {
    const channelId = event.channel_id
    const sentAt = ctx.sentAt
    if (sentAt !== null && ctx.channelUpdates.isOlderThanAccepted(channelId, sentAt)) {
      ctx.log({
        role: 'owner',
        flow: 'protocol',
        step: 'channel_update_superseded',
        description: `Refused a contact update from "${peerNameOn(current, channelId)}" older than one already applied`,
        payload: { channelId, sentAt },
      })
      await ctx.reject(event.action, StatusEnum.Rejected, 'older than a contact update already applied', {
        channelId,
      })
      return { secret: current, holdBack: false }
    }
    const outcome = await acceptAutomatically(event, current, ctx)
    if (sentAt !== null) ctx.channelUpdates.recordAccepted(channelId, sentAt)
    return outcome
  },

  // The token of a failed request. It only ever arrives inside
  // `RequestFailed`, which the fold answers with `reject`; `accept` refuses it.
  // Should one surface as `ActionRequired` anyway, accepting is wrong and
  // there is nothing to ask the owner, so it is logged and left.
  Failed: (event, current, ctx) => {
    ctx.log({
      role: 'owner',
      flow: 'protocol',
      step: 'failed_action_required',
      description: `A failed request on channel ${event.channel_id} surfaced as ActionRequired — not accepted`,
      payload: { channelId: event.channel_id },
    })
    return { secret: current, holdBack: false }
  },
}

/**
 * Decide what an inbound request needs: the owner's confirmation, or an
 * automatic accept.
 */
export function routeActionRequired(
  event: ActionRequired,
  current: Secret,
  ctx: InboundContext,
): Promise<InboundOutcome> {
  // Unknown to this build — a newer library. Accepting is what the previous
  // `default` branch did, and what the protocol expects of a request it sent.
  const handler = INBOUND[event.action_kind] ?? acceptAutomatically
  return Promise.resolve(handler(event, current, ctx))
}
