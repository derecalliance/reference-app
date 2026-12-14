// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

//! Behaviour every store implementation must have, independent of engine.
//!
//! Written against the in-memory stores first, so it is proven to catch real
//! breakage before any SQL exists — a suite that has only ever run against the
//! implementation it was written from is not evidence of anything.
//!
//! Each function takes an empty store and leaves it dirty. Callers construct a
//! fresh one per call.
//!
//! Two properties matter more than the individual assertions and are checked
//! throughout: every operation is partitioned by `secret_id`, and a `u64` id
//! near `u64::MAX` round-trips exactly. The second is what an `i64` bit-cast
//! would break invisibly.
//!
//! Every store method returns a future of `Result`, so each call ends in
//! `.expect(...)`: an in-memory store cannot fail, and a SQL store failing
//! here is a test failure rather than something to handle. Note also that
//! `SecretValue` derives only `Clone` — no `Debug` — so its mismatches are
//! reported with written-out messages rather than `{:?}`.

use derec_library::protocol::types::{ChannelStatus, HelperFilter, KeyRing, SharingRoundState};
use derec_library::protocol::{
    ChannelQuery, ChannelRecord, DeRecChannelStore, DeRecSecretStore, DeRecShareStore,
    DeRecStateStore, DeRecUserSecretStore, HelperChannel, SecretKind, SecretValue, Share,
    StateItem, UserSecrets,
};
use derec_library::types::ChannelId;

/// An id above `i64::MAX`. Stored as TEXT it round-trips; bit-cast to `i64` it
/// comes back negative and sorts wrong.
pub const HIGH_ID: u64 = u64::MAX - 7;

/// Two secrets, to prove partitioning.
pub const SECRET_A: u64 = 11;
pub const SECRET_B: u64 = 22;

/// A helper channel with a single HTTPS endpoint.
///
/// Every field is written out: `HelperChannel` has no `Default`, which the
/// existing unit tests in `stores.rs` also work around this way.
fn helper_channel(channel_id: u64) -> HelperChannel {
    HelperChannel {
        channel_id: ChannelId(channel_id),
        transports: derec_proto::TransportProtocol {
            uri: format!("https://example.test/derec/{channel_id}"),
            protocol: derec_proto::Protocol::Https as i32,
        }
        .into(),
        communication_info: Default::default(),
        peer_role: derec_proto::SenderKind::Owner,
        status: ChannelStatus::Paired,
        created_at: 0,
        weight: 1,
    }
}

/// Two stores that represent *different instances* must not see each other's
/// rows, even when both are asked about the same `secret_id`.
///
/// This is not the same property as `secret_id` partitioning, and checking one
/// does not check the other. An actor runs its own instance plus one replica
/// instance per owner it mirrors, and a replica instance is bound to the
/// *mirrored owner's* secret — so two actors mirroring one owner legitimately
/// hold instances carrying an identical `secret_id`. Two helpers acting as
/// replicas for one owner is the ordinary case.
///
/// While each instance owned a private in-memory map this held by accident, and
/// a shared database removes the accident. It first goes wrong in *listings*:
/// `helpers(secret_id, ..)` returns every row for that secret regardless of
/// which instance wrote it.
///
/// Callers pass two stores built for different instances over the same backing
/// store. An implementation that ignores instance identity fails here.
pub async fn channel_stores_are_isolated_per_instance<S: DeRecChannelStore>(
    first: &mut S,
    second: &mut S,
) {
    first
        .save(SECRET_A, ChannelRecord::Helper(helper_channel(HIGH_ID)))
        .await
        .expect("save");

    assert!(
        second
            .load(
                SECRET_A,
                ChannelQuery::Helper {
                    channel_id: ChannelId(HIGH_ID)
                }
            )
            .await
            .expect("readable")
            .is_none(),
        "one instance must not load another's channel, even under the same secret_id"
    );

    assert!(
        second
            .helpers(SECRET_A, HelperFilter::default())
            .await
            .expect("readable")
            .is_empty(),
        "listing is where this goes wrong first: one instance must not see \
         another's channels under the same secret_id"
    );

    // And the writer still sees its own.
    assert_eq!(
        first
            .helpers(SECRET_A, HelperFilter::default())
            .await
            .expect("readable")
            .len(),
        1,
        "isolation must not cost the writer its own row"
    );
}

