// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProtocolInstance } from '../../owner/protocol'
import { loadReplicaState, recordReplicaChannel } from '../../replicaFlows'
import { readReplicaId } from '../../replicaIdentity'
import type { RecoveredSecret, Secret } from '../../types'
import { secret } from '../testSecret'
import type { CommandContext } from './context'
import { restoreSecret } from './restore'

const { buildProtocolInstance, apiGetActors } = vi.hoisted(() => ({
  buildProtocolInstance: vi.fn(),
  apiGetActors: vi.fn(),
}))

vi.mock('../../owner/protocol', async importOriginal => ({
  ...(await importOriginal<typeof import('../../owner/protocol')>()),
  buildProtocolInstance,
}))

vi.mock('../../api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../api')>()),
  apiGetActors,
}))

const GRPC = 'grpc://localhost:50051'

/** A bag recovered from two gRPC-only helpers that share the node's one gRPC endpoint. */
const recovered: RecoveredSecret = {
  secretId: '77',
  version: 6,
  label: 'Crypto Seeds',
  snapshot: {
    helpers: [
      { channelId: '11', transports: [{ uri: GRPC, protocol: 'grpc' }], communicationInfo: { name: 'Alex' }, sharedKey: '' },
      { channelId: '22', transports: [{ uri: GRPC, protocol: 'grpc' }], communicationInfo: { name: 'Richard' }, sharedKey: '' },
    ],
    items: [{ id: 'AQID', name: 'Seed', data: 'b25lIHR3bw' }],
  },
}

function grpcHelper(id: string, name: string) {
  return {
    id,
    role: 'helper' as const,
    name,
    transport: { protocol: 'grpc' as const, uri: GRPC },
    transports: [{ protocol: 'grpc' as const, uri: GRPC }],
    secret_id: '1',
  }
}

function fakeInstance(): ProtocolInstance {
  return {
    secretId: '77',
    protocol: {
      restore: vi.fn(async () => []),
      setOwnTransports: vi.fn(async () => {}),
      setCommunicationInfo: vi.fn(async () => {}),
      start: vi.fn(async () => []),
    },
    channelStore: {},
    shareStore: {},
  } as unknown as ProtocolInstance
}

function context(current: Secret) {
  let record = current
  const ctx: CommandContext = {
    log: vi.fn(),
    notify: { error: vi.fn(), info: vi.fn(), outcome: vi.fn() },
    getSecret: () => record,
    commit: vi.fn((next: Secret) => {
      record = next
    }),
    instance: () => null,
    withLock: fn => fn(),
    fold: c => c,
    adoptInstance: vi.fn(),
  }
  return { ctx, committed: () => record }
}

beforeEach(() => {
  buildProtocolInstance.mockReset()
  apiGetActors.mockReset()
})

