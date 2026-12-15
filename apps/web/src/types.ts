// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import type { CorruptionReason as SdkCorruptionReason } from '@derec-alliance/web'

import type { AuthenticationMethod, KeyRotation, UnpairAck } from './config'
import type { PublishPolicy } from './owner/publishPolicy'
import type { HelperFault } from './helperFaults'
import type { VerificationSchedule } from './owner/verificationSchedule'
import type { PairingRole } from './pairingRoles'

export type TransportProtocol = 'https' | 'grpc'

export interface Transport {
  protocol: TransportProtocol
  uri: string
}

/** A share this owner holds on behalf of another owner (helper role). */
export interface HeldShare {
  channelId: string
  secretId: string
  version: number
  description: string
}

export type ParticipantConnectionStatus = 'paired' | 'available'

export interface SecretShareRef {
  version: number
  /** Whether the participant has confirmed storage. 'pending' = sent, 'confirmed' = acknowledged, 'rejected' = counterparty refused. */
  status: 'pending' | 'confirmed' | 'rejected'
  /** Whether the share has passed an owner-initiated verification challenge. */
  verified: boolean
  /**
   * For a `rejected` share, what the library (or the app, closing a round)
   * said about it — what tells a refusal from a silence or a failed send. See
   * `owner/shareFailure.ts`. Absent on records written before it was kept.
   */
  failure?: { status: number; memo: string }
  /**
   * Subshares this participant was sent in that round — its
   * `ProtectSecretStarted.weight`. Absent means 1, which is also every share
   * recorded before weighted helpers.
   */
  weight?: number
}

/**
 * The role a party plays on a given channel.
 *
 * The same vocabulary the pairing handshake speaks, aliased rather than
 * re-declared so a role can never exist in one and not the other. It used to be
 * `'owner' | 'helper'` on the grounds that replica channels were kept out of the
 * roster entirely; they are not any more — they appear in the channel list
 * flagged with their role — so the narrow type would have quietly mislabelled
 * every one of them as a helper, and `isShareTarget` would have agreed.
 */
export type ChannelRole = PairingRole

export interface PairedParticipant {
  id: string
  /** Human-readable name given by the owner when pairing */
  name: string
  /** Unique identifier for the owner–participant channel (decimal string of u64) */
  channelId: string
  transport: Transport
  /**
   * Every endpoint this peer advertises, in its own preference order.
   *
   * Optional because not every construction site knows the peer's roster entry
   * — a channel resolved only from what travelled on the wire has just the one
   * address. Where it is known it is what distinguishes a gRPC-only peer from
   * one offering both, which [`Self::transport`] alone cannot: that is only
   * ever the first entry.
   */
  transports?: Transport[]
  secretShares: SecretShareRef[]
  connectionStatus: ParticipantConnectionStatus
  /**
   * The **peer's** role on this channel, fixed at pairing time.
   *
   * Matches `Channel.peer_role` in the library: a channel row describes the
   * party on the other end, so a helper we protect a secret with is recorded
   * as `helper`. This node's own role is always the inverse.
   *
   * Pairing is bi-directional — either party may initiate in either role — so
   * this is derived from `PairingCompleted.kind`, which reports the *local*
   * party's role, and inverted.
   *
   * A replica channel carries a replica role here. That is what keeps it out of
   * the share roster (`isShareTarget`) now that it is no longer kept out of the
   * roster itself.
   */
  peerRole?: ChannelRole
  /** When true, the backend silently drops all messages to/from this participant */
  offline?: boolean
  /** The failure this provisioned helper simulates, as the node reports it; absent while healthy. */
  fault?: Exclude<HelperFault, 'none'>
  /** Whether discovery has been requested and completed for this participant */
  discoveryComplete?: boolean
  /**
   * Why the last discovery got no answer from this participant — the request
   * could not be delivered, or nothing came back in time. Cleared when it is
   * asked again.
   */
  discoveryError?: string
  /** Secret versions this helper reported during discovery (populated after SecretsDiscovered) */
  discoveredVersions?: Array<{ secretId: string; version: number; description: string }>
  /** Shared symmetric key for the owner–participant channel (base64url-encoded) */
  sharedKey?: string
  /** True for participants running WASM in their browser (no backend protocol) */
  browserManaged?: boolean
  /**
   * Subshares this helper receives in each round — the weight the library has
   * stored on its channel record, as the last round reported it. Absent means
   * 1. Only ever above 1 for a helper this secret is protected with.
   */
  weight?: number
}

