// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { describe, expect, it } from 'vitest'

import { toBase64Url } from '../derecApi'
import {
  RECOGNITION_MESSAGE_ID,
  RECOGNITION_MESSAGE_NAME,
  isRecognitionMessage,
  recognitionMessageOf,
  recoveredRecognitionMessage,
  withRecognitionMessage,
} from './recognitionMessage'

const utf8 = (text: string) => new TextEncoder().encode(text)

describe('recognition message', () => {
  it('uses the conventional id: the UTF-8 bytes of recognition_message', () => {
    expect(RECOGNITION_MESSAGE_ID).toBe('7265636f676e6974696f6e5f6d657373616765')
  })

  it('recognises the entry whether its id is stored as hex or as restored base64url', () => {
    expect(isRecognitionMessage({ id: RECOGNITION_MESSAGE_ID })).toBe(true)
    expect(isRecognitionMessage({ id: toBase64Url(utf8('recognition_message')) })).toBe(true)
    expect(isRecognitionMessage({ id: 'aa' })).toBe(false)
  })

  it('appends the message when the bag has none', () => {
    const items = withRecognitionMessage([{ id: 'aa', name: 'Seed', data: 'one two' }], 'River Plate')

    expect(items).toEqual([
      { id: 'aa', name: 'Seed', data: 'one two' },
      { id: RECOGNITION_MESSAGE_ID, name: RECOGNITION_MESSAGE_NAME, data: 'River Plate' },
    ])
  })

  it('replaces the existing message in place, also one restored with a base64url id', () => {
    const restoredId = toBase64Url(utf8('recognition_message'))
    const items = withRecognitionMessage(
      [
        { id: restoredId, name: RECOGNITION_MESSAGE_NAME, data: 'old' },
        { id: 'aa', name: 'Seed', data: 'one two' },
      ],
      'new',
    )

    expect(items).toHaveLength(2)
    expect(items[0]).toEqual({ id: RECOGNITION_MESSAGE_ID, name: RECOGNITION_MESSAGE_NAME, data: 'new' })
    expect(recognitionMessageOf(items)?.data).toBe('new')
  })

  it('reads the message out of a recovered snapshot, and null when it carries none', () => {
    const seed = { id: toBase64Url(utf8('seed')), name: 'Seed', data: toBase64Url(utf8('one two')) }
    const message = {
      id: toBase64Url(utf8('recognition_message')),
      name: 'Anything',
      data: toBase64Url(utf8('I love spicy food')),
    }

    expect(recoveredRecognitionMessage([seed, message])).toBe('I love spicy food')
    expect(recoveredRecognitionMessage([seed])).toBeNull()
  })
})
