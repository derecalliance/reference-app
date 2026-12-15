// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

//! The app's own index of what each provisioned actor runs: its protocol
//! instances and the contacts it minted that nobody has paired against yet.
//!
//! The SDK stores cannot answer either question — none of them lists what it
//! holds, and their tables are theirs alone — so the app records each fact
//! when it learns it (`migrations/0010_protocol_index.sql`). The same tables
//! serve SQLite and Postgres nodes.

use async_trait::async_trait;
use uuid::Uuid;

use super::sdk::{id_to_text, text_to_id};
use super::{begin_write, RepositoryError};
use crate::models::UnpairedContact;

type Result<T> = std::result::Result<T, RepositoryError>;

#[async_trait]
pub trait ProtocolIndexRepository: Send + Sync {
    /// Record that `actor_id` runs an instance bound to `secret_id`.
    /// Idempotent.
    async fn record_instance(&self, actor_id: &Uuid, secret_id: u64) -> Result<()>;

    /// The `secret_id` of every instance `actor_id` runs, ascending.
    async fn instances(&self, actor_id: &Uuid) -> Result<Vec<u64>>;

    /// Record a contact `actor_id` minted. Idempotent: a second call for the
    /// same contact keeps the later `minted_at`.
    async fn record_contact(&self, actor_id: &Uuid, contact: UnpairedContact) -> Result<()>;

    /// Forget the contact whose peer's first message arrives on `channel_id`,
    /// once that pairing completed. Nothing to forget is not an error.
    async fn forget_contact(&self, actor_id: &Uuid, channel_id: u64) -> Result<()>;

    /// Forget every contact `actor_id` minted before `minted_before` (Unix
    /// seconds): their lifetime is over.
    async fn forget_contacts_before(&self, actor_id: &Uuid, minted_before: i64) -> Result<()>;

    /// The contacts `actor_id` minted at or after `minted_since` (Unix
    /// seconds) and has not forgotten, ordered by `(secret_id, channel_id)`.
    async fn contacts(&self, actor_id: &Uuid, minted_since: i64) -> Result<Vec<UnpairedContact>>;
}

pub struct SqlProtocolIndexRepository {
    pool: sqlx::AnyPool,
}

impl SqlProtocolIndexRepository {
    pub fn new(pool: sqlx::AnyPool) -> Self {
        Self { pool }
    }
}

#[async_trait]
impl ProtocolIndexRepository for SqlProtocolIndexRepository {
    async fn record_instance(&self, actor_id: &Uuid, secret_id: u64) -> Result<()> {
        let actor = actor_id.to_string();
        let secret = id_to_text(secret_id);
        // Delete-then-insert: the portable upsert this schema uses everywhere.
        let mut tx = begin_write(&self.pool).await?;
        sqlx::query("DELETE FROM protocol_instances WHERE actor_id = $1 AND secret_id = $2")
            .bind(&actor)
            .bind(&secret)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO protocol_instances (actor_id, secret_id) VALUES ($1, $2)")
            .bind(&actor)
            .bind(&secret)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn instances(&self, actor_id: &Uuid) -> Result<Vec<u64>> {
        let rows: Vec<(String,)> =
            sqlx::query_as("SELECT secret_id FROM protocol_instances WHERE actor_id = $1")
                .bind(actor_id.to_string())
                .fetch_all(&self.pool)
                .await?;
        let mut ids = rows
            .iter()
            .map(|(text,)| text_to_id(text).map_err(RepositoryError::corrupt))
            .collect::<Result<Vec<u64>>>()?;
        // Sorted numerically: TEXT order puts "10" before "9".
        ids.sort_unstable();
        Ok(ids)
    }

    async fn record_contact(&self, actor_id: &Uuid, contact: UnpairedContact) -> Result<()> {
        let actor = actor_id.to_string();
        let secret = id_to_text(contact.secret_id);
        let channel = id_to_text(contact.channel_id);
        let mut tx = begin_write(&self.pool).await?;
        sqlx::query(
            "DELETE FROM minted_contacts \
             WHERE actor_id = $1 AND secret_id = $2 AND channel_id = $3",
        )
        .bind(&actor)
        .bind(&secret)
        .bind(&channel)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO minted_contacts (actor_id, secret_id, channel_id, created_at) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(&actor)
        .bind(&secret)
        .bind(&channel)
        .bind(contact.minted_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn forget_contact(&self, actor_id: &Uuid, channel_id: u64) -> Result<()> {
        sqlx::query("DELETE FROM minted_contacts WHERE actor_id = $1 AND channel_id = $2")
            .bind(actor_id.to_string())
            .bind(id_to_text(channel_id))
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn forget_contacts_before(&self, actor_id: &Uuid, minted_before: i64) -> Result<()> {
        sqlx::query("DELETE FROM minted_contacts WHERE actor_id = $1 AND created_at < $2")
            .bind(actor_id.to_string())
            .bind(minted_before)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn contacts(&self, actor_id: &Uuid, minted_since: i64) -> Result<Vec<UnpairedContact>> {
        let rows: Vec<(String, String, i64)> = sqlx::query_as(
            "SELECT secret_id, channel_id, created_at FROM minted_contacts \
             WHERE actor_id = $1 AND created_at >= $2",
        )
        .bind(actor_id.to_string())
        .bind(minted_since)
        .fetch_all(&self.pool)
        .await?;

        let mut contacts = rows
            .into_iter()
            .map(|(secret_id, channel_id, created_at)| {
                Ok(UnpairedContact {
                    secret_id: text_to_id(&secret_id).map_err(RepositoryError::corrupt)?,
                    channel_id: text_to_id(&channel_id).map_err(RepositoryError::corrupt)?,
                    minted_at: created_at,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        contacts.sort_by_key(|c| (c.secret_id, c.channel_id));
        Ok(contacts)
    }
}
