// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

//! The protocol stores of a node whose database is Postgres:
//! [`derec_postgres_sqlx`], one schema per actor.
//!
//! # Why one schema per actor
//!
//! The plugin keys every row by `secret_id` and nothing else. That is enough
//! for one device, and not for this node: an actor runs one *replica*
//! instance per owner it mirrors, bound to the mirrored owner's `secret_id`,
//! so two helpers mirroring one owner hold instances with an identical
//! `secret_id` (`migrations/0001_initial.sql` has the full argument, and the
//! app's own stores add an `actor_id` column for it). In one shared schema
//! those instances would read and overwrite each other's channels, shares and
//! state.
//!
//! The plugin's isolation unit is the schema, so each actor gets its own,
//! `derec_<actor id without hyphens>`, over the one pool
//! [`PostgresStores::connect`] opened at boot. The schema is created and
//! migrated the first time the actor's stores are needed, and every later
//! request reuses that value.

use dashmap::DashMap;
use derec_postgres_sqlx::{PostgresStores, PostgresStoresError};
use uuid::Uuid;

/// The plugin stores of every actor on a Postgres node.
pub struct PostgresProtocolStores {
    /// Opened once at boot. Its pool is the one every actor's stores use; its
    /// own schema (`derec`) holds nothing, since every instance lives in its
    /// actor's schema.
    base: PostgresStores,
    /// The stores of each actor already prepared, so a schema is migrated
    /// once per process rather than once per instance.
    actors: DashMap<Uuid, PostgresStores>,
}

impl PostgresProtocolStores {
    /// Open the pool every actor's stores share.
    pub async fn connect(database_url: &str) -> Result<Self, PostgresStoresError> {
        Ok(Self {
            base: PostgresStores::connect(database_url).await?,
            actors: DashMap::new(),
        })
    }

    /// The schema `actor_id`'s protocol state lives in.
    ///
    /// 38 characters of lowercase hex and underscores: within the plugin's
    /// `[a-z_][a-z0-9_]{0,62}` rule for every possible id.
    pub fn schema_of(actor_id: &Uuid) -> String {
        format!("derec_{}", actor_id.simple())
    }

    /// `actor_id`'s stores, creating and migrating its schema if this process
    /// has not yet.
    ///
    /// `run_migrations` is safe to repeat and to race, so two requests
    /// preparing the same actor at once both succeed and agree.
    pub async fn prepare(&self, actor_id: &Uuid) -> Result<PostgresStores, PostgresStoresError> {
        if let Some(stores) = self.actors.get(actor_id) {
            return Ok(stores.clone());
        }
        let stores = PostgresStores::builder()
            .pool(self.base.pool().clone())
            .schema(Self::schema_of(actor_id))
            .connect()
            .await?;
        stores.run_migrations().await?;
        self.actors.insert(*actor_id, stores.clone());
        Ok(stores)
    }

    /// `actor_id`'s stores if its schema exists, without creating one.
    ///
    /// For the read paths: a browser-run owner keeps its protocol state in
    /// its tab, so asking about it must not leave an empty schema behind.
    pub async fn existing(
        &self,
        actor_id: &Uuid,
    ) -> Result<Option<PostgresStores>, PostgresStoresError> {
        if let Some(stores) = self.actors.get(actor_id) {
            return Ok(Some(stores.clone()));
        }
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1)")
                .bind(Self::schema_of(actor_id))
                .fetch_one(self.base.pool())
                .await
                .map_err(PostgresStoresError::Query)?;
        if !exists {
            return Ok(None);
        }
        self.prepare(actor_id).await.map(Some)
    }

    /// Drop `actor_id`'s schema and everything in it.
    ///
    /// The plugin has no call for erasing a tenant, so this is the one piece
    /// of DDL the app runs against plugin-managed objects. The name comes from
    /// [`Self::schema_of`], never from a caller.
    pub async fn erase(&self, actor_id: &Uuid) -> Result<(), sqlx::Error> {
        self.actors.remove(actor_id);
        sqlx::query(&format!(
            "DROP SCHEMA IF EXISTS \"{}\" CASCADE",
            Self::schema_of(actor_id)
        ))
        .execute(self.base.pool())
        .await?;
        Ok(())
    }

    /// The pool every actor's stores share.
    pub fn pool(&self) -> &sqlx::PgPool {
        self.base.pool()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_actor_schema_is_a_valid_plugin_schema_name() {
        let name = PostgresProtocolStores::schema_of(&Uuid::new_v4());

        assert!(name.len() <= 63, "{name} is too long");
        assert!(name.starts_with("derec_"));
        assert!(name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'));
    }
}
