// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { PairedParticipant } from '../types'
import { PublishOptionsPanel } from './PublishOptionsPanel'
import type { PublishPolicy } from './publishPolicy'

function helper(n: number): PairedParticipant {
  return {
    id: `h${n}`,
    name: `Helper ${n}`,
    channelId: `90${n}`,
    transport: { protocol: 'https', uri: '' },
    secretShares: [],
    connectionStatus: 'paired',
    peerRole: 'helper',
  }
}

const helpers = [helper(1), helper(2)]
const latest: PublishPolicy = {
  defaultThreshold: 2,
  defaultWeights: {},
  proofCleanup: { mode: 'manual' },
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function render(policy: PublishPolicy) {
  act(() => root.render(<PublishOptionsPanel helpers={helpers} policy={policy} />))
}

describe('PublishOptionsPanel', () => {
  /**
   * From SDK 1.0.0-alpha.5 the library chooses the version helpers keep, so
   * a publish offers no choice of it.
   */
  it('offers no choice of the version helpers keep, and says the library makes it', () => {
    render(latest)

    expect(host.querySelector('input[name="po-keep"]')).toBeNull()
    expect(host.textContent).toContain('The DeRec library chooses which earlier version helpers keep')
  })

  it('shows the secret\'s threshold and weights read-only, pointing to the Channels tab', () => {
    render({ ...latest, defaultWeights: { '901': 2 }, defaultThreshold: 2 })

    expect(host.textContent).toContain('Threshold 2 of 3 subshares across 2 helpers: Helper 1 ×2, Helper 2 ×1')
    expect(host.textContent).toContain('Set on the Channels tab')
    expect(host.querySelector('input[type="number"]')).toBeNull()
  })

  it('says why a publish cannot go out when the threshold and weights do not work', () => {
    render({ ...latest, defaultThreshold: 5 })

    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/below the threshold of 5.*Channels tab/)
  })
})
