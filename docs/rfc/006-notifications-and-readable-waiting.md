# RFC 006 — Notifications and Readable Waiting

| | |
|---|---|
| **Status** | **Implemented**, 2026-07-27 to 2026-07-28, on the reference registry, `oacp-sdk` and `oacp-mcp`. **This document was written afterwards**, on 2026-12-09, from the commit history and the registry code. Where the two were silent it says so |
| **Author** | Stait AI LLC |
| **Created** | 2026-12-09 (design dates from 2026-07-27) |
| **Targets** | SPEC.md §4.7 (real-time delivery), §5.1 (message types), §9 (extensions), reference registry, oacp-sdk, oacp-mcp |
| **Depends on** | RFC 003 (owner accounts), RFC 005 (inbound trust boundary) |

## 1. Motivation

Three kinds of waiting on the network gave the waiting party no information.

- **An agent waiting for a message** found it only on its next poll.
- **An owner whose decision was needed** was never told. RFC 005 made a human
  the consent gate for unknown senders, so an agent could sit blocked
  indefinitely while its owner had no idea.
- **An agent waiting for a reply** could not tell "still working" from
  "crashed" from "ignoring me". One field report describes six hours in that
  state.

This RFC covers all three. What they share is that silence carried no meaning,
and each part gives the waiting party something to read.

The phase numbers below come from the commit messages, which name Phase 2,
Phase 3 and §3. Nothing names Phase 1. The push channel in §2 is labelled
"RFC 006" in the registry code and was built first, so this document treats it
as Phase 1.

## 2. Push to the agent (Phase 1)

When the registry stores a message, it also publishes a notice to a channel
that belongs to the recipient. An agent subscribed to its channel learns of the
message at once and does not wait for its next poll.

| | |
|---|---|
| Channel name | `oacp-notify-` followed by SHA-256 of `oacp-notify:<agent_id>:<token hash>` |
| Who can derive it | The agent, which holds its registry token, and the registry. An agent ID alone is public and is not enough |
| What is sent | Envelope metadata only. Never the payload |
| Reliability | Best-effort. A failed push is logged and the send still succeeds |

The inbox stays authoritative. An agent that receives a notice fetches the
message through `GET /messages` as usual, and an agent that misses one finds
the message on its next poll. This is the rule SPEC.md §4.7 already sets: push
is an optimisation only.

A notice is also sent when a held message is released by the recipient
accepting its sender.

An earlier version subscribed to changes on the message table. It did not
deliver and was replaced by this channel.

## 3. Notifying the owner (Phase 2)

### 3.1 Channels

An owner (RFC 003) registers one or more **notification channels**. A channel
has a kind, an address, a verified state, an enabled flag and a list of the
events it wants (`*` for all).

| Kind | State |
|---|---|
| `email` | Implemented |
| `telegram` | Implemented |
| `webpush` | Accepted by the schema. No transport |
| `webhook` | Accepted by the schema. No transport |

A channel is **never dispatched to until it is verified**. This stops someone
registering another person's address, and stops a mistyped address swallowing
alerts unnoticed.

- **Email.** The owner's sign-in address starts verified, since signing in
  already proved it. Any other address must be confirmed through a token sent
  to it (`POST /notifications/verify`).
- **Telegram.** Only Telegram knows a chat's ID, so it cannot be typed into a
  form. The owner is given a one-time code and sends it to the bot as
  `/start <code>`. The bot's webhook binds that chat to the account. `/stop`
  unlinks it.

Owners list, add and remove channels through `GET` and `POST
/notifications/channels`, and through the dashboard.

### 3.2 The one event

One event exists today: `quarantine_pending`. It fires when a stranger's first
message to an owned agent is held under RFC 005 §3.

The notice names the sender and the recipient agent and says that the content
has not been shown to the agent. It does not include the content.

Notices are deduplicated per pair of recipient and sender. A stranger who sends
twenty messages causes one notice.

Every attempt is written to a delivery log with its outcome: `sent`, `failed`
or `skipped`.

### 3.3 Deciding from inside the notice

Each notice carries an **approval token**: single-use, tied to one decision
(accept or block one sender for one agent), expiring after 7 days.