/// Every `DeRecChannelStore` behaviour the protocol relies on.
pub async fn channel_store_conforms<S: DeRecChannelStore>(store: &mut S) {
    let query = |id: u64| ChannelQuery::Helper {
        channel_id: ChannelId(id),
    };

    // Absent before saved.
    assert!(
        store
            .load(SECRET_A, query(HIGH_ID))
            .await
            .expect("readable")
            .is_none(),
        "an unsaved channel must not load"
    );

    store
        .save(SECRET_A, ChannelRecord::Helper(helper_channel(HIGH_ID)))
        .await
        .expect("save");

    // Round-trips, including an id above i64::MAX.
    let loaded = store
        .load(SECRET_A, query(HIGH_ID))
        .await
        .expect("readable")
        .expect("a saved channel loads");
    match loaded {
        ChannelRecord::Helper(h) => assert_eq!(h.channel_id.0, HIGH_ID, "id must survive exactly"),
        _ => panic!("expected a helper record, got a replica one"),
    }

    // Partitioned: the same channel id under another secret is a different row.
    assert!(
        store
            .load(SECRET_B, query(HIGH_ID))
            .await
            .expect("readable")
            .is_none(),
        "channels must be partitioned by secret_id"
    );

    // Save is upsert, not insert: re-saving replaces rather than duplicating.
    store
        .save(SECRET_A, ChannelRecord::Helper(helper_channel(HIGH_ID)))
        .await
        .expect("save");
    assert_eq!(
        store
            .helpers(SECRET_A, HelperFilter::default())
            .await
            .expect("readable")
            .len(),
        1,
        "saving the same channel twice must not duplicate it"
    );

    // An unlinked channel is linked to itself, not to nothing.
    //
    // Callers use this as the channel set to read shares over: a helper
    // answering a recovery request asks for the linked set of the channel it
    // was reached on, then looks for shares across it. Returning an empty list
    // there makes the helper report that it holds no shares at all, which
    // presents as a recovery that discovers every helper and finds no versions.
    assert_eq!(
        store
            .linked_channels(SECRET_A, ChannelId(HIGH_ID))
            .await
            .expect("readable"),
        vec![ChannelId(HIGH_ID)],
        "an unlinked channel must return itself"
    );

    // Links are bidirectional.
    store
        .save(SECRET_A, ChannelRecord::Helper(helper_channel(5)))
        .await
        .expect("save");
    store
        .link_channel(SECRET_A, ChannelId(HIGH_ID), ChannelId(5))
        .await
        .expect("link");

    let from_high = store
        .linked_channels(SECRET_A, ChannelId(HIGH_ID))
        .await
        .expect("readable");
    let from_five = store
        .linked_channels(SECRET_A, ChannelId(5))
        .await
        .expect("readable");
    assert!(
        from_high.iter().any(|c| c.0 == 5),
        "link must be visible from the channel it was made on"
    );
    assert!(
        from_five.iter().any(|c| c.0 == HIGH_ID),
        "link must be visible from the other side"
    );
    // Each side still includes itself, so the set is usable directly as "every
    // channel that may carry this owner's shares".
    assert!(
        from_high.iter().any(|c| c.0 == HIGH_ID),
        "a linked channel must still include itself"
    );
    assert!(
        from_five.iter().any(|c| c.0 == 5),
        "a linked channel must still include itself"
    );

    // Remove reports whether it removed anything.
    assert!(
        store
            .remove(SECRET_A, query(HIGH_ID))
            .await
            .expect("remove"),
        "removing a present channel reports true"
    );
    assert!(
        !store
            .remove(SECRET_A, query(HIGH_ID))
            .await
            .expect("remove"),
        "removing an absent channel reports false"
    );

    // SDK 1.0 batch calls: `save` and `remove` per entry, in one call.
    store
        .save_many(
            SECRET_A,
            vec![
                ChannelRecord::Helper(helper_channel(41)),
                ChannelRecord::Helper(helper_channel(HIGH_ID - 1)),
            ],
        )
        .await
        .expect("save_many");
    for id in [41, HIGH_ID - 1] {
        assert!(
            store
                .load(SECRET_A, query(id))
                .await
                .expect("readable")
                .is_some(),
            "save_many must store every record"
        );
    }
    store
        .save_many(SECRET_A, Vec::new())
        .await
        .expect("an empty save_many writes nothing");
    store
        .remove_many(SECRET_A, &[query(41), query(HIGH_ID - 1), query(9_999)])
        .await
        .expect("remove_many skips what is not stored");
    for id in [41, HIGH_ID - 1] {
        assert!(
            store
                .load(SECRET_A, query(id))
                .await
                .expect("readable")
                .is_none(),
            "remove_many must remove every record it names"
        );
    }
}