describe('restoreSecret', () => {
  it('installs the instance it restored into, so protect and verify work without a reload', async () => {
    const instance = fakeInstance()
    buildProtocolInstance.mockReturnValue(instance)
    apiGetActors.mockResolvedValue([])
    const { ctx, committed } = context(secret())

    await expect(restoreSecret(recovered, ctx)).resolves.toBe(true)

    expect(ctx.adoptInstance).toHaveBeenCalledWith(instance)
    expect(committed().secretId).toBe('77')
    // The library writes no tracking shares on restore: the version says so.
    expect(committed().itemBag?.currentVersion.restoredFromRecovery).toBe(true)
  })

  it('takes the threshold the recovered roster was split with as this secret\'s default (SDK 0.0.9)', async () => {
    buildProtocolInstance.mockReturnValue(fakeInstance())
    apiGetActors.mockResolvedValue([])
    const { ctx, committed } = context(secret({ minParticipants: 2 }))

    await restoreSecret({ ...recovered, snapshot: { ...recovered.snapshot, threshold: 3 } }, ctx)

    // The library writes the roster's threshold as the next publish's; the
    // app's default follows it, so the dialog pre-fills what the library uses.
    expect(committed().publishPolicy?.defaultThreshold).toBe(3)
    expect(committed().itemBag?.currentVersion.threshold).toBe(3)
  })

  it('keeps this secret\'s default when the roster predates the recorded threshold', async () => {
    buildProtocolInstance.mockReturnValue(fakeInstance())
    apiGetActors.mockResolvedValue([])
    const { ctx, committed } = context(secret({ minParticipants: 2 }))

    await restoreSecret(recovered, ctx)

    expect(committed().publishPolicy?.defaultThreshold ?? committed().minParticipants).toBe(2)
  })

  it('re-identifies gRPC helpers sharing one endpoint as distinct actors', async () => {
    buildProtocolInstance.mockReturnValue(fakeInstance())
    apiGetActors.mockResolvedValue([grpcHelper('a1', 'Alex'), grpcHelper('r1', 'Richard')])
    const { ctx, committed } = context(secret())

    await restoreSecret(recovered, ctx)

    expect(committed().participants.map(p => p.id)).toEqual(['a1', 'r1'])
    expect(committed().participants.map(p => p.transport)).toEqual([
      { protocol: 'grpc', uri: GRPC },
      { protocol: 'grpc', uri: GRPC },
    ])
  })

  it('keeps the channels the snapshot restores, retiring only the ones paired to recover', async () => {
    const instance = fakeInstance()
    buildProtocolInstance.mockReturnValue(instance)
    apiGetActors.mockResolvedValue([])
    // Restoring on the device that protected the bag: channels 11 and 22 are
    // the very ones the snapshot names. 33 was paired only to recover.
    const running = fakeInstance()
    const paired = (channelId: string) => ({
      id: `h${channelId}`,
      name: `Helper ${channelId}`,
      channelId,
      transport: { protocol: 'https' as const, uri: `http://localhost:5000/derec/h${channelId}` },
      secretShares: [],
      connectionStatus: 'paired' as const,
    })
    const { ctx } = context(secret({ participants: [paired('11'), paired('22'), paired('33')] }))
    ctx.instance = () => running

    await expect(restoreSecret(recovered, ctx)).resolves.toBe(true)

    const unpaired = vi
      .mocked(running.protocol.start)
      .mock.calls.map(call => (call as unknown[])[1] as { channel_id: string })
      .map(params => params.channel_id)
    expect(unpaired).toEqual(['33'])
  })

  it('does not install anything when the restore itself fails', async () => {
    const instance = fakeInstance()
    vi.mocked(instance.protocol.restore).mockRejectedValue(new Error('ALREADY_RESTORED'))
    buildProtocolInstance.mockReturnValue(instance)
    const { ctx } = context(secret())

    await expect(restoreSecret(recovered, ctx)).resolves.toBe(false)

    expect(ctx.adoptInstance).not.toHaveBeenCalled()
    expect(ctx.commit).not.toHaveBeenCalled()
  })
})