/**
 * One item in the bag: an entry the user added, with a name and a value.
 *
 * The app's name for what DeRec calls a `UserSecret`; the library carries the
 * bag of them inside the protected secret.
 */
export interface Item {
  /** Hex-encoded application-defined identifier */
  id: string
  /** Human-readable label */
  name: string
  /** The item's value (UTF-8 string) */
  data: string
}

/** One version of the item bag as distributed to helpers. */
export interface BagVersion {
  version: number
  /**
   * Subshares each verified helper holds for this version, by participant id,
   * as `ShareVerified.subshares` reported it; `null` when the SDK had no count
   * (a share stored before SDK 0.0.9 recorded one).
   */
  verifiedSubshares?: Record<string, number | null>
  /**
   * The threshold this version was split with, as `ShareVerified.threshold`
   * reported it; `null` when not recorded. See `recoverability`.
   */
  verifiedThreshold?: number | null
  /**
   * The threshold this version was split with (SDK 0.0.9: per version).
   * Absent on versions recorded before it was; the bag's `threshold` then
   * stands in.
   */
  threshold?: number
  /** IDs of participants that confirmed storage of this version's share */
  participantIds: string[]
  /** IDs of participants whose share passed verification for this version */
  verifiedParticipantIds: string[]
  /**
   * Participants that refused the latest verification challenge for this
   * version (`ShareVerifyRejected`), with their status and memo. Cleared when
   * a new round of challenges starts, like `verifiedParticipantIds`. Absent on
   * records saved before SDK 0.0.7 reported refusals.
   */
  verifyRejections?: { id: string; status: number; memo: string }[]
  /**
   * Participants whose answer to the latest verification challenge for this
   * version carried a proof that does not match the share this device stored
   * (`ShareVerifyInvalid`) — a damaged or dishonest helper, not a refusal.
   * Cleared with `verifiedParticipantIds`. Absent on records saved before SDK
   * 0.0.9 reported it.
   */
  invalidProofParticipantIds?: string[]
  /** Participants that rejected or timed out for this version */
  failedParticipantIds: { id: string; status: number; memo: string }[]
  /** Items contained in this version */
  items: Item[]
  /** Raw bag bytes (hex), for display */
  rawBytes: string
  /**
   * This version was rebuilt by `restore` from a recovered bag. `restore`
   * writes no tracking shares — a proof is over the exact bytes a helper holds,
   * and recovery cannot attribute a collected share to its helper — so the
   * library cannot verify it. Publishing once produces a version that can.
   */
  restoredFromRecovery?: boolean
  /** Helper infos snapshot at this version */
  helpers: { id: string; name: string; channelId: string }[]
  /**
   * The replica group this version carries, as the library put it in the
   * secret: `null` when the secret had no group. Absent on versions recorded
   * before the app tracked it — unknown, not empty.
   */
  replicas?: BagReplicaGroup | null
}

/** One member of the replica group a bag version carries. */
export interface BagReplicaMember {
  /** The member's replica id, as the library reported it. */
  replicaId: string
  /** `Source` or `Destination`; `null` when the stored record did not say. */
  role: string | null
  /** The name the member advertised, when it sent one. */
  name: string | null
}

/** The replica group a bag version carries — the `replicas` field of the library's secret. */
export interface BagReplicaGroup {
  /** The one channel every member is addressed on. */
  channelId: string
  /** Every member, this device included. */
  members: BagReplicaMember[]
}

