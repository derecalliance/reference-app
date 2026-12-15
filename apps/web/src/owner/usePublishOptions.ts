// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { publishTargets } from '../ownerPairing'
import type { PairedParticipant } from '../types'
import type { PublishContext } from '../secret/types'
import { hasNoSharingProblems, sharingProblems } from './sharingSettings'

export interface PublishOptionsState {
  /** The helpers this publish goes to — see `publishTargets`. */
  helpers: PairedParticipant[]
  /** `false` while the secret's threshold and weights would make the SDK refuse the round. */
  canPublish: boolean
}

/**
 * What a publish dialog's `PublishOptionsPanel` shows: the helpers the round
 * goes to, and whether the secret's threshold and weights, read from
 * `context.policy`, let it go out.
 */
export function usePublishOptions(
  participants: readonly PairedParticipant[],
  pendingChannelIds: ReadonlySet<string>,
  context: PublishContext,
): PublishOptionsState {
  const helpers = publishTargets(participants, pendingChannelIds)
  return { helpers, canPublish: hasNoSharingProblems(sharingProblems(helpers, context.policy)) }
}