/// Every `DeRecShareStore` behaviour the protocol relies on.
///
/// Note the signatures: `save` takes `(secret_id, channel_id, share)` with no
/// replica argument, and both `load_all` and `load` take a channel-id slice or
/// channel. The key is `(secret_id, channel_id, version)`.
pub async fn share_store_conforms<S: DeRecShareStore>(store: &mut S) {
    let channel = ChannelId(HIGH_ID);

    assert_eq!(
        store.latest_version(SECRET_A).await.expect("readable"),
        None,
        "no shares means no latest version"
    );

    for version in [1u32, 2, 3] {
        store
            .save(
                SECRET_A,
                channel,
                Share {
                    secret_id: SECRET_A,
                    version,
                    bytes: vec![version as u8, 0xff, 0x00],
                    subshares: Some(version),
                    threshold: Some(2),
                },
            )
            .await
            .expect("save");
    }

    assert_eq!(
        store.latest_version(SECRET_A).await.expect("readable"),
        Some(3),
        "latest_version must be the maximum, not the most recently written"
    );

    // Binary survives the round trip byte for byte — base64 encoding is an
    // implementation detail that must not be observable.
    let all = store
        .load_all(SECRET_A, &[channel])
        .await
        .expect("readable");
    let three = all
        .iter()
        .find(|s| s.version == 3)
        .expect("version 3 was saved");
    assert_eq!(
        three.bytes,
        vec![3u8, 0xff, 0x00],
        "share bytes must round-trip exactly, including 0xff and 0x00"
    );
    // SDK 0.0.9: the owner's per-version subshare count and threshold are
    // stored on its copy and must come back unchanged — recoverability of an
    // old version is judged from them.
    assert_eq!(three.subshares, Some(3), "subshares must round-trip");
    assert_eq!(three.threshold, Some(2), "threshold must round-trip");

    // An explicit version filter narrows; an empty one means "every version".
    let filtered = store.load(SECRET_A, channel, &[2]).await.expect("readable");
    assert_eq!(filtered.len(), 1, "a version filter must narrow the result");
    assert_eq!(filtered[0].version, 2);

    // A `Share` is self-describing: its own `secret_id` is the secret the share
    // belongs to, which is NOT necessarily the partition it is filed under. On
    // a helper the partition is the helper's own instance while the share
    // belongs to the *owner's* secret, so a store that reconstructs this field
    // from the partition argument corrupts every share a helper holds.
    //
    // Saved under SECRET_A, belonging to SECRET_B — deliberately different, so
    // reconstructing from the partition cannot accidentally pass.
    store
        .save(
            SECRET_A,
            channel,
            Share {
                secret_id: SECRET_B,
                version: 9,
                bytes: vec![9],
                subshares: None,
                threshold: None,
            },
        )
        .await
        .expect("save");

    let foreign = store.load(SECRET_A, channel, &[9]).await.expect("readable");
    assert_eq!(foreign.len(), 1, "the share is filed under the partition");
    assert_eq!(
        (foreign[0].subshares, foreign[0].threshold),
        (None, None),
        "a share stored without a count reads back without one, never 0"
    );
    assert_eq!(
        foreign[0].secret_id, SECRET_B,
        "a share's own secret_id must round-trip, not be replaced by the \
         partition it was filed under"
    );

    assert_eq!(
        store.latest_version(SECRET_B).await.expect("readable"),
        None,
        "shares must be partitioned by secret_id"
    );

    remove_versions_conforms(store, channel).await;

    store
        .remove_channel(SECRET_A, channel)
        .await
        .expect("remove_channel");
    assert!(
        store
            .load_all(SECRET_A, &[channel])
            .await
            .expect("readable")
            .is_empty(),
        "removing the channel removes its shares"
    );

    // SDK 1.0 batch calls, on channels of their own.
    let (left, right) = (ChannelId(HIGH_ID - 10), ChannelId(42));
    let share = |version: u32| Share {
        secret_id: SECRET_A,
        version,
        bytes: vec![version as u8],
        subshares: None,
        threshold: None,
    };
    store
        .save_many(
            SECRET_A,
            vec![(left, share(1)), (left, share(2)), (right, share(2))],
        )
        .await
        .expect("save_many");
    let mut both = store
        .load_many(SECRET_A, &[left, right], &[2])
        .await
        .expect("readable");
    both.sort_by_key(|(channel, _)| channel.0);
    assert_eq!(
        both.iter()
            .map(|(channel, share)| (channel.0, share.version))
            .collect::<Vec<_>>(),
        vec![(42, 2), (HIGH_ID - 10, 2)],
        "load_many must name the channel each share is stored under"
    );
    store
        .remove_versions_many(SECRET_A, &[(left, vec![1, 2]), (right, Vec::new())])
        .await
        .expect("remove_versions_many");
    assert!(
        store
            .load(SECRET_A, left, &[])
            .await
            .expect("readable")
            .is_empty(),
        "remove_versions_many must drop every listed version"
    );
    assert_eq!(
        store
            .load(SECRET_A, right, &[])
            .await
            .expect("readable")
            .len(),
        1,
        "an empty version list removes nothing"
    );
}