/**
 * A protect round the library dispatched, as the dialogs that follow it need it.
 *
 * `recipientIds` are the participants the library actually sent a share to —
 * read off the round's own `ProtectSecretStarted` / `ProtectSecretFailed`
 * events, not every participant row. A helper whose fingerprint was never
 * confirmed is still `Pending` in the library and is sent nothing, so counting
 * it would report a share that was never asked for as one that went unstored.
 */
export interface PublishedRound {
  /** The version the library assigned to the round. */
  version: number
  /** Participants the round sent a share to. */
  recipientIds: string[]
  /** The threshold the round was split with — what its progress is measured against. */
  threshold: number
}

/**
 * The secret's single item bag — the items the protocol splits into shares
 * and distributes, one version per protect round.
 */
export interface ItemBag {
  /** Protocol-level secret identifier (u64 as decimal string) */
  secretId: string
  /** Current (latest) version */
  currentVersion: BagVersion
  /** Older retained versions (most recent first) */
  previousVersions: BagVersion[]
  /** Shamir threshold (from the owner's config) */
  threshold: number
}

export interface PendingPairing {
  channelId: bigint
  /** Set when this pairing belongs to a specific provisioned participant */
  participantId?: string
  /**
   * Transport URI of the contact this pairing was started against. Set on the
   * initiating side only, and the exact identity of the peer — browser peers
   * are `owner`-role actors that never appear in the participant list, so this
   * is the only reliable way to tell which actor the new channel belongs to.
   */
  peerTransportUri?: string
}

/**
 * Persisted form of the roster snapshot carried by a `SecretRecovered` event.
 *
 * The library now decodes the two-stage `DeRecSecret` → `Secret` protobuf
 * itself and hands over a typed object, so there is no app-side bag decoding.
 * These types mirror that payload with binary fields base64url-encoded so the
 * snapshot survives localStorage; `protocol.restore` needs it re-hydrated.
 */
/**
 * One endpoint from a roster entry.
 *
 * `protocol` is the numeric `Protocol` discriminant the payload carries
 * (`0` = HTTPS, `1` = gRPC) rather than a name, because that is the form
 * `protocol.restore` reads it back in. Recoverable-payload v3 stores the
 * discriminant outright; v2 stored a bare URI and made recovery guess.
 */
export interface RecoveredSecretTransport {
  uri: string
  /** As SDK 0.0.6 names it. Snapshots saved before that hold `0`/`1`; read through `protocolName`. */
  protocol: 'https' | 'grpc'
}

export interface RecoveredSecretHelper {
  /** u64 channel id as decimal string. */
  channelId: string
  /** Every endpoint this peer advertised, in the order it offered them. */
  transports: RecoveredSecretTransport[]
  /** App-level identity metadata; opaque to the protocol. */
  /** Absent when the peer advertised nothing — the SDK omits an empty map. */
  communicationInfo?: Record<string, string>
  /** 32-byte channel key, base64url-encoded. */
  sharedKey: string
  /**
   * Shamir subshares this helper held in the round that wrote the roster.
   * Handed back to `restore`, which writes it into the helper's channel record
   * so the next publish keeps it. Absent on snapshots persisted before SDK
   * 0.0.9 weighted helpers, which the library reads as 1.
   */
  weight?: number
}

/**
 * One member of the replica group.
 *
 * Carries no `channelId`: every member of a group is addressed on the *same*
 * channel, which the group composite holds once. The member's identity is its
 * `replicaId` alone.
 */
export interface RecoveredSecretReplica {
  /** Every endpoint this member advertised, in the order it offered them. */
  transports: RecoveredSecretTransport[]
  /** Absent when the peer advertised nothing — the SDK omits an empty map. */
  communicationInfo?: Record<string, string>
  /** Decimal u64, as the SDK spells every replica id. */
  replicaId: string
  /**
   * Exactly one member of a group carries `Source` — the device the secret
   * originated on. Replaces the old per-member `senderKind` and the separate
   * top-level owner id: the `Source` member *is* the origin.
   */
  role: 'Source' | 'Destination'
}

export interface RecoveredItem {
  /** App-defined identifier, base64url-encoded. */
  id: string
  name: string
  /** The item's raw value bytes, base64url-encoded (decoded to text only for display). */
  data: string
}

