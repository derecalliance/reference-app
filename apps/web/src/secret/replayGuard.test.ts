import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Test envelopes are real protobuf: `timestamp` (field 5, `{ seconds }`) then
 * a one-byte encrypted `message` (field 6). The mocked SDK reader returns that
 * last byte, as the real one returns the field.
 */
vi.mock('@derec-alliance/web', () => ({
  envelope: {
    encrypted_payload: (bytes: Uint8Array) => {
      if (bytes[0] !== 0x2a || bytes[bytes.length - 3] !== 0x32) throw new Error('not an envelope')
      return bytes.slice(bytes.length - 1)
    },
  },
}))

import { envelopeTimestampSecs, ReplayGuard } from './replayGuard'

function varint(value: number): number[] {
  const out: number[] = []
  while (value >= 0x80) {
    out.push((value % 0x80) | 0x80)
    value = Math.floor(value / 0x80)
  }
  out.push(value)
  return out
}

function envelope(payload: number, seconds: number): Uint8Array {
  const timestamp = [0x08, ...varint(seconds)]
  return new Uint8Array([0x2a, timestamp.length, ...timestamp, 0x32, 1, payload])
}

describe('ReplayGuard', () => {
  let now = 100
  const guard = () => new ReplayGuard('ns', 30, () => now)

  beforeEach(() => {
    localStorage.clear()
    now = 100
  })

  it('recognises a copy of a message it remembered, across instances of the page', () => {
    guard().remember(envelope(7, 100))
    expect(guard().isCopy(envelope(7, 100))).toBe(true)
    // Re-stamped in the clear, it is still the same message.
    expect(guard().isCopy(envelope(7, 101))).toBe(true)
    expect(guard().isCopy(envelope(8, 100))).toBe(false)
  })

  it('forgets an id once its window has passed, counted from the later of now and its timestamp', () => {
    guard().remember(envelope(7, 120))
    now = 150
    expect(guard().isCopy(envelope(7, 120))).toBe(true)
    now = 151
    expect(guard().isCopy(envelope(7, 120))).toBe(false)
  })

  it('never takes bytes that are not an envelope for a copy', () => {
    guard().remember(new Uint8Array([1, 2, 3]))
    expect(guard().isCopy(new Uint8Array([1, 2, 3]))).toBe(false)
  })

  it('drops expired ids when it writes', () => {
    guard().remember(envelope(1, 100))
    now = 200
    guard().remember(envelope(2, 200))
    expect(Object.keys(JSON.parse(localStorage.getItem('ns:seen-message-ids') ?? '{}'))).toHaveLength(1)
  })
})

describe('envelopeTimestampSecs', () => {
  it('reads the seconds of the envelope timestamp, multi-byte varints included', () => {
    expect(envelopeTimestampSecs(envelope(1, 1_765_000_000))).toBe(1_765_000_000)
  })

  it('is null for bytes that do not decode', () => {
    expect(envelopeTimestampSecs(new Uint8Array([0x2a, 9, 1]))).toBeNull()
  })

  it('is null for an envelope with no timestamp', () => {
    expect(envelopeTimestampSecs(new Uint8Array([0x32, 1, 7]))).toBeNull()
  })
})
