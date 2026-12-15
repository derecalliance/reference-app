-- SDK 1.0 adds a fourth SecretKind, KeyRing: the channel's key chain once key
-- rotation is on, stored beside the SharedKey it mirrors. 0001 limited `kind`
-- to the three earlier kinds with a CHECK, which neither engine can alter in
-- place in one portable spelling, so the table is rebuilt with the widened
-- constraint and every row copied across unchanged.
CREATE TABLE secrets_v2 (
    actor_id   TEXT NOT NULL,
    secret_id  TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('shared_key', 'pairing_secret', 'pairing_contact', 'key_ring')),
    value      TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (actor_id, secret_id, channel_id, kind)
);

INSERT INTO secrets_v2 (actor_id, secret_id, channel_id, kind, value, created_at)
SELECT actor_id, secret_id, channel_id, kind, value, created_at FROM secrets;

DROP TABLE secrets;

ALTER TABLE secrets_v2 RENAME TO secrets;
