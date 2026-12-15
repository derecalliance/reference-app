// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

//! The app's own questions about what the protocol stores hold.
//!
//! The protocol instances read and write their stores one instance at a time.
//! The roster, the fingerprint and linking routes, and boot recovery want
//! answers *per actor* — across every instance it runs — without borrowing,
//! or even knowing, those instances. The rows are the instances' own, so these
//! are the answers each instance would give, read through the same SDK store
//! traits without contending with in-flight protocol calls.
//!
//! Which instances an actor runs is the app's own record
//! ([`super::protocol_index`]): the stores answer only for a `secret_id` the
//! caller already knows, and their tables are never read directly.

use std::sync::Arc;

use async_trait::async_trait;
use derec_library::protocol::types::{HelperFilter, ReplicaFilter};
use derec_library::protocol::{
    ChannelRecord, ChannelStatus, DeRecChannelStore, DeRecSecretStore, HelperChannel, SecretKind,
    SecretValue,
};
use derec_library::types::ChannelId;
use derec_postgres_sqlx::{PgChannelStore, PgSecretStore};
use uuid::Uuid;

use super::protocol_index::ProtocolIndexRepository;
use super::sdk::channel::SqlChannelStore;
use super::sdk::postgres::PostgresProtocolStores;
use super::sdk::secret::SqlSecretStore;
use super::RepositoryError;

type Result<T> = std::result::Result<T, RepositoryError>;

#[async_trait]
pub trait ProtocolRecordRepository: Send + Sync {
    /// Whether `actor_id` holds `channel_id` on any instance, as a helper
    /// channel or as a replica-group member — narrowed to one instance when
    /// `secret_id` is given.
    async fn holds_channel(
        &self,
        actor_id: &Uuid,
        channel_id: u64,
        secret_id: Option<u64>,
    ) -> Result<bool>;

    /// Every helper-channel record `actor_id` holds, across all its instances,
    /// with the `secret_id` of the instance holding each. Ordered by
    /// `(created_at, channel_id)`, oldest first, so every caller sees the same
    /// sequence before and after a restart.
    async fn helper_channels(&self, actor_id: &Uuid) -> Result<Vec<(u64, HelperChannel)>>;

    /// Every channel `actor_id` is still paired over — `Paired`, or
    /// `Unpairing` while an unpair awaits its answer — across all its
    /// instances, helper channels and replica groups alike. Ascending, without
    /// duplicates (every member row of a group names the one shared channel).
    ///
    /// A pairing that never completed (`Pending`) is not counted: it holds no
    /// share and expires on its own.
    async fn paired_channel_ids(&self, actor_id: &Uuid) -> Result<Vec<u64>>;

    /// The raw shared key for a channel under `secret_id`, if present.
    async fn shared_key(
        &self,
        actor_id: &Uuid,
        secret_id: u64,
        channel_id: u64,
    ) -> Result<Option<[u8; 32]>>;
}

type ChannelStore = Box<dyn DeRecChannelStore + Send + Sync>;
type SecretStore = Box<dyn DeRecSecretStore + Send + Sync>;

/// Where each actor's protocol stores are, for reading them outside its
/// instances.
#[derive(Clone)]
pub enum ActorStoreAccess {
    /// The app's own stores over the node's pool: a SQLite node.
    Sql(sqlx::AnyPool),
    /// `derec-postgres-sqlx`, one schema per actor: a Postgres node.
    Postgres(Arc<PostgresProtocolStores>),
}

impl ActorStoreAccess {
    /// `actor_id`'s channel and secret stores, or `None` on a Postgres node
    /// where it has no schema. Never creates one.
    async fn stores_of(&self, actor_id: &Uuid) -> Result<Option<(ChannelStore, SecretStore)>> {
        match self {
            Self::Sql(pool) => {
                let actor = actor_id.to_string();
                Ok(Some((
                    Box::new(SqlChannelStore::new(pool.clone(), &actor)),
                    Box::new(SqlSecretStore::new(pool.clone(), &actor)),
                )))
            }
            Self::Postgres(stores) => Ok(stores
                .existing(actor_id)
                .await
                .map_err(|e| RepositoryError::store(&e))?
                .map(|stores| -> (ChannelStore, SecretStore) {
                    (
                        Box::new(PgChannelStore::new(stores.clone())),
                        Box::new(PgSecretStore::new(stores)),
                    )
                })),
        }
    }
}