/** The roster + contents snapshot captured at distribution time. */
export interface RecoveredSecretSnapshot {
  helpers: RecoveredSecretHelper[]
  items: RecoveredItem[]
  /** Absent when this secret has no replica setup. */
  replicas?: {
    /** The one channel every member of the group is addressed on. */
    channelId: string
    /** Every member, including the writer. Exactly one has `role: 'Source'`. */
    members: RecoveredSecretReplica[]
    /** 32-byte replica-group key, base64url-encoded. */
    sharedKey: string
  }
  /**
   * The threshold the roster's version was split with (SDK 0.0.9). Absent on
   * rosters written before it was recorded.
   */
  threshold?: number
}

/** A successfully recovered secret: one version of a DeRec secret, with the items it carried. */
export interface RecoveredSecret {
  secretId: string
  version: number
  label: string
  /** The snapshot the owner originally protected, as the library decoded it. */
  snapshot: RecoveredSecretSnapshot
  /** Whether `protocol.restore` has committed this snapshot into canonical
   *  state for its `secret_id`. */
  restored?: boolean
  /** Set when helpers disagree on this version; restoring then needs the owner's confirmation. */
  dispute?: RecoveryDispute
}

/** Tracks live progress of a recovery attempt. */
export interface RecoveryProgress {
  secretId: string
  version: number
  /** Number of share responses received so far */
  sharesReceived: number
  /** Total participants we requested shares from */
  totalRequested: number
  /**
   * The channels counted in `totalRequested` — the helpers expected to hold
   * this version. Lets an answer that is not a share (a refusal, a corrupted
   * share) count towards "every answer is in" only when it came from one of
   * them. Absent on records saved before it existed: then every answer counts.
   */
  requestedChannelIds?: string[]
  /** Helpers that refused the request (`RecoveryShareRefused`) — no share from them. */
  refusals?: { channelId: string; status: number; memo: string }[]
  /** Helpers whose share was set aside on arrival (`RecoveryShareCorrupted`). */
  corrupted?: { channelId: string; reason: CorruptionReason }[]
  /**
   * Helpers that did not answer within `GET_SHARE_RESPONSE_SECS`, which the
   * library reports as `RecoverSecretFailed` with `reason: "TimedOut"` before it
   * decides on the shares in hand.
   */
  timedOut?: string[]
  /** Non-null once the recovery ended without a secret: incomplete, or never dispatched. */
  error: string | null
}

/**
 * Why the library set a helper's recovery share aside — the SDK's
 * `CorruptionReason`, plus `Inconsistent`, which SDK 0.0.11 removed: reports
 * saved before it may still carry it.
 */
export type CorruptionReason = SdkCorruptionReason | 'Inconsistent'

/** A helper a disputed recovery names, as the owner should see it. */
export interface RecoveryHelperRef {
  channelId: string
  /** The paired helper's name, else the name it advertised, else its channel. */
  name: string
}

/**
 * Why a recovered secret needs the owner's judgement before it is restored
 * (SDK 0.0.11). The library never picks a side: fewer than the threshold of
 * colluding helpers can forge a complete, self-consistent secret.
 *
 * - `disputed` (`RecoveryDisputed`): this secret reconstructed, but the
 *   helpers in `disputedBy` hold valid shares of a different split that did
 *   not. Either side can be the owner's.
 * - `conflict` (`RecoveryConflict`): two or more different secrets
 *   reconstructed for the same version; this is candidate `candidate` of
 *   `candidates`. `disputedBy` names every helper behind another candidate or
 *   behind a split that did not reconstruct.
 */
export interface RecoveryDispute {
  kind: 'disputed' | 'conflict'
  supportedBy: RecoveryHelperRef[]
  disputedBy: RecoveryHelperRef[]
  /** 1-based position among the candidates of a `conflict`. */
  candidate?: number
  candidates?: number
}

