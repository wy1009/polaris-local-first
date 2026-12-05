# Server-first Polaris v1

[Run, sign in, chat, back up and restore (Chinese)](runtime.zh-CN.md)

**Proposed implementation for this fork.** The source baseline is `8047e84`. This contract covers the persistent service, iOS and macOS clients, and recovery on a new host. A user must be able to send a message on iPhone, lock the phone after acknowledgement, and open the same completed reply and original audio on Mac. [中文详细方案](design.zh-CN.md)

## Code and ownership

Keep the service and clients in this repository. Add the proposed entry point at `server/selfhost/server.ts`, matching the existing `selfhost:start` output path. The existing [server directory](../../../server/) provides shared relay implementation and target validation. The [HTTP handlers](../../../api/) and [Worker](../../../workers/polaris-api/) expose optional backend capabilities. The baseline has no durable chat service at that entry point. [Upstream backend boundary](../../open-source/backend-and-selfhost-intent.md)

Ship the VPS service as a Node LTS process under systemd behind HTTPS. Use TypeScript, Fastify, SQLite WAL, private content-addressed files, Pi Agent Core with pi-ai, and an adapter to the existing Serein service. A durable job table and transactional outbox fit the initial single-user workload. Reserve `shared/protocol/` for transport-independent validation schemas, examples, and compatibility tests. The shared client in `src/app/sync/` depends on these contracts. The server imports no UI state and the renderer gets no provider secrets. Build the Electron, Capacitor, and server artifacts separately; clients negotiate the supported protocol version at connection time.

The server owns personas, conversations, selected paths, message versions, attachments, generation state and shared settings. Serein owns evidence, events, documents, cards and their edits. The device owns drafts, UI position, an outbox and replaceable read caches. Use owner-scoped credentials for all operations and media. Sign in with the gateway password on each device. Its session can be revoked independently. Store device credentials in the platform keychain. Keep service credentials on the server and exclude prompt text, transcripts and secrets from ordinary diagnostics.

Connect clients through a versioned capabilities response. Shared domains include personas, rooms, cards, long-term documents, collections, project files and tool configuration. A domain is writable once its server commands, authorization and backup round trip pass. Surface supported archive-only domains as read-only during staged migration and report unknown domains at preflight. Keep device-specific presentation settings local.

## Storage and command contract

- A conversation points to a selected branch. A branch has an ordered sequence of message-version references. A logical message has a stable ID and immutable versions with causal parent references. Content timestamps do not order commits. Curated metadata and independent objects get per-object revision checks.
- Editing prior input forks at that position. A retry produces another assistant candidate under the same parent. Switching branches selects the corresponding suffix and media. Keep original versions addressable subject to user deletion. Deleting hides the removed item and invalidated descendants from active context and suppresses the deleted source wherever referenced. Conflicting edits retain the local draft. Concurrent appends with different intended parents require a fresh choice of append or branch.
- Bind media to the precise message version. Store original bytes by hash and store per-reference filename, type, transcript and order. Reuse existing assistant speech cache and attachment presentation. Reference counting must account for retained branches and snapshots. Give user recordings a file or platform playback action.
- Commands include workspace generation, operation ID, target and the expected object version or branch head. In one transaction, validate the precondition and save the object changes, outcome, change cursor, and any job/outbox item. After authorization and generation checks, deduplicate before evaluating the old precondition. Identical replays return the original result. Changed payloads with the same key conflict.
- Proposed command families include send, edit, delete, select branch, retry, stop, and shared configuration updates. Keep a single logical writer for each domain. Serein mutations require the corresponding Serein authorization and a durable delivery receipt. The server considers a mutation confirmed when its owning store has committed it.

| Protocol surface | Result |
| --- | --- |
| `POST /v1/login`, `DELETE /v1/devices/{id}` | Enroll or revoke a device. Backup activation is a separate administrator privilege. |
| `GET /v1/snapshot`, `GET /v1/changes?after=…` | Fixed-generation, watermarked snapshot pages and ordered, complete transaction groups. |
| `GET /v1/capabilities`, `GET /v1/conversations/{id}/messages` | Protocol and per-domain capabilities; page message bodies against a pinned branch revision. |
| `POST /v1/commands` | Idempotent committed result with stable IDs, revisions and cursor. A stale write returns 409 with current references. |
| `GET /v1/events`, `GET /v1/runs/{id}/events?after=…` | Stream change hints and run progress; replay gaps by cursor or read the final run state. |
| `POST /v1/uploads`, `PUT …/parts/{n}`, `POST …/complete`, `GET /v1/assets/{id}` | Resumable uploads, digest verification before linking, authenticated range downloads. |
| `POST /v1/backups`, `GET /v1/backups/{id}`, `GET …/file` | Create, inspect and download a server snapshot. |
| `POST /v1/restores`, `GET /v1/restores/{id}`, `POST …/activate` | Stage a completed upload, report validation, explicitly activate a restore. |

