// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getOrCreateReplicaId, readReplicaId, resetReplicaId } from './replicaIdentity'
import { clearNamespace } from './stores'

const OWNER = 'owner-1'

describe('replicaIdentity', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('returns a stable id across calls', () => {
    const first = getOrCreateReplicaId(OWNER)
    const second = getOrCreateReplicaId(OWNER)

    expect(second).toBe(first)
  })

  it('mints a u64-range bigint', () => {
    const id = getOrCreateReplicaId(OWNER)

    expect(id).toBeGreaterThanOrEqual(0n)
    expect(id).toBeLessThan(2n ** 64n)
  })

  /** `0` is the protocol's absent replica id: the SDK refuses to build with it. */
  describe('never the reserved id 0', () => {
    afterEach(() => vi.restoreAllMocks())

    it('mints again when the random draw is 0', () => {
      let draws = 0
      vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
        ;(array as unknown as BigUint64Array)[0] = draws++ === 0 ? 0n : 7n
        return array
      })

      expect(getOrCreateReplicaId(OWNER)).toBe(7n)
    })

    it('replaces a stored 0 with a fresh id', () => {
      localStorage.setItem(`derec:replica-id:${OWNER}`, '0')

      const id = getOrCreateReplicaId(OWNER)

      expect(id).not.toBe(0n)
      expect(readReplicaId(OWNER)).toBe(id)
    })
  })

  it('gives each owner its own identity', () => {
    // Two tabs are two logical devices. Sharing one replica id would present
    // them to a peer as the same device, which is the whole reason this is
    // keyed per owner rather than per origin.
    expect(getOrCreateReplicaId('owner-a')).not.toBe(getOrCreateReplicaId('owner-b'))
  })

  it('survives a namespace wipe, because identity outlives the secret', () => {
    // Adoption clears `derec:owner:{id}:` to take on another device's secret.
    // The identity key sits outside that partition deliberately.
    const before = getOrCreateReplicaId(OWNER)
    localStorage.setItem(`derec:owner:${OWNER}:123:contact-index`, '[]')

    clearNamespace(`owner:${OWNER}`)

    expect(getOrCreateReplicaId(OWNER)).toBe(before)
  })

  it('mints a new id after an explicit reset', () => {
    const before = getOrCreateReplicaId(OWNER)
    resetReplicaId(OWNER)

    expect(getOrCreateReplicaId(OWNER)).not.toBe(before)
  })

  it('resetting one owner leaves another owner’s identity alone', () => {
    const other = getOrCreateReplicaId('owner-b')
    getOrCreateReplicaId('owner-a')

    resetReplicaId('owner-a')

    expect(getOrCreateReplicaId('owner-b')).toBe(other)
  })
})

describe('readReplicaId', () => {
  beforeEach(() => localStorage.clear())

  it('reads the stored id and never mints one', () => {
    // Rendering uses this. A minting read in render wrote an id back into
    // storage a browser-data reset had just cleared.
    expect(readReplicaId('v1')).toBeNull()
    expect(localStorage.length).toBe(0)

    const minted = getOrCreateReplicaId('v1')
    expect(readReplicaId('v1')).toBe(minted)
  })
})
