// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

//! The conformance suite against `derec-postgres-sqlx`, the stores a Postgres
//! node runs.
//!
//! Only when `TEST_DATABASE_URL` names a reachable Postgres database; it
//! prints a skip otherwise, the same bargain `tests/sql_stores.rs` makes.
//!
//! Each case prepares the stores of a fresh actor, which is a fresh schema, so
//! cases need no clearing and no lock between them, and drops it afterwards.

use std::sync::Arc;

use derec_backend::repositories::protocol_index::{
    ProtocolIndexRepository, SqlProtocolIndexRepository,
};
use derec_backend::repositories::protocol_records::{
    ActorStoreAccess, ProtocolRecordRepository, StoreProtocolRecordRepository,
};
use derec_backend::repositories::sdk::conformance;
use derec_backend::repositories::sdk::postgres::PostgresProtocolStores;
use derec_backend::repositories::sdk::share::AppRulesShareStore;
use derec_library::protocol::types::ChannelStatus;
use derec_library::protocol::{
    ChannelRecord, DeRecChannelStore, DeRecSecretStore, DeRecStores, HelperChannel,
    IntoDeRecStores, SecretValue, StateItem,
};
use derec_library::types::ChannelId;
use derec_postgres_sqlx::{
    PgChannelStore, PgSecretStore, PgShareStore, PgStateStore, PgUserSecretStore,
};
use uuid::Uuid;

type PgStores =
    DeRecStores<PgChannelStore, PgShareStore, PgSecretStore, PgUserSecretStore, PgStateStore>;

/// The same factory the other conformance runs use, so every implementation
/// is judged on identical input.
fn state_item(n: u64) -> StateItem {
    StateItem::PendingVerification {
        channel_id: ChannelId(n),
        request: derec_proto::VerifyShareRequestMessage::default(),
    }
}

/// The node-wide stores, or `None` with a skip line when no database is set.
async fn node_stores() -> Option<PostgresProtocolStores> {
    let url = match std::env::var("TEST_DATABASE_URL") {
        Ok(url) if url.starts_with("postgres") => url,
        _ => {
            eprintln!(
                "SKIPPED derec-postgres-sqlx: set TEST_DATABASE_URL to a reachable Postgres \
                 database to run the conformance suite against the plugin."
            );
            return None;
        }
    };
    Some(
        PostgresProtocolStores::connect(&url)
            .await
            .expect("TEST_DATABASE_URL is reachable"),
    )
}

/// Run `body` against the stores of one fresh actor, then drop its schema.
async fn with_fresh_actor<F, Fut>(body: F)
where
    F: FnOnce(PgStores) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let Some(node) = node_stores().await else {
        return;
    };
    let actor = Uuid::new_v4();
    let stores = node.prepare(&actor).await.expect("the schema migrates");
    body(stores.into_stores()).await;
    node.erase(&actor).await.expect("the schema drops");
}

#[tokio::test]
async fn the_plugin_channel_store_conforms() {
    with_fresh_actor(|mut stores| async move {
        conformance::channel_store_conforms(&mut stores.channels).await;
    })
    .await;
}

#[tokio::test]
async fn the_plugin_share_store_conforms() {
    with_fresh_actor(|mut stores| async move {
        conformance::share_store_conforms(&mut stores.shares).await;
    })
    .await;
}

#[tokio::test]
async fn the_plugin_user_secret_store_conforms() {
    with_fresh_actor(|mut stores| async move {
        conformance::user_secret_store_conforms(&mut stores.user_secrets).await;
    })
    .await;
}

#[tokio::test]
async fn the_plugin_secret_store_conforms() {
    with_fresh_actor(|mut stores| async move {
        conformance::secret_store_conforms(&mut stores.secrets).await;
    })
    .await;
}

#[tokio::test]
async fn the_plugin_state_store_conforms() {
    with_fresh_actor(|mut stores| async move {
        conformance::state_store_conforms(&mut stores.state, state_item).await;
    })
    .await;
}

