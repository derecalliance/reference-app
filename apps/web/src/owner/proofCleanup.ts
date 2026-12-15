// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import type { ProofVersionUsage } from '../stores'

/**
 * Which of an owner's verification copies to delete. The library prunes them
 * on the publishing device as helpers confirm, and never on a replica;
 * deleting more is the application's choice. Deleting a copy never affects
 * recovery; that version just can no longer be verified from this device.
 */
export interface CleanupCriterion {
  kind: 'lastN'
  /** Keep only the N newest versions. */
  n: number
}

/** What must survive whatever the criterion says. */
export interface CleanupFloor {
  /** The latest committed version: its copies are what verifies the current secret. */
  latest: number
  /** Versions still being published: a copy there is part of an open round. */
  open: readonly number[]
}

/** The versions whose copies `criterion` would delete, newest first. */
export function cleanupCandidates(
  usage: readonly ProofVersionUsage[],
  floor: CleanupFloor,
  criterion: CleanupCriterion,
): number[] {
  const versions = usage.map(u => u.version).sort((a, b) => b - a)
  const kept = new Set(versions.slice(0, criterion.n))
  kept.add(floor.latest)
  for (const v of floor.open) kept.add(v)
  return versions.filter(v => !kept.has(v))
}
