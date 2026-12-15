// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { createHmac } from 'node:crypto'

import type { Page } from '@playwright/test'

import { test, expect } from './fixtures'
import {
  BACKEND_API_URL,
  expectOwnerDashboard,
  openTab,
  pairParticipant,
  protectSecret,
  resultOf,
  setUpOwner,
} from './app'

/**
 * Shared-key rotation (SDK 1.0), observed on both ends of each helper channel.
 *
 * With rotation on, every sharing round that reaches the threshold moves each
 * helper channel's key one epoch forward:
 * K(e+1) = HMAC-SHA256(K(e), "derec channel key v1" ‖ be32(e+1)). The owner
 * keeps the chain as a `KeyRing` secret and mirrors its newest key into the
 * channel's `SharedKey` row; the helper does the same once a message under the
 * new epoch decrypts. So the owner's stored ring gives the epoch, its
 * `SharedKey` row the key, and the node's actor listing the helper's key — and
 * the spec recomputes the expected key itself rather than trusting either side.
 */

/** Secret-store kinds as the browser store numbers them (`src/stores.ts`). */
const SHARED_KEY = 0
const KEY_RING = 3

const CHAIN_LABEL = 'derec channel key v1'

interface ChannelKeyState {
  epoch: number
  key: Buffer
}

/** The next key along the chain, as the SDK derives it. */
function nextKey(key: Buffer, epoch: number): Buffer {
  const be32 = Buffer.alloc(4)
  be32.writeUInt32BE(epoch)
  return createHmac('sha256', key).update(Buffer.concat([Buffer.from(CHAIN_LABEL), be32])).digest()
}

function fromBase64Url(value: string): Buffer {
  return Buffer.from(value, 'base64url')
}

/**
 * Every channel this owner holds a shared key for, with its epoch and key.
 *
 * A channel with no ring row is at epoch 0 under its shared key, exactly as
 * the SDK reads it. The ring's leading bytes are its version and the newest
 * epoch (big-endian u32), followed by the newest key.
 */
async function ownerChannelKeys(page: Page): Promise<Map<string, ChannelKeyState>> {
  const entries = await page.evaluate(() => {
    const out: [string, string][] = []
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i)
      if (name !== null && /:secret:\d+:\d+$/.test(name)) out.push([name, localStorage.getItem(name) ?? ''])
    }
    return out
  })

  const keys = new Map<string, Buffer>()
  const rings = new Map<string, Buffer>()
  for (const [name, value] of entries) {
    const [, channelId, kind] = /:secret:(\d+):(\d+)$/.exec(name)!
    if (Number(kind) === SHARED_KEY) keys.set(channelId, fromBase64Url(value))
    if (Number(kind) === KEY_RING) rings.set(channelId, fromBase64Url(value))
  }

  const channels = new Map<string, ChannelKeyState>()
  for (const [channelId, key] of keys) {
    const ring = rings.get(channelId)
    if (!ring) {
      channels.set(channelId, { epoch: 0, key })
      continue
    }
    // The SharedKey row mirrors the ring's newest key; a mismatch would mean
    // the two writes drifted apart.
    expect(ring.subarray(5, 37).equals(key), `ring and shared key of channel ${channelId} agree`).toBe(true)
    channels.set(channelId, { epoch: ring.readUInt32BE(1), key })
  }
  return channels
}

/** The key each provisioned helper holds, by the channel the node lists for it. */
async function helperKeysByChannel(page: Page): Promise<Map<string, Buffer>> {
  const { actors } = await resultOf<{
    actors: { role: string; channel_id?: string; shared_key?: string }[]
  }>(await page.request.get(`${BACKEND_API_URL}/actors`))
  const keys = new Map<string, Buffer>()
  for (const actor of actors) {
    if (actor.role === 'helper' && actor.channel_id && actor.shared_key) {
      keys.set(actor.channel_id, fromBase64Url(actor.shared_key))
    }
  }
  return keys
}

/** Set this secret's key rotation and restart it, which is when it applies. */
async function setKeyRotation(page: Page, value: 'off' | 'preferred' | 'required'): Promise<void> {
  await openTab(page, 'Settings')
  const form = page.locator('form[aria-label="Secret settings"]')
  // Nothing to save when it already holds the value: Save stays disabled.
  if ((await form.locator('#ss-key-rotation').inputValue()) === value) return
  await form.locator('#ss-key-rotation').selectOption(value)
  await form.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(form.getByText('Saved.', { exact: true })).toBeVisible()

  await page.reload()
  await expectOwnerDashboard(page)
  await openTab(page, 'Settings')
  await expect(form.locator('#ss-key-rotation')).toHaveValue(value)
}

/** Owner with two paired hosted helpers and a threshold of 2, every round settled. */
async function ownerWithTwoHelpers(page: Page, rotation: 'off' | 'preferred'): Promise<void> {
  await setUpOwner(page, { name: 'Alice', participants: 3, prePaired: 0, minParticipants: 2 })
  await setKeyRotation(page, rotation)
  await pairParticipant(page, { index: 0, mode: 'Inline keys' })
  await pairParticipant(page, { index: 1, mode: 'Inline keys' })
  // A pairing can start a round of its own; wait for it to settle.
  await expect(page.getByRole('button', { name: 'Add Item', exact: true })).toBeEnabled({ timeout: 120_000 })
}

test.describe('key rotation', () => {
  test('each publish moves every helper channel one epoch forward, on both ends', async ({ page, pageErrors }) => {
    test.setTimeout(300_000)
    await ownerWithTwoHelpers(page, 'preferred')

    let before = await ownerChannelKeys(page)
    expect(before.size).toBe(2)

    for (let round = 1; round <= 2; round++) {
      await protectSecret(page, `Item ${round}`, `value-${round}`)

      const after = await ownerChannelKeys(page)
      const helpers = await helperKeysByChannel(page)
      expect([...after.keys()].sort()).toEqual([...before.keys()].sort())

      for (const [channelId, prev] of before) {
        const now = after.get(channelId)!
        expect(now.epoch, `channel ${channelId} after publish ${round}`).toBe(prev.epoch + 1)
        expect(now.key.equals(nextKey(prev.key, now.epoch)), `owner key of channel ${channelId} is K(${now.epoch})`)
          .toBe(true)
        expect(helpers.get(channelId)?.equals(now.key), `helper on channel ${channelId} holds K(${now.epoch})`)
          .toBe(true)
      }
      before = after
    }

    expect(pageErrors).toEqual([])
  })

  test('with rotation off, a publish leaves every channel key where pairing put it', async ({ page, pageErrors }) => {
    test.setTimeout(240_000)
    await ownerWithTwoHelpers(page, 'off')

    const before = await ownerChannelKeys(page)
    expect(before.size).toBe(2)

    await protectSecret(page, 'Item', 'value')

    const after = await ownerChannelKeys(page)
    const helpers = await helperKeysByChannel(page)
    for (const [channelId, prev] of before) {
      const now = after.get(channelId)!
      expect(now.epoch, `channel ${channelId} stays at epoch 0`).toBe(0)
      expect(now.key.equals(prev.key), `owner key of channel ${channelId} unchanged`).toBe(true)
      expect(helpers.get(channelId)?.equals(prev.key), `helper on channel ${channelId} unchanged`).toBe(true)
    }

    expect(pageErrors).toEqual([])
  })
})