/// `remove_versions` drops exactly the named versions of one channel, and is
/// idempotent.
///
/// A helper applies an owner's `keepVersion` through this, deleting every
/// version it leaves out — so removing too much here loses shares the owner still
/// counts on, on other channels or other secrets above all.
///
/// Expects `channel` under `SECRET_A` to hold versions 1, 2, 3 and 9, as
/// [`share_store_conforms`] leaves it.
async fn remove_versions_conforms<S: DeRecShareStore>(store: &mut S, channel: ChannelId) {
    let other_channel = ChannelId(HIGH_ID - 1);
    for (partition, channel_id) in [(SECRET_A, other_channel), (SECRET_B, channel)] {
        store
            .save(
                partition,
                channel_id,
                Share {
                    secret_id: partition,
                    version: 1,
                    bytes: vec![1],
                    subshares: None,
                    threshold: None,
                },
            )
            .await
            .expect("save");
    }

    let versions_of = |shares: Vec<Share>| {
        let mut versions: Vec<u32> = shares.iter().map(|s| s.version).collect();
        versions.sort_unstable();
        versions
    };

    store
        .remove_versions(SECRET_A, channel, &[])
        .await
        .expect("an empty slice is a no-op");
    assert_eq!(
        versions_of(store.load(SECRET_A, channel, &[]).await.expect("readable")),
        vec![1, 2, 3, 9],
        "an empty slice must remove nothing"
    );

    // Version 4 was never stored: skipped, not an error.
    store
        .remove_versions(SECRET_A, channel, &[1, 3, 4])
        .await
        .expect("remove_versions");
    assert_eq!(
        versions_of(store.load(SECRET_A, channel, &[]).await.expect("readable")),
        vec![2, 9],
        "only the named versions are removed"
    );

    store
        .remove_versions(SECRET_A, channel, &[1, 3, 4])
        .await
        .expect("removing the same versions again is not an error");
    assert_eq!(
        versions_of(store.load(SECRET_A, channel, &[]).await.expect("readable")),
        vec![2, 9],
        "a repeated removal changes nothing"
    );

    assert_eq!(
        versions_of(
            store
                .load(SECRET_A, other_channel, &[])
                .await
                .expect("readable")
        ),
        vec![1],
        "another channel's copy of a removed version must survive"
    );
    assert_eq!(
        versions_of(store.load(SECRET_B, channel, &[]).await.expect("readable")),
        vec![1],
        "another partition's copy of a removed version must survive"
    );

    store
        .remove_channel(SECRET_A, other_channel)
        .await
        .expect("remove_channel");
    store
        .remove_channel(SECRET_B, channel)
        .await
        .expect("remove_channel");
}