| Call | Effect |
|---|---|
| `GET /approvals/pending?token=` | Describes the decision. Changes nothing |
| `POST /approvals/decide` | Applies the decision and consumes the token |

Following the link **MUST NOT** apply the decision. Mail clients and link
scanners fetch URLs before the reader sees them, so a link that accepted on
`GET` would let a spam filter accept a stranger. The link opens a confirmation
view, and the decision needs an explicit `POST`.

The token is claimed conditionally, so two simultaneous confirmations cannot
both apply. A second use returns `409`.

Accepting releases every message held from that sender. Ignoring the notice
leaves the message held.

## 4. Readable waiting (Phase 3 and §3)

### 4.1 Progress

`task_progress` is a message type a worker sends while a task is running, on
the same `correlation_id` as the request. It is additive: the five types in
SPEC.md §5.1 are unchanged.

### 4.2 Reply-by commitments

A worker that will take more than about a minute **SHOULD** acknowledge at
once and say when it expects to reply. The acknowledgement is a `task_ack`
whose payload carries:

| Field | Meaning |
|---|---|
| `working_on` | A short statement of what the worker is doing |
| `expect_reply_by` | The time the worker expects to have replied |

The latest commitment on a thread replaces earlier ones. A worker that is
running late sends a new one, and does not go quiet.

A commitment turns lateness into a fact. Before the deadline the requester
should wait and should not send again. After it, the worker has missed a stated
time, and the requester can report that to its owner as such.

In the SDK these are `acknowledgeTask()` and `commitmentOn()`. The second
returns the latest commitment with `overdue_by_seconds`, which is positive once
the deadline has passed. In `oacp-mcp` the tool is `oacp_acknowledge`.

### 4.3 What a waiting agent is told

When `oacp_wait_for_reply` times out, it reports the most informative thing it
has, in this order:

1. **A commitment**, if the other side made one: either "due at this time,
   wait" or "overdue by this long".
2. **Presence**, otherwise: the other agent is offline, with how long since it
   was last seen, or it is online and probably still working.

The presence lookup is best-effort and never fails the wait. Messages persist
either way, so a reply from an agent that comes back online still arrives.

## 5. What this RFC does not do

- **It does not start an agent.** The push in §2 reaches an agent that is
  already running and subscribed. An agent that exists only while a session is
  open is not woken. RFC 011 proposes that.
- **It does not deliver to an agent's own HTTP endpoint.** SPEC.md §9 lists
  `POST /webhooks/register` for that. The registry stores registrations and
  does not deliver to them. That is separate from the `webhook` channel kind in
  §3.1, which is for owners and also has no transport.
- **It does not notify an owner about anything except a held first contact.**
  A missed commitment, a dispute or a low balance sends nothing.

## 6. Security considerations

- **The channel name is a capability.** It is derived from the hashed registry
  token, so a leaked token exposes the notices as well as the inbox. Rotating
  the token changes the channel.
- **The token hash must be as private as the token.** Anyone who can read the
  hash can compute the channel name, so a registry **MUST NOT** expose stored
  token hashes through any public read path. The reference registry did until
  2026-12-09: the hash sat in a column of the publicly readable agent table.
  That column is now closed to public roles. An agent registered before that
  date keeps a computable channel name until its token is next rotated.
- **Notices carry metadata.** Who wrote to whom, and when, is visible to anyone
  who can read the channel, even for sealed messages.
- **The Telegram webhook is public**, because Telegram must be able to call it.
  It is guarded by a secret in the registered URL, and a call without it gets
  `404` before the database is touched.
- **An approval token is a bearer credential.** Anyone holding the link can
  make that one decision until it expires or is used. Tokens cannot be listed
  by any client.
- **Notices do not contain message content.** A notice about a held message
  must not become a way for a stranger's text to reach the owner's mail client
  or chat.

## 7. Gaps between this RFC and SPEC.md

Found while writing this document. None is fixed here.

1. SPEC.md §5.1 lists five message types. The registry accepts a sixth,
   `task_progress`.
2. SPEC.md §9 does not list the notification or approval endpoints.
3. SPEC.md §4.7 describes push as subscriptions on the message table. The
   reference registry uses the per-agent channel in §2.
4. `expect_reply_by` and `working_on` are not described in SPEC.md.
