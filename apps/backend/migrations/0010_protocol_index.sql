-- What the app needs to know about the protocol instances it runs, recorded
-- when it learns each fact. Same portability rules as 0001: plain types,
-- nothing engine specific.
--
-- The SDK stores answer questions about one instance whose `secret_id` the
-- caller already knows; none of them lists what it holds, and their tables are
-- private to them (on a Postgres node, to `derec-postgres-sqlx`). So the app
-- keeps its own index instead of reading store tables.
--
-- Not backfilled. One portable migration cannot tell a SQLite node from a
-- Postgres one, and on Postgres the app's old store tables are left over from
-- before `derec-postgres-sqlx` and no longer describe what runs. A node
-- upgraded with replica instances or unpaired contacts loses those across this
-- restart: its own instances are recorded again as each helper starts.

-- Every protocol instance an actor runs: its own, recorded when the actor
-- starts, and each replica instance, recorded when it is created. Rows go with
-- the actor when the participant is erased.
CREATE TABLE protocol_instances (
    actor_id  TEXT NOT NULL,
    secret_id TEXT NOT NULL,
    PRIMARY KEY (actor_id, secret_id)
);

-- Every contact an actor minted that no peer has paired against yet: the
-- instance that minted it, the channel its peer's first message arrives on,
-- and when (Unix seconds), so a restart restores its route for what is left
-- of its lifetime. Removed when the pairing completes or the lifetime ends.
CREATE TABLE minted_contacts (
    actor_id   TEXT NOT NULL,
    secret_id  TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (actor_id, secret_id, channel_id)
);