/// Every `DeRecUserSecretStore` behaviour the protocol relies on.
pub async fn user_secret_store_conforms<S: DeRecUserSecretStore>(store: &mut S) {
    assert!(
        store
            .load_latest(SECRET_A)
            .await
            .expect("readable")
            .is_none(),
        "nothing saved means nothing loads"
    );

    store
        .save_latest(
            SECRET_A,
            UserSecrets {
                version: 4,
                secrets: Vec::new(),
                description: Some("first".to_owned()),
                author_replica_id: None,
                threshold: Some(3),
            },
        )
        .await
        .expect("save_latest");

    let loaded = store
        .load_latest(SECRET_A)
        .await
        .expect("readable")
        .expect("saved snapshot");
    assert_eq!(loaded.version, 4);
    assert_eq!(loaded.description.as_deref(), Some("first"));
    assert_eq!(
        loaded.threshold,
        Some(3),
        "the snapshot's threshold must round-trip"
    );

    // save_latest replaces rather than accumulating.
    store
        .save_latest(
            SECRET_A,
            UserSecrets {
                version: 5,
                secrets: Vec::new(),
                description: Some("second".to_owned()),
                author_replica_id: None,
                threshold: None,
            },
        )
        .await
        .expect("save_latest");
    assert_eq!(
        store
            .load_latest(SECRET_A)
            .await
            .expect("readable")
            .expect("snapshot")
            .version,
        5,
        "save_latest must replace the previous snapshot"
    );

    assert!(
        store
            .load_latest(SECRET_B)
            .await
            .expect("readable")
            .is_none(),
        "user secrets must be partitioned by secret_id"
    );

    store.remove(SECRET_A).await.expect("remove");
    assert!(
        store
            .load_latest(SECRET_A)
            .await
            .expect("readable")
            .is_none(),
        "remove must clear the snapshot"
    );
}

/// Every `DeRecSecretStore` behaviour the protocol relies on.
///
/// Keyed by `(secret_id, channel_id, kind)`. `save` takes no `kind` — it is
/// derived from the `SecretValue` variant, so a store that keys on anything
/// else will overwrite one kind with another.
pub async fn secret_store_conforms<S: DeRecSecretStore>(store: &mut S) {
    let channel = ChannelId(HIGH_ID);

    assert!(
        store
            .load(SECRET_A, channel, SecretKind::SharedKey)
            .await
            .expect("readable")
            .is_none(),
        "an unsaved secret must not load"
    );

    store
        .save(SECRET_A, channel, SecretValue::SharedKey([7u8; 32].into()))
        .await
        .expect("save");

    match store
        .load(SECRET_A, channel, SecretKind::SharedKey)
        .await
        .expect("readable")
        .expect("a saved secret loads")
    {
        SecretValue::SharedKey(key) => {
            assert_eq!(key, [7u8; 32].into(), "key must round-trip exactly")
        }
        _ => panic!("expected a shared key, got another secret kind"),
    }

    // A different kind on the same channel is a different row, not an
    // overwrite. This is what keying on the value's own variant buys.
    assert!(
        store
            .load(SECRET_A, channel, SecretKind::PairingSecret)
            .await
            .expect("readable")
            .is_none(),
        "kinds must not collide on one channel"
    );

    assert!(
        store
            .load(SECRET_B, channel, SecretKind::SharedKey)
            .await
            .expect("readable")
            .is_none(),
        "secrets must be partitioned by secret_id"
    );

    // Save is upsert.
    store
        .save(SECRET_A, channel, SecretValue::SharedKey([9u8; 32].into()))
        .await
        .expect("save");
    match store
        .load(SECRET_A, channel, SecretKind::SharedKey)
        .await
        .expect("readable")
        .expect("still present")
    {
        SecretValue::SharedKey(key) => {
            assert_eq!(key, [9u8; 32].into(), "save must replace in place")
        }
        _ => panic!("expected a shared key, got another secret kind"),
    }

    store
        .remove(SECRET_A, channel, SecretKind::SharedKey)
        .await
        .expect("remove");
    assert!(
        store
            .load(SECRET_A, channel, SecretKind::SharedKey)
            .await
            .expect("readable")
            .is_none(),
        "remove must clear the row"
    );

    // SDK 1.0: a key ring is a fourth kind, beside the shared key it mirrors,
    // and the batch calls are `save` and `remove` per entry.
    let ring_channel = ChannelId(HIGH_ID - 3);
    let ring = KeyRing::from_parts(
        1,
        [5u8; 32].into(),
        vec![(3, 0)],
        vec![(0, [4u8; 32].into())],
    )
    .expect("a valid key ring");
    store
        .save_many(
            SECRET_A,
            vec![
                (ring_channel, SecretValue::SharedKey([5u8; 32].into())),
                (ring_channel, SecretValue::KeyRing(ring)),
            ],
        )
        .await
        .expect("save_many");
    for kind in [SecretKind::SharedKey, SecretKind::KeyRing] {
        assert!(
            store
                .load(SECRET_A, ring_channel, kind)
                .await
                .expect("readable")
                .is_some(),
            "save_many must store every entry, the key ring as its own kind"
        );
    }
    store
        .remove_many(
            SECRET_A,
            &[
                (ring_channel, SecretKind::KeyRing),
                (ring_channel, SecretKind::PairingContact),
            ],
        )
        .await
        .expect("remove_many skips what is not stored");
    assert!(
        store
            .load(SECRET_A, ring_channel, SecretKind::KeyRing)
            .await
            .expect("readable")
            .is_none(),
        "remove_many must clear the rows it names"
    );
    assert!(
        store
            .load(SECRET_A, ring_channel, SecretKind::SharedKey)
            .await
            .expect("readable")
            .is_some(),
        "remove_many must leave other kinds alone"
    );
}

