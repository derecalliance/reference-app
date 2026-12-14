// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import type { PairedParticipant } from '../types'
import { InfoTooltip } from '../InfoTooltip'
import type { PublishPolicy } from './publishPolicy'
import {
  sharingProblems,
  sharingProblemSummary,
  sharingTotal,
  sharingWeights,
  thresholdOutcome,
  thresholdRaisedText,
} from './sharingSettings'

interface PublishOptionsPanelProps {
  /** The helpers this publish goes to — see `publishTargets`. */
  helpers: readonly PairedParticipant[]
  policy: PublishPolicy
}

/**
 * What one publish uses, shared by every publish dialog: the threshold and
 * each helper's weight — the secret's, set on the Channels tab and shown here
 * read-only.
 */
export function PublishOptionsPanel({ helpers, policy }: PublishOptionsPanelProps) {
  const problem = sharingProblemSummary(sharingProblems(helpers, policy))
  const weights = sharingWeights(helpers, policy)
  const total = sharingTotal(helpers, policy)
  const outcome = thresholdOutcome(helpers, policy)
  const raisedText = thresholdRaisedText(outcome, total)

  return (
    <div className="publish-options">
      <div className="form-field">
        <span className="form-label">Threshold and weights</span>
        {helpers.length === 0 ? (
          <p className="empty-hint">No paired helpers to share with yet.</p>
        ) : (
          <>
            <p className="empty-hint">
              Threshold <strong>{outcome.threshold}</strong>
              {outcome.percent !== null && ` (at least ${outcome.percent}%)`}
              {raisedText && (
                <InfoTooltip label="Why the threshold is above the percentage" variant="info">
                  {raisedText}
                </InfoTooltip>
              )}{' '}
              of {total} subshares across {helpers.length}{' '}
              helper{helpers.length === 1 ? '' : 's'}:{' '}
              {helpers.map(h => `${h.name} ×${weights.get(h.channelId)}`).join(', ')}. Set on the Channels tab.
            </p>
            {problem && <p className="field-error" role="alert">{problem}.</p>}
          </>
        )}
      </div>

      <div className="form-field">
        <span className="form-label">Earlier version helpers keep</span>
        <p className="empty-hint">
          Helpers keep this new version and at most one earlier version, and drop the rest. The DeRec
          library chooses which earlier version helpers keep: the newest one whose publish did not fall
          short of its threshold.
        </p>
      </div>
    </div>
  )
}