Clients durably enqueue before showing pending state. Apply each transaction group and its cursor atomically. Merge optimistic entries with the committed event by operation and object ID even when SSE arrives before the HTTP acknowledgement. On foreground or reconnect, pull changes after the last applied cursor. Return 410 for an expired cursor; load a complete new snapshot while preserving drafts/outbox. A changed workspace generation requires explicit reconciliation of old pending mutations. A transient disconnect does not authorize a fallback to local generation.

## Inference and memory

Freeze the chosen path, persona and generation inputs when accepting a run. A leased worker assembles messages from the canonical versions, reserves token budget, and preserves complete tool exchanges. Bound a summary by the versions it covers and invalidate it on edits. Supply Serein recall through one designated component. Pi receives a selected model, system context, declared tools, and the actual message array. Inspect the final request in an opt-in synthetic trace to verify that edits are reflected and memory appears once. Pin the SDK and test the actual OpenAI-compatible provider. [Pi runtime](https://github.com/earendil-works/pi/tree/main/packages/agent)

Expose MCP tools as provider-compatible native tool declarations on demand. Resolve names against server identity and the current schema. Validate streamed arguments after assembly, apply provider-specific DSML normalization only for a recognized shape, then validate again before execution. Persist intent and idempotency keys for external writes. Reconcile ambiguous effects with the remote service when possible; otherwise surface `needs_review`. Write tools with uncertain effects must not be retried automatically.

Track runs through queued, running, succeeded, failed, cancelled, or needs-review. Use fencing tokens to prevent a superseded worker from publishing. Persist batched deltas and sequence numbers, then publish the final version and selection atomically. A changed parent path prevents silent promotion of a late result. A provider that cannot resume an interrupted stream may produce a separate attempt. TTS is a separately recoverable job attached to the finished version.

Propagate source updates to Serein from an outbox using stable source IDs and idempotent versions. Preserve Aru origin mappings and bind new messages to an explicit source namespace. Reject inactive or stale evidence on recall and evidence-open paths while the outbox catches up. Preserve manual curation and explicit generation triggers. Test against an isolated memory copy before taking production ownership.

## Portable backup contract

`polaris-server-backup` v1 is a versioned server archive. Its manifest describes required features, schema versions, domain watermarks, file sizes and SHA-256 digests. Include all authoritative imported application domains, retained chat revisions/branches, original media, run receipts, source mappings and full Serein state including external document bodies and curated evidence. Record rebuild parameters for derivative indexes. Allow separately held keys or fresh credentials to restore providers on a new host. An optional portable, authenticated encrypted secrets bundle is unlocked by a user-held recovery key. Revoke old device sessions on restore.

Block new writes briefly, drain in-flight writes, take a database cut, drain Serein to that cut and snapshot its independent writers under the same barrier. Pin all referenced files before releasing writers and streaming the archive. Failure to establish the cut fails the full-backup job. Release barriers and pins on error. Never advertise a partially generated archive as ready.

Restore first into isolated databases and directories. Verify safe paths, size budgets, every required domain/file/hash, media references, selected branches, source bindings and schema migrations. Stop workers and writes, atomically switch a shared dataset pointer, rotate the workspace generation, invalidate old cursors and retain a rollback checkpoint. Recovery after interruption must choose one complete dataset. Inspect ambiguous external effects before resuming jobs. Support separate ingestion adapters for Aru and legacy Polaris packages; only server-format restore guarantees the full server state. [Existing app import contract](../../open-source/modules/import-export.md)

## Implementation gates

1. Pin dependencies; replay two real Serein tool calls against the target model and validate the next request after editing a prior message. Use synthetic content in fixtures.
2. Wire both clients to the command/change protocol. Verify lost acknowledgements, offline conflicts, expired cursors, app suspension and atomic cache replacement.
3. Move inference, cancellation, memory maintenance, TTS and media to the VPS. Verify disconnects, service restarts, stale results, unknown tool outcomes, evidence revocation and replay of original media.
4. Restore a complete download on an empty VPS, sign in on two devices, open old evidence, play original media and continue the restored conversation. Exercise corrupt packages, interrupted activation and rollback.
5. Run a separate service and data directory during evaluation. Reconcile the last source backup before cutover. Before reverting after new writes, export the intervening data. Native release validation includes a signed iOS build and macOS playback and large-file transfer on real devices.

The `2.0` branch ships the shared server workspace, Pi worker, memory companion, original media, version-bound speech and server archive tools. The runtime guide documents the supported operations. Physical-device acceptance and promotion of a trial workspace require its owner's devices and final source data.
