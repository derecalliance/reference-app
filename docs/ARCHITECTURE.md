# Architecture

The DeRec reference app is a minimal, working implementation of both sides of
the [DeRec protocol](https://github.com/derecalliance/protocol/blob/main/protocol.md)
— an **Owner** and a **Helper** — built so developers integrating DeRec have
something real to test against and something transparent to read.

This document describes how it is put together and the principles that keep it
that way. For running and configuring it, see the [README](../README.md).

## Goals

- A working reference for developers integrating DeRec.
- A real Owner or Helper to test an implementation against.
- Minimal, low-cost infrastructure: one process, one container.
- Protocol logic that is **client/SDK-driven**, never backend-driven.

## Shape

```
apps/web       React + Vite static front end — UI and protocol execution
apps/backend   Rust + Axum thin backend — transport, registry, hosted helpers
```

Both halves embed the same DeRec SDK: `@derec-alliance/web` (WASM) in the
browser, `derec-library` in the backend. Both are pinned to the same SDK
release, and the app's own version is that release's number.

The primary distribution is a **single Docker image** in which the backend also
serves the built front end, so UI and API share one origin. The front end can
still be run on its own under the Vite dev server (and is built for GitHub
Pages under `/reference-app/`), pointing at any reachable backend.

## Design principles

- **The backend holds no protocol logic.** Pairing, sharing, verification and
  recovery are executed by the SDK — in the page for browser owners, inside a
  provisioned actor for hosted helpers. When a protocol decision looks wrong,
  the answer is in the library, not here.
- **Thin backend.** Transport, an actor registry, store-and-forward mailboxes,
  hosted helpers and the debug surface. Handlers stay thin; the rules live in
  services (see [Backend layering](#backend-layering)).
- **Polling, not push.** Browsers poll their mailbox. There are no websockets.
- **Idempotent message handling.** A message may be delivered more than once;
  provisioning requests state targets rather than quantities.
- **Built to be inspected.** There is no authentication. Exposing internals is
  the point — which is also why it must only run on a trusted machine or LAN
  (see the README's security note).

## Backend layering

`apps/backend/src` is layered, and dependencies point one way — inward:

```
handlers/        HTTP interface: one file per endpoint (handlers/<entity>/<verb>.rs)
  ↓              parses input, calls exactly one service, maps to a DTO
middlewares/     around every handler: the request id
services/        the rules: one trait + `…Impl` per entity (Owner, Actor, Helper,
  ↓              Delivery, Diagnostics, Configuration); typed `ServiceError`
repositories/    storage only: one trait + `Sql…` implementation per store
models/          the business models every layer shares, configuration included
utils/           pure helpers with no business meaning: clock, timestamps, serde
infrastructure/  the adapters and the process: config loading, the database,
                 the actix actor runtime, transports, gRPC, boot (`Node::new`
                 wires each service as `Arc<dyn …>`), the router and server
```

- **Handlers** take one service from the state (`State<Arc<dyn OwnerService>>`),
  never the whole state, and translate with `From`/`Into` between their DTOs
  (`handlers/<entity>/dtos.rs`) and the service's models. `handlers/mod.rs`
  lists every route.
- **Services** depend on repository traits and on the ports in
  `services/ports.rs`, never on `infrastructure`; the actor runtime, the gRPC
  router and the event log reach them through those ports.
- **Models** live in `models/`, one file per business entity or concept —
  `actor.rs` holds `Actor`, `Role`, `ActorSettings`, `ActorListing` and the
  rest of what describes an actor; `config.rs` every configuration type — never
  one file per type or per endpoint. Every type a service takes or returns,
  and every data type a port or repository exchanges with a service, is a
  model. `models/mod.rs` re-exports them all (`crate::models::Actor`). Models
  hold no free helper functions: validation and parsing are behaviour of a
  type, through `From`/`TryFrom` where one fits (`DisplayName`, `DatabaseUrl`,
  `EnvelopeMeta`), and helpers with no business meaning live in `utils/`.
  Layer errors, DTOs, implementations and traits stay in their own layers.
- **Errors** are typed at each layer (`RepositoryError` → `ServiceError` →
  `ApiError`), each conversion a `From` impl, and the HTTP layer alone decides
  statuses and error codes.

### The API's shape

The API lives under `/api/v1`. Every answer there is an envelope —
`{"result", "timestamp", "request_id"}` on success, `{"error": {"code",
"message"}, "timestamp", "request_id"}` on failure — and every response carries
an `x-request-id` header the middleware assigns (or takes from the caller) and
attaches to the request's log lines. Two groups stay at the root because other
software depends on their exact paths and bodies: `GET /health`, the image's
healthcheck, and the DeRec transport under `/derec/*` that other
implementations post to. Their success bodies are unchanged; their errors use
the same envelope. Anything else outside `/api/v1` is the bundled UI.

## The actor registry

The backend keeps one flat, server-wide list of **actors**. There is
deliberately no grouping above it — no tenants, no sessions, no per-owner
namespaces. The app runs as a single local node that developers point browser
tabs at, and every actor anyone creates is visible to everyone.

An actor has a role:

- **Owner** — registered for each secret set up in a browser, through `POST /api/v1/owners`. Its
  protocol instance lives in the page, with keys the server never sees; the
  server only gives it an address and a mailbox.
- **Helper** — provisioned on the server through `POST /api/v1/helpers` or
  `POST /api/v1/helpers/ensure`. The backend runs its protocol instance itself
  (an Actix actor around `derec-library`), answering pairing, share storage,
  verification and recovery requests unattended. Hosted helpers auto-confirm
  their own pairing fingerprint, since they have no operator to read a code
  back to.

Each actor advertises one or more transport endpoints, stamped from the node's
configured `base_url` and public ports.

### Provisioned helpers are a shared pool

Provisioned helpers belong to the **server**, not to the owner that asked for
them; every owner pairs with the same fixtures.

- The helper count in the setup wizard and the Participants section is a
  **target for the pool**, not an order to create. `POST /api/v1/helpers/ensure`
  provisions only the shortfall, per transport mode (`http`, `grpc`, `both`).
- Asking for fewer than exist removes nothing — another owner may be paired
  with one. Removal is explicit (`DELETE /api/v1/helpers/{id}`), and unwinds the
  actor, its rows and its routing handles together.
- The count-and-create runs under a single registry lock, so two tabs setting
  up at the same moment cannot each fill an empty pool.
- A helper can be paired in the ordinary helper role or, via
  `replica_for_owner_secret`, in **replica mode**. Replica is a pairing mode
  any helper can serve, not a distinct kind of actor; a helper mirroring an
  owner runs an extra protocol instance bound to that owner's secret. While a
  member that joined is handed the group over, it keeps taking the pairing
  channel it joined on until the source reaches it on the group channel
  (SDK 0.1.0), so that channel stays routed to it too.
- Every provisioned actor advertises that it **follows key rotation**
  (`KeyRotation::Preferred`, SDK 1.0). A helper never starts a rotation, so
  this only lets an owner that turned rotation on move its channel forward.
- A helper can be toggled offline (`POST /api/v1/helpers/{id}/toggle-status`) to
  simulate an unreachable peer: it discards what it receives rather than
  queueing it.
- A helper can simulate other failures (`PUT /api/v1/helpers/{id}/fault`): lost
  or corrupted shares, or refusing to store or to verify. The share store
  applies them through the SDK's store contract, so the library's own answers
  carry them to the owner.

### Configuration belongs to the front end

Protocol settings (threshold, timeouts, unpair acknowledgement, auto-accept
policies…) travel on each provisioning request. The backend serves
operator-supplied **defaults** from `GET /api/v1/config` — read at boot from built-in
values, an optional TOML file and `DEREC_*` environment variables — and the
front end prefills from them, but the backend holds no protocol policy of its
own. The exceptions are the node's own process settings (`[server]`) and its
transport switches (`grpc_enabled`, `grpc_port`, `grpc_relay_enabled`), which
the backend enforces.

## The browser: secrets

A **secret** is one owner identity: an owner actor on the server plus the keys,
channels, item bag and shares that the page holds for it. The browser app is
multi-secret:

- A browser can hold many secrets, and one tab runs every secret it holds at
  once — a secret that is not on screen keeps polling and answering its
  counterparties.
- **One tab per secret** is enforced with the Web Locks API: an exclusive lock
  per local secret id, released automatically when the tab closes or crashes.
  Two tabs driving one secret would split its mailbox, so a secret held
  elsewhere is shown as "open in another tab" with a Claim action rather than
  started twice.
- Screens are hash routes (`#/`, `#/new`, `#/new/claim`, `#/secret/{id}`), so
  the static build needs no server-side rewrite; older `#/vault/{id}` links
  still open. The URL carries the local secret id (the owner actor's UUID),
  never the protocol `secret_id`.

A secret can also act as a **helper for another secret** — another tab's,
another browser's or another device's — holding shares in the page (the
"local" helper mode, as opposed to the backend-hosted one).

### Browser persistence

The browser persists to **`localStorage`**, not IndexedDB. Each secret's state
and its SDK stores are namespaced under `derec:secret:{localSecretId}:…` (data
written by older builds under `derec:vault:…` is migrated at startup), so
removing one secret erases exactly its keys and "Reset browser data" erases them all.
Protocol instances are rebuilt from those stores on load.

## Transport

### HTTP and polling

Every actor has an HTTP endpoint, `POST /derec/{actor_id}`. A message for a
hosted helper is handed straight to its actor. A message for a browser owner is
held in that owner's **mailbox** — store-and-forward, and durable: undelivered
messages are stored in the database, so they survive a restart and a claim —
until the page drains it with `GET /derec/{actor_id}/mailbox`. A mailbox holds
at most 1000 messages or 16 MiB; past that, delivery is refused and nothing
queued is dropped. Draining is destructive, so the page keeps undelivered
messages until it has processed them.

Outbound, a browser posts protocol messages directly to the peer's advertised
HTTP transport URI.

### gRPC and the relay

The backend also runs a gRPC listener (`grpc_enabled`, `grpc_port`). gRPC has
no path segment to carry an actor id, so an inbound gRPC message is routed by
the cleartext `channel_id` on its envelope through a **channel router** with
two tiers: `bound` (the pairing completed — the steady state) and `pinned` (a
contact was minted and the handshake has not completed). A channel in neither
tier is refused rather than guessed at.

A bound claim also records its **side**: `endpoint` (the actor is one end of
the pairing) or `mirror` (a replica holding a copy of its source's helper
channel after hydrating). Several actors can then claim one channel — the
helper that serves it and every replica that mirrors it — so delivery ranks
bound endpoints above bound mirrors above pins, sets aside claimants that
advertise no gRPC endpoint when the message arrived over gRPC, and still
refuses a genuine tie. `/api/v1/debug/state` shows each route's `tier` and
`side`.

A browser cannot speak gRPC (no HTTP/2 trailer access), so `POST /derec/relay`
asks the backend to dial a gRPC endpoint on a browser owner's behalf
(`grpc_relay_enabled`). Provisioned helpers advertise `http`, `grpc` or `both`,
but every one of them can dial either protocol; what a node *advertises* is not
what it *can dial*.

## Backend persistence

The backend persists the registry, mailboxes and its own bookkeeping to SQL
through one `sqlx` `AnyPool`: SQLite by default (compiled in, no service
needed), Postgres when `database_url` names one. Its migrations are embedded in
the binary and applied at boot.

Where the protocol instances keep their state depends on the engine:

- **SQLite:** the app's own implementations of the SDK's five store traits,
  over the same pool (`repositories/sdk/`), including SDK 1.0's batch calls
  (`save_many`, `remove_many`, `remove_versions_many`), each run in one
  transaction, and its fourth secret kind, the channel `KeyRing` (migration
  `0008`). Every row carries `actor_id` beside `secret_id`.
- **Postgres:** the SDK's `derec-postgres-sqlx` plugin
  (`repositories/sdk/postgres.rs`). The plugin keys rows by `secret_id` alone,
  and two helpers mirroring one owner run instances with the same `secret_id`,
  so each backend-run actor gets its own schema, `derec_<actor id without
  hyphens>`, over one shared pool. A schema is created and migrated (the
  plugin's `run_migrations`) when its actor first starts, and every existing
  helper's schema is migrated at boot before any instance is built; a failure
  stops the boot. Erasing a participant drops its schema. The share store is
  wrapped (`AppRulesShareStore`) so the app's simulated helper faults still
  apply. The app's own store tables stay in the database unused, and state in
  them is not carried over.

Which earlier version helpers keep (`keepVersion`) is the library's choice
from SDK 1.0.0-alpha.5, made from the round outcomes it keeps in the state
store; no store answers it, on the node or in the browser.

The app never reads store tables, its own or the plugin's, to answer its own
questions. `repositories/protocol_index.rs` is the app's record of what each
helper runs, written when the app learns it: every protocol instance (the own
one when the actor starts, a replica instance when it is created) and every
contact it mints, with when, until the contact pairs or its lifetime ends
(`protocol_instances`, `minted_contacts`; the same tables on both engines).
Boot recovery rebuilds replica instances and contact routes from it.
`repositories/protocol_records.rs` answers the per-actor questions (roster
shared keys, held channels) through the SDK store traits, for each instance
the index lists. The index was not backfilled when it was added (migration
`0010`): a node upgraded with replica instances or unpaired contacts does not
restore those at its next restart.

On boot the node **recovers**: every hosted helper becomes a running actor
again, with the identity, `replica_id` and settings it had; every browser
owner gets its mailbox back so traffic that arrives before its tab returns is
buffered rather than dropped. Every actor is first re-advertised at the node's
*current* address, so a node restarted on a new `base_url` or port does not keep
handing out a dead one.

Live runtime handles — actor addresses, mailbox channels, the event log — are
not persisted; they are rebuilt from the rows.

`sqlite::memory:` gives a deliberately scratch node; see the README for its
caveats.

## The Docker image

One image runs the backend and serves the built front end from `/app/static`
on the same origin. Its built-in defaults suit a container: data in
`/var/lib/derec` (a declared volume), a config file read from
`/etc/derec/config.toml` if one is mounted, HTTP on 5000 and gRPC on 50051. It
runs as a non-root user (uid 10001), answers a healthcheck on `/health`, and
drains on `docker stop`. The SDK is compiled in, so the image tag names the SDK
release it was built against.

## Debug surfaces

Three views of the same data:

- **Inspect** (a section of the UI) — actors and their advertised endpoints,
  the channel router's tiers, protocol instances per actor. Live.
- **Console panel** — this page's protocol events and the backend's message
  deliveries, in order, tagged with the transport that actually carried each
  one. Exportable as JSON.
- **HTTP** — `GET /api/v1/debug/state`, `GET /api/v1/debug/events` and `GET /api/v1/debug/config`
  return what those render, plus the resolved configuration and where each
  value came from. The API is described in `apps/backend/openapi.yaml`.

## Non-goals

- Real-time transport (polling only).
- Production-grade authentication or authorization.
- High availability.
- Backend-side protocol logic.

## References

- Protocol: <https://github.com/derecalliance/protocol/blob/main/protocol.md>
- Protobufs: <https://github.com/derecalliance/lib-derec/tree/main/protobufs/protobufs>
- Rust SDK: [`derec-library`](https://crates.io/crates/derec-library)
- Web SDK: [`@derec-alliance/web`](https://www.npmjs.com/package/@derec-alliance/web)