/**
 * A helper answered a recovery request with a share that cannot be part of the
 * secret. An honest helper never does, so it is kept until the owner has seen
 * it and decided — unpair the helper, or dismiss the warning.
 */
export interface CorruptShareReport {
  channelId: string
  /** The helper's name when it was reported, in case its row is gone since. */
  peerName: string
  version: number
  reason: CorruptionReason
  /** Epoch ms. */
  reportedAt: number
}

/**
 * Record of a per-version recovery failure that should survive subsequent
 * Recover clicks on *other* versions. `recoveryProgress` is a singleton
 * tracking the in-flight attempt; once a new attempt starts, the old
 * progress is overwritten and its error vanishes. This list preserves the
 * outcome of past attempts so the version row keeps its "Incomplete" status
 * until the user retries that specific version (which clears its entry).
 */
export interface RecoveryFailure {
  secretId: string
  version: number
  error: string
}


/** A scheduled verification in flight — see `Secret.pendingAutoVerification`. */
export interface PendingAutoVerification {
  version: number
  startedAt: number
  /**
   * When the run is reported, answered or not: the protocol timeout, capped at
   * the schedule's interval. Its challenges stay open past it — a late answer
   * is still recorded — but the owner hears about a silent helper now, not
   * when the 24-hour answer window closes.
   */
  reportBy: number
  /** The helper channels challenged. */
  channelIds: string[]
  /** Helper channels that confirmed the version but could not be challenged. */
  notReachedChannelIds: string[]
}

/** How one scheduled verification ended — see `Secret.lastAutoVerification`. */
export interface AutoVerificationResult {
  version: number
  /** When it ended (ms since the epoch). */
  at: number
  /** Every helper challenged proved its share. */
  passed: boolean
  /** One line for the owner: who failed and how, and whether the version is recoverable. */
  summary: string
}

/**
 * `critical` stays flagged on the header bell until read — a failure, a
 * timeout, a counterparty that needs the owner; `info` is an answer worth
 * hearing about — an acknowledgement the owner was waiting on.
 */
export type AlertSeverity = 'info' | 'critical'

/** What an activity is about — the Activity tab's grouping and filter. */
export type ActivityKind =
  | 'pairing'
  | 'unpairing'
  | 'publishing'
  | 'verification'
  | 'recovery'
  | 'replica'
  | 'helping'
  | 'identity'
  | 'protocol'

/**
 * Where an activity stands. `attention` is finished but not as hoped — a
 * helper that never acknowledged, a round that reached its threshold without
 * everyone — and `failed` did not achieve what it set out to.
 */
export type ActivityStatus = 'in_progress' | 'done' | 'attention' | 'failed'

/** How one counterparty of an activity answered. */
export type ActivityPartyState = 'waiting' | 'ok' | 'refused' | 'timeout' | 'failed'

/** One counterparty of an activity — a helper asked, a replica synced. */
export interface ActivityParty {
  /** The channel it was reached on, or the replica id; what updates match on. */
  ref: string
  name: string
  state: ActivityPartyState
  /** Its memo, or why it failed. */
  note?: string
}

/**
 * The part of an activity the header bell shows: present only on the
 * activities a counterparty's answer, a timeout or a failure made worth
 * telling the owner about.
 */
export interface ActivityAlert {
  severity: AlertSeverity
  read: boolean
  /** When it was raised (ms since the epoch) — later than `at` for an activity that ran a while. */
  at: number
}

/** The owner-page tab an activity links to, from its row. */
export type ActivityLink = 'secrets' | 'participants' | 'recovery' | 'replicas' | 'shares' | 'settings'

/** One thing that happened to this secret — see `Secret.activity`. */
export interface SecretActivity {
  id: string
  /** When it started (ms since the epoch). */
  at: number
  /** When it last changed. */
  updatedAt: number
  kind: ActivityKind
  status: ActivityStatus
  title: string
  detail?: string
  /**
   * What later events find an activity still in progress by — `unpair:<channel>`,
   * `publish:v4`. Only an `in_progress` activity is matched, so the next
   * unpair of the same channel starts a row of its own.
   */
  key?: string
  /** Each counterparty involved, and how it answered. */
  parties?: ActivityParty[]
  alert?: ActivityAlert
  link?: ActivityLink
}

