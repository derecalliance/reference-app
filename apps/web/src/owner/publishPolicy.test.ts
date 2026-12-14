// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { describe, expect, it } from 'vitest'

import { secret } from '../secret/testSecret'
import {
  defaultWeightFor,
  publishPolicyProblems,
  resolvePublishPolicy,
  withGroupThreshold,
  type PublishPolicy,
} from './publishPolicy'

describe('resolvePublishPolicy', () => {
  it('reads a secret saved before the policy existed as today\'s behaviour', () => {
    const policy = resolvePublishPolicy(secret({ minParticipants: 3 }))

    expect(policy).toEqual({
      defaultThreshold: 3,
      defaultWeights: {},
      proofCleanup: { mode: 'manual' },
    })
  })

  /**
   * Earlier builds let the owner choose the version helpers keep. From SDK
   * 1.0.0-alpha.5 the library chooses it, so whatever was saved is ignored.
   */
  it.each([
    ['the newest committed version', { mode: 'latestCommitted' }],
    ['choose at each publish', { mode: 'select' }],
    ['keep the last N (before SDK 0.0.10)', { mode: 'lastN', n: 3 }],
  ])('ignores a saved choice of the version helpers keep: %s', (_name, helperRetention) => {
    const saved = {
      defaultThreshold: 4,
      defaultWeights: { '901': 2 },
      helperRetention,
      proofCleanup: { mode: 'auto', criterion: 'lastN', n: 2 },
    }

    // A record written by an earlier build: its shape is no longer a valid type.
    const policy = resolvePublishPolicy(secret({ publishPolicy: saved as unknown as PublishPolicy }))

    expect(policy).toEqual({
      defaultThreshold: 4,
      defaultWeights: { '901': 2 },
      proofCleanup: { mode: 'auto', criterion: 'lastN', n: 2 },
    })
  })

  it('reads a saved "follow what helpers keep" cleanup as manual', () => {
    const saved = {
      defaultThreshold: 2,
      defaultWeights: {},
      helperRetention: { mode: 'latestCommitted' },
      proofCleanup: { mode: 'auto', criterion: 'retention' },
    }

    const policy = resolvePublishPolicy(secret({ publishPolicy: saved as unknown as PublishPolicy }))

    expect(policy.proofCleanup).toEqual({ mode: 'manual' })
  })

  it('keeps what the secret saved', () => {
    const saved: PublishPolicy = {
      thresholdMode: 'percent',
      thresholdPercent: 60,
      defaultThreshold: 4,
      defaultWeights: { '901': 2 },
      proofCleanup: { mode: 'auto', criterion: 'lastN', n: 2 },
    }

    expect(resolvePublishPolicy(secret({ publishPolicy: saved }))).toEqual(saved)
  })
})

describe('defaultWeightFor', () => {
  it('is 1 for a helper nobody weighted', () => {
    expect(defaultWeightFor(resolvePublishPolicy(secret()), '901')).toBe(1)
  })
})

describe('publishPolicyProblems', () => {
  const ok: PublishPolicy = {
    defaultThreshold: 2,
    defaultWeights: {},
    proofCleanup: { mode: 'manual' },
  }

  it('accepts a valid policy', () => {
    expect(publishPolicyProblems(ok)).toEqual({})
  })

  it('refuses keeping fewer than one verification copy', () => {
    expect(
      publishPolicyProblems({ ...ok, proofCleanup: { mode: 'auto', criterion: 'lastN', n: 0 } }).cleanupN,
    ).toMatch(/at least 1/)
  })
})

describe('withGroupThreshold (review I3)', () => {
  const legacy = { minParticipants: 2, publishPolicy: undefined }

  it('makes the group\'s threshold the one publish dialogs start from', () => {
    expect(withGroupThreshold(legacy, 3)?.defaultThreshold).toBe(3)
  })

  it('keeps the secret\'s own policy when the roster carries no threshold', () => {
    expect(withGroupThreshold(legacy, undefined)).toBeUndefined()
  })
})