describe('restoreSecret with a replica group', () => {
  const HTTP = (name: string) => `http://localhost:5000/derec/${name}`

  /** The same bag, protected from a device (1001) mirrored to a hosted replica (2002). */
  const withGroup: RecoveredSecret = {
    ...recovered,
    snapshot: {
      ...recovered.snapshot,
      replicas: {
        channelId: '700',
        sharedKey: '',
        members: [
          { replicaId: '1001', role: 'Source', transports: [{ uri: HTTP('lost'), protocol: 'https' }], communicationInfo: { name: 'Lost laptop' } },
          { replicaId: '2002', role: 'Destination', transports: [{ uri: HTTP('r1'), protocol: 'https' }], communicationInfo: { name: 'Hosted replica' } },
        ],
      },
    },
  }

  const replicaHelper = {
    id: 'r1',
    role: 'helper' as const,
    name: 'Hosted replica',
    transport: { protocol: 'https' as const, uri: HTTP('r1') },
    transports: [{ protocol: 'https' as const, uri: HTTP('r1') }],
    secret_id: '1',
  }

  afterEach(() => localStorage.clear())

  function builtReplicaId(): bigint {
    return (buildProtocolInstance.mock.calls[0][0] as { replicaId: bigint }).replicaId
  }

  it('keeps this device\'s own replica id: restore adopts no identity from the roster (SDK 1.0)', async () => {
    buildProtocolInstance.mockReturnValue(fakeInstance())
    apiGetActors.mockResolvedValue([replicaHelper])
    // This device's own id, minted when the secret started — not in the group.
    localStorage.setItem('derec:replica-id:v1', '5555')
    const { ctx } = context(secret())

    await expect(restoreSecret(withGroup, ctx)).resolves.toBe(true)

    expect(builtReplicaId()).toBe(5555n)
    expect(readReplicaId('v1')).toBe(5555n)
  })

  it('lists no replica: the library writes no group, and the device publishes as a lone owner', async () => {
    const instance = fakeInstance()
    vi.mocked(instance.protocol.restore).mockResolvedValue([
      { type: 'PeerNotRestored', channel_id: '700', replica_id: '1001', reason: 'ReplicaGroupDropped' },
      { type: 'PeerNotRestored', channel_id: '700', replica_id: '2002', reason: 'ReplicaGroupDropped' },
    ] as never)
    buildProtocolInstance.mockReturnValue(instance)
    apiGetActors.mockResolvedValue([replicaHelper])
    const { ctx, committed } = context(secret())

    await restoreSecret(withGroup, ctx)

    expect(committed().participants.some(p => p.channelId === '700')).toBe(false)
    expect(committed().participants.map(p => p.channelId)).toEqual(['11', '22'])
    // The roster is still recorded on the version, as what was recovered.
    expect(committed().itemBag?.currentVersion.replicas?.channelId).toBe('700')
  })

  it('drops the replica channels this device recorded, which the wipe took with it', async () => {
    buildProtocolInstance.mockReturnValue(fakeInstance())
    apiGetActors.mockResolvedValue([])
    localStorage.setItem('derec:replica-id:v1', '1001')
    recordReplicaChannel('v1', { channelId: '700', role: 'replica_source', peerReplicaId: '2002' })
    const existing = {
      id: 'replica-actor',
      name: 'My hosted replica',
      channelId: '700',
      transport: { protocol: 'https' as const, uri: HTTP('r1') },
      secretShares: [],
      connectionStatus: 'paired' as const,
      peerRole: 'replica_destination' as const,
    }
    const { ctx, committed } = context(secret({ participants: [existing] }))

    await restoreSecret(withGroup, ctx)

    expect(committed().participants.some(p => p.channelId === '700')).toBe(false)
    expect(loadReplicaState('v1').channels).toEqual({})
  })
})

describe('restoreSecret version arguments', () => {
  it('passes the newest version discovery found, and keeps no recovery channel', async () => {
    const instance = fakeInstance()
    buildProtocolInstance.mockReturnValue(instance)
    apiGetActors.mockResolvedValue([])
    const discovered = (channelId: string, versions: number[]) => ({
      id: `h${channelId}`,
      name: `Helper ${channelId}`,
      channelId,
      transport: { protocol: 'https' as const, uri: `http://localhost:5000/derec/h${channelId}` },
      secretShares: [],
      connectionStatus: 'paired' as const,
      discoveredVersions: versions.map(version => ({ secretId: '77', version, description: '' })),
    })
    const other = { ...discovered('44', []), discoveredVersions: [{ secretId: '99', version: 40, description: '' }] }
    const { ctx } = context(secret({ participants: [discovered('33', [5, 6]), discovered('34', [6, 9]), other] }))

    await restoreSecret(recovered, ctx)

    // Version 6 is restored; a helper already holds 9, so the next publish is 10.
    expect(instance.protocol.restore).toHaveBeenCalledWith(expect.anything(), 6, 9, [])
  })

  it('passes the restored version when nothing newer was discovered', async () => {
    const instance = fakeInstance()
    buildProtocolInstance.mockReturnValue(instance)
    apiGetActors.mockResolvedValue([])
    const { ctx } = context(secret())

    await restoreSecret(recovered, ctx)

    expect(instance.protocol.restore).toHaveBeenCalledWith(expect.anything(), 6, 6, [])
  })
})