/**
 * One secret: a DeRec instance bound to a single `secret_id`, holding its own
 * bag of items, its own paired participants, and its own replica group. This is
 * what DeRec calls a Secret; the entries in its bag are the app's `Item`s
 * (DeRec's `UserSecret`s).
 *
 * A secret is an owner-role actor on the backend — `id`, the local secret id,
 * is that actor's UUID — but the app never calls it an owner at the user.
 * Counterparties see unrelated owners protecting unrelated secrets; only this
 * app knows several secrets belong to one person.
 *
 * This is the root of persisted app state, and `id` is what the storage key is
 * derived from.
 */
export interface Secret {
  /**
   * The local secret id: the owner-role actor UUID this secret registered as.
   * Also the storage key, the lock name and the URL segment. Not DeRec's
   * secret id — that is `secretId`.
   */
  id: string
  name: string
  /**
   * This secret's DeRec `secret_id` (u64 decimal string) — what it is
   * protected under as Owner, allocated by the backend and published on its
   * actor record.
   *
   * The secret runs one protocol instance bound to this value. Helper-role
   * channels live in that same instance: shares are separated by channel and
   * each carries its own Owner's `secret_id` on the record.
   */
  secretId: string
  /** This secret's own transport endpoint, shared with participants for contact */
  transport: Transport
  /**
   * `transport` was set by hand (Edit identity), so it no longer follows the
   * address the node advertises for this secret. Absent or false: it follows.
   */
  ownTransportPinned?: boolean
  participants: PairedParticipant[]
  /** The single item bag, null until the first protect_secret call */
  itemBag: ItemBag | null
  /** Pairing attempts in progress — drives mailbox polling */
  pendingPairings: PendingPairing[]
  /** Number of participants to auto-pair on load (testing convenience). */
  prePairedCount?: number
  /** The fixed threshold new secrets fall back to when switched from a percentage to a fixed number. */
  minParticipants: number
  /** Recommended paired participants for safe secret protection. */
  recommendedParticipants: number
  /** Successfully recovered secrets (DeRec secret versions recovered from helpers) */
  recoveredSecrets: RecoveredSecret[]
  /** Live progress of the current recovery attempt (null when idle) */
  recoveryProgress: RecoveryProgress | null
  /**
   * Past per-version recovery failures whose visual state must persist
   * across Recover clicks on other versions. Cleared when the user retries
   * that specific version, or globally on entering/exiting recovery mode.
   */
  recoveryFailures: RecoveryFailure[]
  /** Shares this secret's actor holds on behalf of other owners (helper role) */
  heldShares: HeldShare[]
  /**
   * Presentation hint for linked-channel groups: channel IDs designated as the
   * "main" (name-bearing) channel of their link group. The channel-link graph
   * itself is undirected (in the channel store); this records which member
   * drives the group header per the UI's main-selection rule.
   */
  mainChannels: string[]
  /**
   * What this secret overrides, not what it runs with.
   *
   * Resolve through `resolveSecretConfig` — never read these values directly, or
   * a secret that overrides nothing reads as having no configuration at all.
   */
  configOverrides: SecretConfigOverrides
  /**
   * The owner's standing publish choices — default threshold, default helper
   * weights, which versions helpers keep, and when old verification copies
   * are deleted. Absent on secrets saved before it existed: resolve with
   * `resolvePublishPolicy`, never read it directly.
   */
  publishPolicy?: PublishPolicy
  /**
   * Verify the current version automatically, every so often — the same
   * challenge as Verify Shares. Absent or `null`: only by hand.
   */
  verificationSchedule?: VerificationSchedule | null
  /** When the last scheduled verification ran (ms since the epoch). */
  lastScheduledVerificationAt?: number
  /**
   * The scheduled verification whose answers are still coming in, so its
   * result is announced once every challenge is answered or expired — across
   * a reload too. Absent when none is running.
   */
  pendingAutoVerification?: PendingAutoVerification
  /** How the last scheduled verification ended. Absent before the first one. */
  lastAutoVerification?: AutoVerificationResult
  /**
   * What happened to this secret, newest first: the Activity tab. The entries
   * carrying an `alert` are what the header bell lists. Absent before the first.
   *
   * Records saved before it existed carry `notifications` instead;
   * `secretPersistence` turns each into an activity on load.
   */
  activity?: SecretActivity[]
  /**
   * Protect rounds dispatched but not yet resolved, oldest first, each with the
   * bag version it will commit. Several can be open at once — an item added
   * while the previous round still waits on a slow helper.
   *
   * Persisted because a round outlives the page: the library has already
   * assigned the version and sent the shares, and the helpers' answers wait in
   * the mailbox across a reload. Held only in memory, a reload mid-round lost
   * the staged bag, and the round's eventual `SharingComplete` was then taken
   * for an auto-publish — advancing the version with the old items, so the
   * item just added silently disappeared. Absent when no round is open.
   *
   * Records saved before rounds could overlap carry a single
   * `pendingProtectRound`; `secretPersistence` folds it into this list on load.
   */
  pendingProtectRounds?: PendingProtectRound[]
  /**
   * Verification challenges still awaiting their answers.
   *
   * Persisted for the same reason as `pendingProtectRounds`: the library keeps
   * its half of each challenge in its own store, and the helper's answer can
   * land after a reload. Held only in memory, that answer was dropped and the
   * version read "0 verified" although every helper had proved its share.
   * Absent when none is outstanding.
   */
  pendingVerifications?: PendingVerification[]
  /**
   * Helpers that sent a corrupted recovery share, awaiting the owner's
   * decision. Absent when there are none.
   */
  corruptShareReports?: CorruptShareReport[]
  /**
   * This secret's copy has diverged from its replica group's, and publishing
   * from this device is paused until the owner resolves it — see
   * `ReplicaConflict`. Absent when there is no conflict.
   */
  replicaConflict?: ReplicaConflict
  /**
   * The latest publishing round closed without every helper storing its
   * share — see `UnsettledRound`. Absent once a later round settles fully,
   * or the owner dismisses it.
   */
  unsettledRound?: UnsettledRound
}

