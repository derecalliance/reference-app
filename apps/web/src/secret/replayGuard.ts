// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { envelope } from '@derec-alliance/web'

import { errorText } from '../errorText'
import { sha256 } from '../sha256'

/** One remembered envelope id: its hex id → when it may be forgotten, in Unix seconds. */
type IdLog = Record<string, number>

/**
 * Drops a message delivered twice, or delivered back to the device that sent
 * it.
 *
 * This is the application's job. `process` handles every copy of a message
 * within the inbound window, and both ends of a channel encrypt under one key,
 * so a message reflected to its sender decrypts there as the peer's. Nothing a
 * copy carries in the clear tells it apart — sequence and trace id are
 * unauthenticated, and an envelope can be re-encoded — so copies are
 * recognised by the envelope's encrypted payload (`envelope.encrypted_payload`),
 * which cannot change without failing decryption and differs for every
 * message. The log keys on its SHA-256.
 *
 * The rule kept here: keep the id of every envelope sent and of every one
 * `process` accepted until `max(sent or received at, its timestamp) + the
 * inbound window`, and drop an inbound envelope whose id is kept. Ids live in
 * localStorage under the secret's namespace, so a copy replayed after a reload
 * is still recognised, and every instance of the page — one per secret, one
 * per owner it helps — sees what the others sent.
 */
export class ReplayGuard {
  private readonly storageKey: string
  /** The inbound window, `inbound_message_secs`, in seconds. */
  private readonly windowSecs: number
  private readonly nowSecs: () => number

  constructor(namespace: string, windowSecs: number, nowSecs: () => number = () => Math.floor(Date.now() / 1000)) {
    this.storageKey = `${namespace}:seen-message-ids`
    this.windowSecs = windowSecs
    this.nowSecs = nowSecs
  }

  /**
   * Whether `bytes` is a copy of a message this device already sent or
   * accepted. Bytes that are not an envelope are never a copy: `process`
   * refuses them on its own and says why.
   */
  isCopy(bytes: Uint8Array): boolean {
    const id = messageIdOf(bytes)
    if (id === null) return false
    const expiresAt = this.load()[id.hex]
    return expiresAt !== undefined && expiresAt >= this.nowSecs()
  }

  /** Remember `bytes` — sent by this device, or accepted by `process`. */
  remember(bytes: Uint8Array): void {
    const id = messageIdOf(bytes)
    if (id === null) return
    const now = this.nowSecs()
    const log = this.load()
    // Expired ids go on every write, so the log never outgrows one window.
    for (const [hex, expiresAt] of Object.entries(log)) if (expiresAt < now) delete log[hex]
    log[id.hex] = Math.max(now, id.timestamp) + this.windowSecs
    try {
      localStorage.setItem(this.storageKey, JSON.stringify(log))
    } catch (err) {
      // A full storage must not stop a message from being sent or folded; the
      // id is simply not kept, which is how every copy was treated before.
      console.warn(`Could not remember a message id: ${errorText(err)}`)
    }
  }

  private load(): IdLog {
    try {
      const raw = localStorage.getItem(this.storageKey)
      const parsed: unknown = raw ? JSON.parse(raw) : {}
      return parsed && typeof parsed === 'object' ? (parsed as IdLog) : {}
    } catch {
      return {}
    }
  }
}

/** When the envelope in `bytes` says it was sent, in Unix seconds, or `null` when it is not an envelope. */
export function sentAtOf(bytes: Uint8Array): number | null {
  return envelopeTimestampSecs(bytes)
}

/**
 * The envelope's identity as a map key, or `null` when the bytes are not an
 * envelope, or one with nothing encrypted in it (every such envelope would
 * share one id).
 */
function messageIdOf(bytes: Uint8Array): { hex: string; timestamp: number } | null {
  let payload: Uint8Array
  try {
    payload = envelope.encrypted_payload(bytes)
  } catch {
    return null
  }
  if (payload.length === 0) return null
  const hex = Array.from(sha256(payload), b => b.toString(16).padStart(2, '0')).join('')
  return { hex, timestamp: envelopeTimestampSecs(bytes) ?? 0 }
}

/** `DeRecMessage.timestamp` is field 5, a `google.protobuf.Timestamp` whose field 1 is `seconds`. */
const TIMESTAMP_FIELD = 5
const SECONDS_FIELD = 1

/**
 * `DeRecMessage.timestamp.seconds`, read straight off the wire: the SDK has
 * no reader for it, and only this one field is needed. `null` when the bytes
 * do not decode or carry no timestamp.
 */
export function envelopeTimestampSecs(bytes: Uint8Array): number | null {
  const timestamp = findField(bytes, TIMESTAMP_FIELD, 2)
  if (timestamp === null || typeof timestamp === 'number') return null
  const seconds = findField(timestamp, SECONDS_FIELD, 0)
  return typeof seconds === 'number' ? seconds : timestamp.length === 0 ? 0 : null
}

/**
 * The last occurrence of `field` with `wireType` in a protobuf message: a
 * number for a varint, the bytes for a length-delimited field. `null` when it
 * is absent or the message is malformed.
 */
function findField(bytes: Uint8Array, field: number, wireType: 0 | 2): number | Uint8Array | null {
  let pos = 0
  let found: number | Uint8Array | null = null

  const varint = (): number | null => {
    let value = 0
    let scale = 1
    for (let i = 0; i < 10; i++) {
      if (pos >= bytes.length) return null
      const byte = bytes[pos++]
      value += (byte & 0x7f) * scale
      if ((byte & 0x80) === 0) return value
      scale *= 128
    }
    return null
  }

  while (pos < bytes.length) {
    const key = varint()
    if (key === null) return null
    const type = key % 8
    const number = Math.floor(key / 8)
    if (type === 0) {
      const value = varint()
      if (value === null) return null
      if (number === field && wireType === 0) found = value
    } else if (type === 2) {
      const length = varint()
      if (length === null || pos + length > bytes.length) return null
      if (number === field && wireType === 2) found = bytes.subarray(pos, pos + length)
      pos += length
    } else if (type === 1) {
      pos += 8
    } else if (type === 5) {
      pos += 4
    } else {
      return null
    }
  }
  return pos === bytes.length ? found : null
}
