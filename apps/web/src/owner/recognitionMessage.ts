// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { fromBase64Url } from '../derecApi'
import { itemIdHex } from './bag'
import type { Item, RecoveredItem } from '../types'

// ── Recognition message ──────────────────────────────────────────────────────
//
// Fewer than the threshold of colluding helpers can forge a complete secret,
// and when the honest helpers stay silent the forgery arrives as a plain
// `SecretRecovered` the library cannot flag. The defence is the owner's own
// judgement before `restore`, and a seed phrase is hard to judge on sight. So
// the owner writes a message to themselves, kept as one more item: it is
// encrypted with the rest of the bag, so no helper below the threshold can
// read it, and forgers cannot reproduce it.
//
// The id is the DeRec convention (the UTF-8 bytes of `recognition_message`),
// so any application that recovers the secret can find the message.

/** The conventional item id of the recognition message, hex like the ids this app mints. */
export const RECOGNITION_MESSAGE_ID = Array.from(new TextEncoder().encode('recognition_message'), b =>
  b.toString(16).padStart(2, '0'),
).join('')

/** The conventional item name of the recognition message. */
export const RECOGNITION_MESSAGE_NAME = 'Recognition message'

/** Whether `item` is the recognition message, whichever form its id is stored in. */
export function isRecognitionMessage(item: Pick<Item, 'id'>): boolean {
  return itemIdHex(item.id) === RECOGNITION_MESSAGE_ID
}

/** The recognition message among `items`, if the owner set one. */
export function recognitionMessageOf(items: readonly Item[]): Item | undefined {
  return items.find(isRecognitionMessage)
}

/**
 * `items` carrying `message` as the recognition message: the existing entry
 * replaced where it stands, or a new one appended.
 */
export function withRecognitionMessage(items: readonly Item[], message: string): Item[] {
  const entry: Item = { id: RECOGNITION_MESSAGE_ID, name: RECOGNITION_MESSAGE_NAME, data: message }
  return items.some(isRecognitionMessage)
    ? items.map(item => (isRecognitionMessage(item) ? entry : item))
    : [...items, entry]
}

/**
 * The recognition message a recovered secret carries, as text; `null` when it
 * carries none. Recovered ids are the library's base64url rendering of the
 * id bytes, decoded here rather than guessed at like a stored id.
 */
export function recoveredRecognitionMessage(items: readonly RecoveredItem[]): string | null {
  const entry = items.find(item => {
    try {
      return bytesHex(fromBase64Url(item.id)) === RECOGNITION_MESSAGE_ID
    } catch {
      return false
    }
  })
  return entry ? new TextDecoder('utf-8', { fatal: false }).decode(fromBase64Url(entry.data)) : null
}

function bytesHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}