/**
 * A publishing round that closed (`SharingComplete`) with helpers that never
 * stored their share.
 *
 * Settling rounds is the application's job: with SDK 0.0.10 helpers hold at
 * most the version being shared and one earlier version, so the owner is told
 * before publishing again, and can retry — publish the same items as a new
 * round.
 */
export interface UnsettledRound {
  version: number
  /**
   * The helpers that stored their share hold enough subshares to recover this
   * version (`SharingComplete.threshold_met`). Otherwise the round rolled back
   * and the version is not recoverable.
   */
  recoverable: boolean
  confirmedCount: number
  failedCount: number
  /** What the round published, so a retry publishes the same items. */
  items: Item[]
  /** Epoch ms. */
  closedAt: number
}

/**
 * Two members of the replica group published different copies of the same
 * version.
 *
 * Every member numbers its next publish from the version it holds, and a newer
 * version replaces an older one wherever it lands. So from the moment this is
 * known, a further publish from this device would be a higher version that
 * every other member applies over its own copy — erasing the change it never
 * merged. The library reports the collision and merges nothing; resolving it
 * is the owner's: get the rival copy, merge, publish once.
 */
export interface ReplicaConflict {
  /** The version two members published different copies of. */
  version: number
  /**
   * How this device learned of it: it was offered a rival copy
   * (`ReplicaVersionConflict`), or its own copy was refused by a member that
   * holds another (`ReplicaSyncRejected` with `VERSION_CONFLICT`).
   */
  detectedVia: 'ReplicaVersionConflict' | 'ReplicaSyncRejected'
  /** The member holding the rival copy (decimal replica id), when known. */
  rivalReplicaId: string | null
  /**
   * The rival copy's items, once this device has received it — `null` until
   * then. A `ReplicaSyncRejected` says only that a rival exists; a replica
   * discovery fetches it.
   */
  rivalItems: Item[] | null
  /** Epoch ms. */
  detectedAt: number
}