/// Two actors holding instances with one `secret_id` — two helpers mirroring
/// one owner — must not see each other's rows. On the plugin that is what the
/// schema per actor buys.
#[tokio::test]
async fn two_actors_over_one_database_do_not_see_each_other() {
    let Some(node) = node_stores().await else {
        return;
    };
    let (alex, sam) = (Uuid::new_v4(), Uuid::new_v4());
    let mut first = node.prepare(&alex).await.expect("migrates").into_stores();
    let mut second = node.prepare(&sam).await.expect("migrates").into_stores();

    conformance::channel_stores_are_isolated_per_instance(
        &mut first.channels,
        &mut second.channels,
    )
    .await;

    node.erase(&alex).await.expect("drops");
    node.erase(&sam).await.expect("drops");
}

/// A paired helper channel, as a hosted helper's own instance stores it.
fn paired_helper(channel_id: u64) -> HelperChannel {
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

/// The roster's per-actor questions, answered through the plugin's store
/// traits for the instances the app recorded: what `GET /api/v1/actors` reads
/// on a Postgres node.
#[tokio::test]
async fn the_actor_questions_are_answered_from_the_plugin() {
    let Some(node) = node_stores().await else {
        return;
    };
    let node = Arc::new(node);
    let app = derec_backend::infrastructure::db::connect("sqlite::memory:")
        .await
        .expect("an in-memory database always connects");
    let index = Arc::new(SqlProtocolIndexRepository::new(app));
    let records = StoreProtocolRecordRepository::new(
        Arc::clone(&index) as Arc<dyn ProtocolIndexRepository>,
        ActorStoreAccess::Postgres(Arc::clone(&node)),
    );
    let (helper, owner) = (Uuid::new_v4(), Uuid::new_v4());
    const OWN: u64 = u64::MAX - 1;
    const MIRRORED: u64 = 42;
    const UNRECORDED: u64 = 77;
    const CHANNEL: u64 = u64::MAX - 3;
    let key = [9u8; 32];
    for secret_id in [OWN, MIRRORED] {
        index
            .record_instance(&helper, secret_id)
            .await
            .expect("records");
    }

    let mut stores = node.prepare(&helper).await.expect("migrates").into_stores();
    stores
        .channels
        .save(OWN, ChannelRecord::Helper(paired_helper(CHANNEL)))
        .await
        .expect("saves");
    stores
        .secrets
        .save(OWN, ChannelId(CHANNEL), SecretValue::SharedKey(key.into()))
        .await
        .expect("saves");
    stores
        .channels
        .save(MIRRORED, ChannelRecord::Helper(paired_helper(7)))
        .await
        .expect("saves");
    stores
        .channels
        .save(UNRECORDED, ChannelRecord::Helper(paired_helper(5)))
        .await
        .expect("saves");

    assert_eq!(
        records
            .shared_key(&helper, OWN, CHANNEL)
            .await
            .expect("reads"),
        Some(key)
    );
    assert_eq!(
        records.paired_channel_ids(&helper).await.expect("reads"),
        vec![7, CHANNEL],
        "only the instances the app recorded are asked about"
    );
    assert!(records
        .holds_channel(&helper, CHANNEL, Some(OWN))
        .await
        .expect("reads"));
    assert!(!records
        .holds_channel(&helper, CHANNEL, Some(MIRRORED))
        .await
        .expect("reads"));
    assert_eq!(
        records.helper_channels(&helper).await.expect("reads").len(),
        2
    );

    // A browser-run owner has no schema, and asking about it creates none.
    assert!(records
        .paired_channel_ids(&owner)
        .await
        .expect("reads")
        .is_empty());
    assert!(records
        .shared_key(&owner, OWN, CHANNEL)
        .await
        .expect("reads")
        .is_none());
    assert!(node.existing(&owner).await.expect("reads").is_none());

    node.erase(&helper).await.expect("drops");
    assert!(node.existing(&helper).await.expect("reads").is_none());
}

/// The share store a Postgres node actually runs: the plugin's, under the
/// app's simulated helper faults. With no fault set it must conform exactly as
/// the bare store does.
#[tokio::test]
async fn the_plugin_share_store_under_the_app_rules_conforms() {
    let app = derec_backend::infrastructure::db::connect("sqlite::memory:")
        .await
        .expect("an in-memory database always connects");
    with_fresh_actor(|stores| async move {
        let mut shares = AppRulesShareStore::new(stores.shares, app, Uuid::new_v4().to_string());
        conformance::share_store_conforms(&mut shares).await;
    })
    .await;
}
