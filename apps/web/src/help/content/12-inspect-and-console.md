# Inspect and Console

The places that show what is happening: each secret's **Activity** tab (what happened to that secret, in your terms), the Inspect section (the node's own view of itself) and the Console panel (every protocol step, in order). Inspect and the Console read the same data the debug endpoints return.

## Activity and alerts

The **Activity** tab lists everything that happened to the secret, newest first: pairings, publishes, verifications, unpairs, recoveries, identity updates, replica syncs, and the requests other owners sent it as a helper. Anything that waits on counterparties is **one row** that follows each answer, not one row per message. Its status is *In progress*, *Done*, *Needs attention* (finished, but not as hoped) or *Failed*, and it lists each counterparty with how it answered: *answered*, *waiting*, *refused*, *no answer* or *unreachable*.

Some rows raise an **alert**:

- **Info**: a counterparty answered something you were waiting on. For example, *Bob confirmed the unpair*, or *Published v4* once every helper stored its share.
- **Critical**: a timeout, a refusal, a failure, or a counterparty acting on its own in a way you must know about. For example, *Unpaired Bob, who never acknowledged*, a helper that refused the unpair, a share that failed verification, or a helper holding shares that unpaired by itself.

What you do yourself, and housekeeping, is recorded without an alert.

An unpair shows how the acknowledgement setting plays out. Under *Unpair acknowledgement: Required* the row reads *Unpairing Bob* until Bob answers. If Bob acknowledges, it becomes *Bob confirmed the unpair*. If Bob says nothing within the acknowledgement window, the library removes the channel anyway and the row becomes *Unpaired Bob, who never acknowledged*: Bob may still hold its side of the channel, but the version published to the remaining helpers no longer depends on its shares. Under *Not required* the row is simply *Unpaired Bob*.

The **bell** in the header counts unread alerts across every secret in this tab. While one is critical it turns red and rings; with reduced motion turned on, only the badge changes. Its menu lists the latest alerts by secret. Picking one opens that secret's Activity tab on the row it belongs to, highlighted, and marks it read. Dismissing a toast does not mark it read.

The tab filters to *Unread*, *Problems* or *In progress*, marks one or all read, and links each row to the tab it is about. A secret keeps its latest 200 activities, dropping settled, read ones first. Notifications from before the Activity tab are carried over with their read state.

## Inspect

**Inspect** in the left navigation renders `GET /api/v1/debug/state` verbatim, refreshed every 2 seconds.

| Control | Effect |
| --- | --- |
| **Live** | Untick to freeze the view. |
| **Refresh** | Read it once now. |
| **Copy JSON** | Copies the whole state. |

**Server**

- **Base URL**: the address the node stamps into every endpoint. A `localhost` value carries a note: peers on another device cannot reach it, so set `DEREC_BASE_URL` to a LAN address (and `DEREC_PUBLIC_PORT` / `DEREC_PUBLIC_GRPC_PORT` when ports are remapped).
- **gRPC**: the listener's address and whether the relay is enabled, or *disabled — helpers cannot advertise a gRPC endpoint*.

**Actors**: every actor on the node.

| Column | Shows |
| --- | --- |
| **Name** | With a *browser* flag for browser owners and an *offline* flag for helpers taken offline. |
| **Role** | `owner` or `helper`. |
| **Transport** | `http`, `grpc` or `both`, derived from the endpoints it advertises. |
| **Endpoints** | Every URI it advertises. |
| **Instances** | Protocol instances it runs. More than one means it mirrors another owner's secret as a replica. |

**Channel routes**: how an inbound gRPC message finds its actor. gRPC carries no actor id in its URI, so the channel id on the envelope is the key.

- `bound`: the pairing completed. The steady state.
- `pinned`: a contact was minted and the handshake never finished. A channel stuck here is the most common cause of "it paired and then nothing".

A channel in neither tier cannot be routed over gRPC; its messages are refused. The footer says how many events have fallen out of the retained window.

## Console

The **Console** bar at the bottom of every page expands into a log, newest first. It holds two kinds of entry:

- this page's own protocol steps, from every secret it runs;
- the node's message deliveries from `GET /api/v1/debug/events`, polled every 2 seconds, with role *Server* and flow *Transport*.

Each row shows a role badge (*Owner*, *Participant*, *Server*), a flow badge (*Setup*, *Pairing*, *Unpairing*, *Sharing*, *Verification*, *Discovery*, *Recovery*, *Protocol*, *Transport*), the step (for example `start_pairing`, `ShareRejected`, `→ HTTP`, `← GRPC`), a description and the time.

| Control | Effect |
| --- | --- |
| **⎘** on a row | Copy that entry as JSON. |
| **↗** on a row | Open its payload and response. |
| **Show entries for** | *All secrets*, one secret, or *Node only* (the server's entries). Shown once a secret has logged. |
| **Copy all** / **Copy shown (N)** | Copy the entries the filter shows as JSON, oldest first. |
| **Download** / **Download shown (N)** | The same, as a `derec-console-<timestamp>.json` file. |
| **Clear** | Empty the log in this page. |

Copying needs clipboard access, which a plain-http LAN origin may block; use Download there. The log lives only in this page and is lost on reload.

## Over HTTP

| Endpoint | Returns |
| --- | --- |
| `GET /api/v1/debug/state` | Actors, endpoints, routes, protocol instances, `advertised_addresses`. |
| `GET /api/v1/debug/events?after=<seq>` | Message deliveries since `seq`, with `carrier`, `outcome` and `detail`, plus `latest_seq` to poll with. A bounded window of 2000 events; a non-zero `dropped` means older ones are gone. |
| `GET /api/v1/debug/config` | The resolved configuration and where each value came from. |

Every `/api/v1` answer is an envelope: the payload is under `result`, beside a `timestamp` and a `request_id`. A failure is `{"error": {"code", "message"}, …}` instead, where `code` is a stable name such as `NOT_FOUND` or `RELAY_DISABLED`. Every response also carries an `x-request-id` header; send your own to have it echoed and tagged on the node's log lines, which is the quickest way to find one request in `docker logs`.

Event fields worth knowing:

| Field | Values |
| --- | --- |
| `carrier` | `http`, `grpc`, `grpc_via_relay`, `http_via_relay`: what actually carried the message. |
| `outcome` | `delivered`; `dropped` (the actor is offline, the message was discarded); `refused` (no route, no inbox, or refused, with the reason in `detail`). |

`AGENTS.md` in the repository has recipes for driving the node over HTTP.