/**
 * A verification challenge sent and not yet answered, persisted so an answer
 * that lands after a reload is still applied — see `Secret.pendingVerifications`.
 */
export interface PendingVerification {
  /** The participant channel challenged. */
  channelId: string
  /** The secret partition the challenge was issued under. */
  protocolSecretId: string
  version: number
  /** Epoch ms after which an answer is no longer expected or applied. */
  deadline: number
}

/** A dispatched protect round, as persisted on the secret — see `Secret.pendingProtectRounds`. */
export interface PendingProtectRound {
  /** The bag version the library assigned to this round. */
  version: number
  protocolSecretId: string
  /** The bag the round commits when it succeeds, with confirmations so far. */
  bag: ItemBag
  /** Participant channels whose answer is still awaited. */
  channelIds: string[]
  /**
   * Subshares sent to each recipient, by participant id; absent means 1.
   * Absent altogether on rounds persisted before weighted helpers.
   */
  weights?: Record<string, number>
  /** The threshold the round was split with; absent or `null` on rounds persisted before it was recorded. */
  threshold?: number | null
}

/**
 * User-tunable protocol configuration, chosen when the secret is created and
 * fixed for its lifetime.
 *
 * Owned by the front end. `protocolTimeoutSecs` and `unpairAck` are sent to the
 * backend when provisioning actors so backend-run peers agree; the rest never
 * leave the browser. Two secrets on the same server may hold different settings —
 * they are independent owners, exactly as two devices would be.
 */
export interface SecretConfig {
  /**
   * General protocol timeout in seconds. Drives both the library's passive
   * `process()` expiry (via the WASM constructor) and the app's active
   * wall-clock watchdog / auto-reject / pairing-wait timers.
   */
  protocolTimeoutSecs: number
  /**
   * How the app decides that two pairing channels belong to the same user.
   * App-level concern (not protocol). Drives the incoming-pairing modal: with
   * `user`, the helper can atomically "accept and link" against an existing
   * paired channel; `application` is reserved for a future identity-driven
   * mode and is not yet selectable in the wizard.
   */
  authenticationMethod: AuthenticationMethod
  /**
   * Protocol-level unpair acknowledgement policy. Threaded into the WASM
   * `DeRecProtocol` constructor and echoed by the backend so all participants
   * agree on the semantics.
   */
  unpairAck: UnpairAck
  /**
   * Shared-key rotation (SDK 1.0): `off`, `preferred` or `required`. Threaded
   * into the WASM builder (`withKeyRotation`) and fixed into the instance
   * when it is built; advertised to peers at pairing.
   */
  keyRotation: KeyRotation
  /**
   * FE-only UI preference: when `true`, incoming Unpair requests from a peer
   * are auto-accepted; when `false`, the Owner sees a confirmation modal.
   * Purely a UI concern — not threaded into the protocol and not echoed by the
   * backend.
   */
  autoAcceptUnpairRequests: boolean
  /**
   * FE-only UI preference for this secret's actor as a helper: when `true`, a
   * peer's request to store a share is accepted without the confirmation modal.
   */
  autoAcceptStoreShareRequests: boolean
  /**
   * FE-only UI preference for this secret's actor as a helper: when `true`, a
   * peer's verification request is answered without the confirmation modal.
   */
  autoAcceptVerifyShareRequests: boolean
}

/**
 * What one secret overrides of [`SecretConfig`], not what it runs with.
 *
 * A partial rather than a full copy, for the same reason the browser-level
 * `DefaultOverrides` is one: storing a resolved snapshot would strand a secret on
 * the values its node happened to hold the day it was created, and a later
 * reconfiguration would never reach it. Resolve with `resolveSecretConfig`.
 *
 * Declared here rather than beside the resolver so `types.ts` needs no import
 * back from `protocolDefaults.ts`, which already imports from here.
 */
export type SecretConfigOverrides = Partial<SecretConfig>