/// [`ProtocolRecordRepository`] over the SDK store traits, for either engine.
pub struct StoreProtocolRecordRepository {
    index: Arc<dyn ProtocolIndexRepository>,
    stores: ActorStoreAccess,
}

impl StoreProtocolRecordRepository {
    pub fn new(index: Arc<dyn ProtocolIndexRepository>, stores: ActorStoreAccess) -> Self {
        Self { index, stores }
    }

    /// Every channel record in every instance of `actor_id`, with the
    /// `secret_id` of the instance holding it.
    async fn records(&self, actor_id: &Uuid) -> Result<Vec<(u64, ChannelRecord)>> {
        let instances = self.index.instances(actor_id).await?;
        if instances.is_empty() {
            return Ok(Vec::new());
        }
        let Some((channels, _)) = self.stores.stores_of(actor_id).await? else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for secret_id in instances {
            for helper in channels
                .helpers(secret_id, HelperFilter::default())
                .await
                .map_err(|e| RepositoryError::store(&e))?
            {
                out.push((secret_id, ChannelRecord::Helper(helper)));
            }
            for member in channels
                .replicas(secret_id, ReplicaFilter::default())
                .await
                .map_err(|e| RepositoryError::store(&e))?
            {
                out.push((secret_id, ChannelRecord::Replica(member)));
            }
        }
        Ok(out)
    }
}

#[async_trait]
impl ProtocolRecordRepository for StoreProtocolRecordRepository {
    async fn holds_channel(
        &self,
        actor_id: &Uuid,
        channel_id: u64,
        secret_id: Option<u64>,
    ) -> Result<bool> {
        Ok(self
            .records(actor_id)
            .await?
            .iter()
            .any(|(secret, record)| {
                record.channel_id().0 == channel_id && secret_id.is_none_or(|s| s == *secret)
            }))
    }

    async fn helper_channels(&self, actor_id: &Uuid) -> Result<Vec<(u64, HelperChannel)>> {
        let mut out: Vec<(u64, HelperChannel)> = self
            .records(actor_id)
            .await?
            .into_iter()
            .filter_map(|(secret_id, record)| match record {
                ChannelRecord::Helper(h) => Some((secret_id, h)),
                ChannelRecord::Replica(_) => None,
            })
            .collect();
        out.sort_by_key(|(_, h)| (h.created_at, h.channel_id.0));
        Ok(out)
    }

    async fn paired_channel_ids(&self, actor_id: &Uuid) -> Result<Vec<u64>> {
        let mut ids: Vec<u64> = self
            .records(actor_id)
            .await?
            .iter()
            .filter(|(_, record)| {
                matches!(
                    record.status(),
                    ChannelStatus::Paired | ChannelStatus::Unpairing
                )
            })
            .map(|(_, record)| record.channel_id().0)
            .collect();
        ids.sort_unstable();
        ids.dedup();
        Ok(ids)
    }

    async fn shared_key(
        &self,
        actor_id: &Uuid,
        secret_id: u64,
        channel_id: u64,
    ) -> Result<Option<[u8; 32]>> {
        let Some((_, secrets)) = self.stores.stores_of(actor_id).await? else {
            return Ok(None);
        };
        let value = secrets
            .load(secret_id, ChannelId(channel_id), SecretKind::SharedKey)
            .await
            .map_err(|e| RepositoryError::store(&e))?;
        // The kind was asked for, so another variant means a row written
        // wrong, and `None` is the honest answer: there is no shared key here.
        match value {
            Some(SecretValue::SharedKey(key)) => Ok(Some(*key.as_bytes())),
            _ => Ok(None),
        }
    }
}