/// Every `DeRecStateStore` behaviour the protocol relies on.
///
/// `save` takes only `(secret_id, item)` — the key comes from `item.key()`,
/// so a store must derive it rather than expect one to be passed.
///
/// `state_item` is supplied by the caller because `StateItem`'s variants are
/// protocol internals rather than part of the store contract. `n` must vary
/// the key, so `state_item(1)` and `state_item(2)` are two distinct rows of
/// the same kind.
pub async fn state_store_conforms<S: DeRecStateStore>(
    store: &mut S,
    state_item: impl Fn(u64) -> StateItem,
) {
    let first = state_item(1);
    // `StateKey` is not `Copy`, so each call takes its own clone.
    let key = first.key();
    let kind = key.kind();

    assert!(
        store
            .load(SECRET_A, key.clone())
            .await
            .expect("readable")
            .is_none(),
        "an unsaved item must not load"
    );

    store.save(SECRET_A, first).await.expect("save");

    assert!(
        store
            .load(SECRET_A, key.clone())
            .await
            .expect("readable")
            .is_some(),
        "a saved item loads"
    );

    assert!(
        store
            .load(SECRET_B, key.clone())
            .await
            .expect("readable")
            .is_none(),
        "state must be partitioned by secret_id"
    );

    // Save is upsert on the item's own key.
    store.save(SECRET_A, state_item(1)).await.expect("save");
    assert_eq!(
        store
            .load_all(SECRET_A, kind)
            .await
            .expect("readable")
            .len(),
        1,
        "saving the same key twice must not duplicate it"
    );

    // A second, distinct key is a second row under the same kind.
    store.save(SECRET_A, state_item(2)).await.expect("save");
    assert_eq!(
        store
            .load_all(SECRET_A, kind)
            .await
            .expect("readable")
            .len(),
        2,
        "load_all must return every item of the kind"
    );

    assert!(
        store.remove(SECRET_A, key.clone()).await.expect("remove"),
        "removing a present item reports true"
    );
    assert!(
        !store.remove(SECRET_A, key).await.expect("remove"),
        "removing an absent item reports false"
    );

    // SDK 1.0 batch calls: `save` and `remove` per entry, in one call.
    let (third, fourth) = (state_item(3), state_item(4));
    let keys = [third.key(), fourth.key()];
    store
        .save_many(SECRET_A, vec![third, fourth])
        .await
        .expect("save_many");
    for key in &keys {
        assert!(
            store
                .load(SECRET_A, key.clone())
                .await
                .expect("readable")
                .is_some(),
            "save_many must store every item"
        );
    }
    store
        .remove_many(SECRET_A, &keys)
        .await
        .expect("remove_many");
    for key in &keys {
        assert!(
            store
                .load(SECRET_A, key.clone())
                .await
                .expect("readable")
                .is_none(),
            "remove_many must remove every item it names"
        );
    }

    // A closed sharing round keeps its outcome: the library chooses later
    // rounds' `keepVersion` from it (SDK 1.0.0-alpha.5).
    let closed = StateItem::SharingRound(Box::new(SharingRoundState {
        version: 4,
        pending: Default::default(),
        confirmed: Default::default(),
        failed: Default::default(),
        pending_replicas: Default::default(),
        synced_replicas: Default::default(),
        behind_replicas: Default::default(),
        started_at: 1_700_000_000,
        keep_version: Some(3),
        threshold: Some(2),
        threshold_met: Some(false),
    }));
    let key = closed.key();
    store.save(SECRET_A, closed).await.expect("save");
    match store.load(SECRET_A, key).await.expect("readable") {
        Some(StateItem::SharingRound(round)) => assert_eq!(
            round.threshold_met,
            Some(false),
            "a closed round's outcome must round-trip"
        ),
        other => panic!("expected a sharing round, got {other:?}"),
    }
}
