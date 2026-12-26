# Agent Note: Capture complete workflow execution evidence in the Harness

Status: proposed

English | [中文](2026-12-26-workflow-trace-capture.zh.md)

## Problem

A failed model request can change the context of a retry in the same step. Two tools can finish in reverse order. A restarted session can contain a synthetic result for a call whose external effect remains unknown. A workflow investigator needs the exact attempts, inputs, outputs and gaps for every participating session.

The [session log](../../implemented/architecture/2026-06-11-event-sourced-sessions.md) owns conversation state. [Relationship queries](../../implemented/feature/2026-07-13-session-query-tracing.md) follow recorded links. Neither observes every execution. The [telemetry coordinator](../../../../packages/session/session-telemetry/src/coordinator.ts) projects only the first chunk per turn and step. Its handoff cursor cannot attest to durable reception.

## Proposal

`DSH_WORKFLOW_TRACE_CAPTURE_V1` proposes the Harness source for `AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1` at `a34dc67dc4bf2ca732c2a1b00929c598e038f25b`. All four implementation proposals require separate approval. `AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1` owns orchestration, global verification and delivery. `SVC_WORKFLOW_TRACE_SOURCE_V1` owns workflow facts and business effects. `AUTH_WORKFLOW_TRACE_ACCESS_V1` owns caller grants. This note grants no implementation, activation, export or data access.

The proposed Cordis Service Definition declares admission, durable append, object storage and snapshot operations. A local Service Provider owns a separate append-only evidence journal and immutable objects. Consumers at the actual session, provider, tool and worker operations enforce the checks. Capture remains independent of remote readers, optional telemetry, model context and business decisions. No duplicate trace-only conversation events are required.

### Isolated source implementation

The [private CLI](../../../../apps/cli/private/workflow-trace/cli.mjs) mounts one fixed Cordis composition per admitted prompt. The [owner](../../../../scripts/workflow-trace/owner.mjs) verifies the Core delivery and the pre-enqueue message binding, pins two separate fresh `main` generations, owns the only gateway credential, and compares plain, unpacked JSONL against each flushed native prefix. The only Broker operation is `workflow_execute.transition` with exactly the parameters authorized for that delivery. The native adapter supplies the final request to a single-attempt TLS transport. Model requests use `deepseek-official` with thinking disabled. One eligible server failure can trigger a new native retry. Responses pass a bounded disclosure check before the adapter receives any bytes.

The owner accepts one root revision, its pinned client policy and one private inherited channel. It issues FINAL snapshots only after both workers exit and the independent checkpoint matches. Conflicts, process loss, unsupported branches, incomplete input, or unverified effects prevent sealing. A failed generation retains its private records and cannot reopen its store. There is no protected admission for live migration, reset, resumption, untrusted code, delegation, auxiliary providers, exported copies or mixed private input. Those routes still need separate designs and validation. No provider credentials, signing keys or session records belong in the source tree.

The [paired check](../../../../scripts/workflow-trace/protected.test.mjs) uses a scripted local TLS peer and an instrumented Broker callback. It establishes native execution and byte fidelity on this path. Live inference, business authority, operating-system isolation and independent four-service acceptance require separate evidence.

#### Isolated material dictionary

Each stream represents one fresh `agentId`, `sessionId=main` and `trajectoryEpoch`. The owner allocates a distinct stream and generation before admission. Epoch 1 is the only writer. Events have one inline object with the same stage. Its lowercase SHA-256 covers the original bytes, including any line ending. The source uses `CONTROLLED` classification, object version `1`, and unpadded base64url chunks of at most 256 KiB. Source sequence starts at one. Native `seq` is the zero-based JSONL event position or the latest flushed native event associated with an operation. Coordinates before the first native row can be null.

| Event | Object bytes |
|---|---|
| SESSION OPEN / EVENT | Exact header or one unpacked event line including LF. Concatenate them in stream order to recover the uncompressed artifact. |
| SESSION FLUSH / CLOSE | JCS of the observed prefix digest, row count and input message ID, then JCS of actual exit status and final text digest after worker exit. |
| TRANSFER RECEIVE / SEND | JCS of the Core prompt carrier `{agentId,params,transition}` or the Broker carrier `{agentId,turnExecutionId,callId,params}`. Its digest must equal the signed `inputDigest`. The two calls have separate reservations. |
| TRANSFER SETTLE | JCS of the corresponding RPC response, identified by the same handoff. The input transfer settles after the final text is known. |
| MODEL PREPARE / SEND | JCS of route, model and step, then the final UTF-8 POST body from the native adapter. Every attempt receives a new invocation ID. |
| MODEL RECEIVE / CHUNK / SETTLE | JCS of status and permitted headers, then each unmodified application fragment at its byte offset, followed by JCS of stream disposition. Response offsets restart for each invocation. |
| TOOL ARGUMENTS / POLICY / ENTER | UTF-8 model argument string assembled from SSE deltas before parsing, JCS of the call decision and JCS of effective body arguments. |
| TOOL INPUT / OUTPUT | Exact credential-free application request and response on the parent RPC channel. These share bytes with the corresponding transfer stages but identify the tool invocation. |
| TOOL RETURN / PRESENT / SETTLE | Native body return serialized as JSON, the presented tool-result message serialized as JSON and JCS of the final message and call IDs. The next POST proves what the model received. |

The [owner journal](../../../../scripts/workflow-trace/evidence.mjs) stores independent transport digests and session prefix receipts. The [private reader](../../../../scripts/workflow-trace/reader.mjs) pairs each issued candidate with one vector. Core verifies counterpart receipts and the global closure. The source never promotes a local seal to an end-to-end receipt.

### Source baseline

At `fork/master` revision `0a9bc91e9465e3d31944bb13771530d02b5cd89e`, unlike `514ab7b002`, the [loop](../../../../packages/core/agent-loop/src/agent.ts) runs `agent/pre-request` before deriving messages on each attempt and emits `agent/cancel-requested`. [Pressure compaction](../../../../packages/compaction/compaction-basic/src/index.ts) can run there. The [tool registry](../../../../packages/core/tools/src/index.ts) also enforces the [trusted native policy](../../implemented/feature/2026-10-28-trusted-native-tool-policy.md). A cancellation request alone cannot settle a call.

The fork [recognizes](../../../../packages/core/session/src/types.ts) `web/openai-codex-search-llm-request` from an external plugin. The [persistence coordinator](../../../../packages/session/session-persistence/src/coordinator.ts) tolerates this diagnostic on load. The event alone cannot establish the provider response or retry history. These observations describe source code. Each deployment must attest its own build, plugin set and configuration.

### CTR-DSH-001 · Identity and admission

Use `wireProfile=WTI/1`. Bind `tenantId, environmentId, workflowInstanceId, rootRevision` and the authenticated producer to a private runtime carrier. UUIDs are lowercase canonical strings. Preserve other native IDs. Revisions are positive decimal strings without leading zeros. Each WTI handoff uses the signed `HANDOFF` record including `rootSet,parentEventIds[],senderKey,launchId,operationId,invocationId,attemptOrdinal,producerEpoch,schemaVersion`. Assign a fresh `launchId` and distinct `invocationId` per physical handoff. Preserve the logical `operationId` across retries. Set `producerEpoch` to the sending stream’s writer epoch. Increment `attemptOrdinal` from one. Encode both as positive decimal strings without leading zeros. Only pre-creation work may lack an instance binding. Append the binding from the creation receipt on that exact launch. Retain all proven roots for shared work.

Each edge uses `[fromRoot,fromKey,toRoot,toKey,kind,launchId,invocationId,edgeOrdinal]` with the full root tuple and `eventKey` at each end. The sender durably assigns contiguous `edgeOrdinal` values from zero per `(fromRoot,fromKey,kind)` as decimal strings without leading zeros. Reserve the ordinal before sending. The receiver verifies it unchanged. Bind the full edge once the target key exists. Keep distinct edges even when both endpoints match. Set both handoff IDs to JSON `null` only for proven absence of a WTI handoff. Missing evidence leaves a gap. Never synthesize keys during a query.

Before protected admission, compare the deployment inventory of required routes, producers, partitions, policies and versions against the loaded composition. Verify the Core-issued handoff against the current process, writer epoch, actor, session and immutable input. Never extract authority from model arguments or text. Reject mismatches and stale epochs. Register reloads with a durable handover and fence old writers before admitting replacements.

### CTR-DSH-002 · Durable execution

1. Reserve every entry, branch and physical attempt with its obligations and capacity before releasing input or allowing effects. Commit each stage's permitted input bytes before referencing them. A receiver commits its inbox record and native identifiers before acknowledging. Re-delivery of identical evidence is idempotent. Conflicting reuse is quarantined.
2. Persist operations and evidence together where transactional. Else durably record intent first, then record the actual outcome and independent peer receipt. Track observation, durable commit and indexing separately. Keep a durable pending reservation across a crash. Reconcile only from original authority records. Never replay an effect for tracing.
3. Preserve synchronous session append semantics. [Write-behind](../../../../packages/session/session-persistence/src/write-behind.ts) and contained `session/event` observers cannot provide admission. Protected consumers await durable capture and the corresponding native flush before publishing dependent work. Use a bounded persistent spool for streams. An unavailable sink applies backpressure before consumption. No remote Trace dependency may delay admission.
4. Missing policy, capacity, retention or fencing blocks new protected work. Record a denial upstream or invalidate the affected interval if recording fails. Uncontained shell, network, worker, provider or manual routes imply `UNFENCED_ROUTE`. Never silently downgrade. Operators may isolate the route or offer a separate `BEST_EFFORT` domain.

### CTR-DSH-003 · Sessions and delegation

Register creation, resume, reset, handover and archival with `agentId, sessionId, trajectoryEpoch`, logical session, workspace, immutable header and predecessor. Enumerate all generations from creation through the cut, including historical main segments, constructor seeds and unpublished suffixes. Bind reset to both sides before moving storage. Preserve exact native sequence, timestamp and unit, source references and `surfaceOp`. Decode [packed rows](../../../../packages/core/session/src/chunk-rows.ts) and the actual [JSONL encoding](../../../../packages/session/session-persistence-jsonl/src/index.ts), including complete Zstandard frames, or the matching SQLite schema. Record source revision, frame or row and logical offsets. Unknown formats and torn tails cannot certify a range. Compare the registered ranges with the decoded members and flush receipts. Reconcile duplicates by immutable identity and bytes. Label historical context outside this execution separately. Do not expand unrelated sessions of the same agent.

Match the exact trusted ingress and dispatch provenance to `agent/inbox/spliced.data.inserted[].id` and `user/message.data.id`, then to the claimed turn, steps, assistant messages and delivery. Distinguish queued, discarded, mixed, interrupted and never-started input. Retain all input edges and count a message once. Unproven attribution stays unresolved. Preserve the original and replacement for each edit, prune and compaction. Mark [recovery closers](../../../../packages/core/session/src/repair.ts) `SYNTHETIC`. They cannot settle physical attempts.

Record delegation before child creation. Bind the parent invocation to [child metadata](../../../../packages/subagent/subagent/src/child-agent.ts), child generation, [activation run ID](../../../../packages/subagent/subagent/src/lifecycle.ts), provider, continuation, reports and settlement. Capture failed starts too. Reference a fork's exact parent version and inherited range without duplicating costs or extending read rights. Background callbacks and nested workers retain their own obligations. External children exposing only a final report yield `UNINSTRUMENTED_PARTICIPANT`.

### CTR-DSH-004 · Model requests

For each attempt capture the final ordered request **after** pre-request processing, including permitted instructions, message versions, attachments, tools and schemas, resolved settings, route, cache inputs and truncation decisions. Retain original history and each transformation independently. Record the [adapter dispatch](../../../../packages/llm/llm/src/index.ts) separately from middleware responses. Require the provider adapter to record each actual application request, visible response fragment and terminal disposition before translation, then the normalized stream and assembled message with source positions. Preserve byte offsets, returned IDs, usage when known, error classes and timing.

Capture permitted application bytes after final serialization and before **every** physical send, including SDK retries. Capture inbound bytes and stream fragments before parsing. The [pi-ai adapter](../../../../packages/llm/llm-pi-ai/src/stream.ts) calls `JSON.stringify(event.toolCall.arguments)` at `toolcall_end`. Label this reserialization `DERIVED`. It cannot establish original whitespace, escapes or numeric spelling. If the adapter cannot observe required SDK fragments or internal sends, disallow a verified `FULL` result.

Use distinct attempt ordinals and `retryOf` even within one step. Separate [scheduled backoff and actual retry](../../../../packages/llm/llm-retry/src/index.ts), provider-internal sends, incomplete streams, thrown errors, normalized failures, cancellation and late results. Include summarization, search and auxiliary model calls. Unobserved retries or missing required inputs leave an explicit gap.

### CTR-DSH-005 · Tool executions

Every stage references its invocation, parent, ordinal, input, result or exception, transformation version and source event. Distinguish missing bytes, empty content, null, no return and a proven skipped stage.

| Stage | Required evidence |
|---|---|
| Generation and policy | Raw name and argument fragments, assembled bytes, parse errors, defaults, edits, approval and effective guards, including rejection before policy listeners |
| Dispatch | Exact body arguments, implementation version, entry and completion order, nested code dispatch and physical retries. [Planned order](../../../../packages/core/agent-loop/src/tool-calls.ts) includes calls aborted before dispatch |
| I/O | Permitted file versions, stdin, media and separate stdout and stderr bytes before [collection](../../../../packages/subprocess/subprocess-local/src/spawn.ts), [terminal rendering](../../../../packages/terminal/terminal-bash/src/session.ts), spill or truncation. Keep exit, signal, timeout and late completion independent |
| Result | Body return or throw, policy changes, formatting, [spill](../../implemented/architecture/2026-07-08-tool-output-spill-files.md), preview and final delivery linked to the next actual model input or explicit non-delivery |

Persist each permitted stream fragment before releasing it, with independent offsets per stream, length, digest and end condition. Keep only observed cross-stream ordering. Irrecoverable bytes leave `OUTPUT_LOST` and an open obligation. Broker handoffs carry the same launch through Core's acknowledgement. Record separate downstream attempts, response loss, readback and synthetic returns under their owning source. For every tool transport, including HTTP authentication retries, persist permitted request bytes after final serialization and before each actual send. Persist response bytes before parsing. Preserve status and remote ID. Missing SDK fragments or hidden retries preclude verified `FULL`. A transport timeout cannot prove absence of effects. Unobserved remote work limits the claim to the observed interface.

### CTR-DSH-006 · Snapshot protocol

The source exposes internal `openInstanceSnapshot`, `readPartition` and `seal` operations bound to the same root revision, `barrierId`, catalog version, cut and expiring read token. Enumerate forward and reverse obligations independently of the index. Each partition spans one source-declared stream and writer epoch. Use `eventKey=[sourceId,streamId,writerEpoch,sourceSeq,itemOrdinal]` with `sourceId=harness`. Epoch and source sequence start at one. Item ordinal starts at zero. Encode these integers as decimal strings without leading zeros and retain native sequence separately.

Use lowercase hexadecimal SHA-256 and JCS for metadata. `eventDigest=sha256(JCS(event))` excludes its own digest and signature. Sort each partition by numeric sequence then ordinal. Compute `membersDigest=sha256(JCS([[eventKey,eventDigest],...]))`. Include `firstSeq,lastSeq,count,membersDigest,previousSealDigest`. Empty partitions use `"1","0","0"` and the digest of the empty array. Count members, including expanded ordinals. The first previous digest is null. A new epoch references the last verified prior seal. The final seal signature covers the partition fields, versioned catalog, barrier, cut, scope, signing key ID, purpose, `localProofDigest` and `barrierVectorDigest`. Reject substitution between local candidate and final signatures. An independent checkpoint store retains the latest accepted digest and rejects rollback or divergent chains even after index loss. Verify ordered identities, contiguous positions, explicit omissions, prior seals and cross-source parents. Colliding keys with differing bytes fail verification.

Independently compare the registered execution routes and handoff obligations to the source ledger and peer receipts. Each obligation needs an exact result, a fenced proof of non-execution, an authoritative in-flight observation for `LIVE`, or an unresolved gap. Missing inventories make the denominator unknown. Match only joint identifiers. Equal counts, reused tool call IDs, wall-clock proximity and empty lists cannot certify coverage.

For `FINAL`, close new entry points for this revision, drain reserved work including newly registered descendants, fence writers and seal. Each frozen prefix must include closure, every reservation and its settlement. After closure, settle only existing reservations and their authorized successors. Record independent replay reads and newly rejected requests separately from the closed execution. The final seal signs that prefix. A busy shared session stays open past the per-root cut. Reopening creates a new revision and invalidates superseded proofs. `LIVE` exposes only proven prefixes and in-flight positions. No Harness-only result certifies the entire workflow.

For the initial cut, `openInstanceSnapshot` needs only the coordinator’s signed barrier seed and known upstream reservations as synchronization inputs. Return the signed local candidate and manifest at open. Bind later reads to the same `sourceSnapshotId`. Bind the complete root assignments, source identity, snapshot, barrier, catalog, local prefixes, obligations, policy, authorized scope, mode and validity period. Compute `localProofDigest` as SHA-256 over the entire signed candidate encoded in JCS. Exclude final cross-source signatures.

Compute `barrierVectorDigest=sha256(JCS(vector))` with `vector=["WTI/1",barrierId,roots,candidates]`. Use tuples `[tenantId,environmentId,workflowInstanceId,rootRevision]` for `roots` and `[sourceId,sourceSnapshotId,localProofDigest]` for `candidates`. Deduplicate exact tuples in each list and sort them lexicographically by their JCS UTF-8 bytes. Check snapshot identity and exact source membership. Reject conflicting proofs, missing required sources or roots and any change of vector under the same `barrierId`. After checking the candidate set and cross-source obligations, sign `seal` without waiting for any peer’s final signature. The coordinator verifies every required final signature over the same vector.

Page by the exclusive last key in the frozen partition. Bind the opaque cursor to the capability, cut, version and digest. Retransmit identical page members for the same position. Report gaps and terminal proof separately. A missing archive, expired token, partial payload or empty page cannot establish end of stream. Never resume on a different cut.

### CTR-DSH-007 · Custody and lifecycle

Filter credentials, private reasoning and non-exportable state at source before capture. Keep required but prohibited content explicitly unavailable. Each permitted object carries opaque ID, source version, classification, stage, encoding, byte length, chunk map, expiry and SHA-256 over original bytes. Derived versions have separate digests. Maintain source custody and separate storage permissions for each generation. Validate the intersection of source and current grants per object, page, renewal, recovery and export. Core owns `authEpoch`. For snapshot identity, the first release to Core binds the resolved local `sourceSnapshotId`. Only the separate release to the managed reader requires the global `snapshotId`. Accept only short-lived internal capabilities bound to the authenticated process, principal, purpose, scope, authorized objects, epoch and snapshot. Intersect grants for every root, agent, session generation, range, field class, object version and recipient. Core issues a single-use `releaseId` for each actual disclosure, including each retry and cached view. Acquire revocable source barriers in stable order before the Core release check. Hold them through the first irreversible handoff to the managed recipient. Abort on disconnection, revocation or barrier loss before that point. Discard unsent buffers and require new authorization for any retry. A preflight check alone cannot authorize a later send. Reject unverifiable grants, stale policy, unavailable audit or mismatched domain. Hide denied identifiers, counts, hashes and content from unauthorized readers and logs. A caller JWT or an object ID cannot authorize direct Harness reads.

Preserve narrower private-session rules. Inherited and mixed content retains all restrictions. Revocation stops disclosure, including cached views. Expiry, erasure and restoration preserve authorized tombstones without resurrecting content. Archive only after verifying the replacement and recording continuity. Old records without independent coverage remain `LEGACY_UNSEALED`. The weakest interval limits the whole result.

### CTR-DSH-008 · Protected runtime prerequisites

The Harness maintainer must approve the protected profile, blocking semantics, capture policy and isolated evidence owner for the exact build. Core must separately approve its launcher, runtime linkage and receipt checks. Bind both approvals to the tested wire revision and allowed routes. They confer no production or private-history access. Keep normal profiles unchanged.

| Owner | Protected route |
|---|---|
| Launcher | Verify installed CLI, plugin and configuration digests before evaluating any profile, environment or overlay. [Profile startup](../../../../apps/cli/src/profile-boot.ts) can install a patch watcher even without the HMR entry. Use immutable inputs, suppress reload in this profile and reject extra modules, patches, tools and routes. Verify the actual composition again before admitting work. |
| Host | Install a required capture service through [host preparation](../../../../packages/boot/app-boot/src/index.ts) before plugin activation. Permit no configured startup agents. Once ready, attest the active writer epoch, native policy acknowledgement, exact provider and consumer registrations. On disposal or drift, close admission first, then drain and invalidate outstanding capabilities. |
| Operating environment | Only audited code runs in the process. Restrict network destinations, executable paths, filesystem writes and inherited descriptors outside the plugin runtime. Keep the journal, signing keys and private control channel outside the workspace and model tools. An allowlist inside a process that can load arbitrary code is insufficient. |

Before session creation, bind the private reservation to the authenticated process generation, RPC identity, target, input bytes and turn execution ID when assigned. Both preparation and prompt paths can resolve a session. Verify each before any such resolution. Match the minted native message before `followup`. Keep the existing prompt and message origin schemas intact. The [agent driver](../../../../packages/core/agent-loop/src/agent.ts) can wake immediately on insertion. Reserve before calling it and guard all [inbox mutations](../../../../packages/core/agent/src/inbox.ts), including steering, injection, claims and cancellation. Reject unbound writes even within plugins.

A successful [session flush](../../../../packages/core/session/src/index.ts) reports listener participation. Require a separate durable watermark from `PersistenceCoordinator.appendCore` after backend commit. Check the exact generation, prefix and content before delivery acknowledgement, physical dispatch or finalization. A lost append notification, missing seed or watermark lag blocks dependent work. Keep pending obligations on restart.

Reserve child work at [delegation](../../../../packages/subagent/subagent/src/index.ts) before the provider starts. The [in-process driver](../../../../packages/subagent/subagent-in-process-driver/src/index.ts) can enqueue the first prompt before the lifecycle observer learns the run ID. Bind the reservation at creation and append the run ID on publication. Cover [continuation](../../../../packages/subagent/subagent/src/continuation.ts) before each creation, cold resume and resident wake. If this is unavailable, deny those entry points before invoking the provider.

### CTR-DSH-009 · Source owner and private protocol

A restricted Harness process owns the native session evidence, immutable objects, durable acknowledgements and seals. Core cannot mint source receipts. Keep writer admission separate from retrieval. The authenticated private reader accepts only `openInstanceSnapshot`, `readPartition`, `seal`, `hold` and `release`. Use a local source barrier for the first hop. Before each onward disclosure obtain a fresh `hold` for the global snapshot. Bind the holder, current policy, release identity, recipient, authorized bytes, resolved snapshot and deadline. Report `DELIVERED`, `ABORTED` or `UNKNOWN` through `release`. Acknowledging release only ends the hold. On uncertain delivery, block reuse and require reconciliation. A release request cannot retroactively authorize a send.

Pin the Core CTR-WTC-001 wire appendix and cross-language vectors before implementation. Use strict UTF-8 JCS for protocol structures. Reject duplicate keys, invalid Unicode, unsafe integers and any mismatch with canonical re-encoding. Preserve protocol ordinals as decimal strings. Sign `JCS({kind,signerKeyId,body})` with Ed25519. Return `{kind,signerKeyId,body,signature}`. Encode signatures and original binary content as unpadded base64url. Verify against the configured key for the producer and purpose. Hash application content after decoding to its original bytes. Do not canonicalize provider bodies or native session records.

### CTR-DSH-010 · First isolated service route

Exercise one fresh synthetic tenant through an isolated Core launcher, the exact built CLI, a pinned profile, Core’s real prompt server and Broker relay, JSONL persistence, a native text model and one approved workflow tool. Route two successive business nodes to different agents in the same domain. Give each a separate `main` session and isolated store. Use separate parent and child homes, settings, credentials and workspaces. Exclude inherited user files, ambient secrets and production routes. Assert provider and model at initialization and every request. Disable auxiliary model calls, shell, code mode, background workers and delegation until their paths pass independent tests. An unexpected route must fail before execution.

Pin the [native adapter](../../../../packages/llm/llm-deepseek/src/index.ts) as `deepseek-official` with an approved isolated `baseURL`, explicit text model, dedicated credential reference and thinking disabled. In [the transport](../../../../packages/llm/llm-deepseek/src/adapter.ts), bind the serialized UTF-8 payload to each `POST /chat/completions`. Forbid implicit redirects and invisible retransmissions. Capture allowed error bytes before `response.json()` and allowed success bytes before [SSE decoding](../../../../packages/llm/llm-deepseek/src/sse.ts). Enforce exclusion policy before persistence. A response that cannot be safely classified leaves a gap. Distinguish `[DONE]`, transport EOF, consumer cancellation and truncation.

For tools, record the planned arguments before parsing. Check direct and scheduled calls before `createExecution` can deny them. Capture effective arguments and return or throw at `dispatchToolBody`, then record post-policy, final presentation and the actual next request. [Serialization](../../../../packages/llm/llm-deepseek/src/serialize.ts) can turn empty tool output into `(no output)`. Preserve both values. For subprocess routes require capture before the collector and prove both pipes drained independently of process exit. Treat a merged terminal as one stream.

Run the positive case against approved live inference and the paired services in isolation. Compare transmitted bytes, native session history, independent tool receipts, business effects and the managed reader’s verified package. Use the [scripted HTTP server](../../../../packages/test-support/llm-mock-server/README.md) for repeatable fault injection only. This evidence covers the tested route. Each additional endpoint, SDK, plugin, worker, child provider and transport needs separate admission and coverage evidence. A successful native request confers no coverage on pi-ai or external subscription adapters.

### CTR-DSH-011 · Harness events for WTI/1

Use the closed records in Core’s CTR-WTC-001 wire appendix. Register a distinct stream per producer and native generation within a domain. A Harness `event.native` has exactly `version,agentId,sessionId,trajectoryEpoch,seq,turn,step,invocationId,outcome` and the fields for its kind below. Set `version` to `"1"`. Preserve the native event sequence independently of the one-based export sequence. Encode ordinals as decimal strings. Only inapplicable or unavailable coordinates may be null. A missing required coordinate leaves a gap. Outcomes are `OPEN`, `OK`, `ERROR`, `DENIED`, `CANCELLED`, `UNKNOWN` or `SYNTHETIC`.

| Kind | Stages | Additional native fields |
|---|---|---|
| `SESSION` | `OPEN EVENT FLUSH CLOSE` | `eventType,messageIds`. Preserve every inserted ID in original order. Use an empty array when none apply. Bind each event to its original bytes and position. A root cut does not manufacture a session close. |
| `TRANSFER` | `SEND RECEIVE SETTLE` | `messageId,turnExecutionId`. Carry the same signed handoff across sender and receiver. Match the exact message and execution when created. |
| `MODEL` | `PREPARE SEND RECEIVE CHUNK SETTLE` | `provider,model,attemptOrdinal,retryOf,statusCode,offset`. Bind each attempt to its own request and actual response bytes. |
| `TOOL` | `ARGUMENTS POLICY ENTER INPUT OUTPUT RETURN PRESENT SETTLE` | `callId,toolName,channel,offset,attemptOrdinal,retryOf`. Track the original model call, effective invocation and per-channel byte positions. |
| `CHILD` | `RESERVE START SETTLE` | `childSessionId,runId,provider`. Verify child identity per activation. |

Reserve a dedicated `TRANSFER/SEND` key as `HANDOFF.body.senderKey` before each WTI handoff. Create exactly one `HANDOFF` edge per send. The matching `TRANSFER/RECEIVE` has `parents=[[root,senderKey,root,eventKey,"HANDOFF",launchId,invocationId,"0"]]`. Preserve upstream parents on the sender. Cross-source retries have fresh reservations. Where no WTI peer exists, `handoff=null` does not imply no external call. Use a fresh native invocation ID per model or tool attempt, linked across stages. Count attempts from one and set `retryOf` to the previous invocation ID or null for the first. Record the external disposition and permitted response bytes without inventing a peer signature.

## Alternatives considered

**Reconstruct from the transcript alone.** A tool result may be a preview, a cancellation or a synthetic closer. The transcript cannot prove every physical invocation.

**Reuse optional telemetry as the durable source.** Chunk projection and asynchronous export permit loss. Keep [telemetry opt-in](../../implemented/feature/2026-08-10-telemetry-default-off.md) independent of protected local capture.

## Acceptance criteria

Use an isolated, assembled Cordis application with independently instrumented peers. Compare identities, edges, attempts, stage bytes and omissions in both directions. Positive controls must pass and each counterexample must block the affected proof.

| ID | Challenge | Required observation |
|---|---|---|
| ACC-DSH-001 | Forge provenance, reuse an epoch, omit a handoff field, disable one adapter. Verify two edges with identical endpoints, then remove one ordinal | Reject unsafe admission. Preserve both edges. Report the missing ordinal as a gap |
| ACC-DSH-002 | Kill before and after reservation, acknowledgement and flush. Fill the spool or lose the peer reply | Known denial or durable pending evidence, zero trace-triggered replays |
| ACC-DSH-003 | Reuse main across agents and resets, pack rows, fork, resume twice, inject mixed input and crash | Exact histories and activations, no double counting, repair cannot prove execution |
| ACC-DSH-004 | Compact before retry, break the first stream, serve one request from middleware, compare `{"n":1}` and `{"n": 1.0}` and hide an SDK retry | Original bytes match each peer observation and remain distinct. Failed chunks survive. No phantom sends. The hidden retry prevents verification |
| ACC-DSH-005 | Deny one tool, finish others in reverse order, exceed spill capacity, interrupt a binary stream, retry after authentication | Actual sends, bytes and every transformation agree with independent producers or carry an explicit gap |
| ACC-DSH-006 | Use reciprocal calls, a late child and a new denial after closure. Replace a peer proof under the same barrier, splice prefixes, omit a partition, duplicate an ordinal, roll back a seal, truncate the last page, rebuild the index | The cut closes without deadlock and includes the child. The new denial stays separate. Rebuilding preserves the verified result. Each inconsistent variant fails |
| ACC-DSH-007 | Revoke after a chunk check, disconnect before delivery, replay a release ID, restore an erased archive, reuse unprotected history | No unauthorized bytes, reusable releases or complete proof |
| ACC-DSH-008 | Change a patch mid-run, register an extra provider, leave only a dummy flush listener, fail a child before publication | No new side effects cross the failed check. A pending reservation or provable rejection survives without a lifecycle event |
| ACC-DSH-009 | Replay a candidate as a seal, change canonical bytes, change the recipient or disconnect with a hold | Reject the mismatched envelope. Block stale delivery and record uncertainty without reusing the release |
| ACC-DSH-010 | Exercise two agents with separate `main` histories, a live model, one authorized tool, a follow-up request and a verified reader. Separately inject a partial disconnect, a tool call and success | Independently witnessed live effects and bytes agree. Fault observations include every attempt. Simulations never qualify an untested route |
| ACC-DSH-011 | Exchange receipts between retries, drop one inserted message ID, reuse a send reservation or add an undeclared field | Each altered record fails. Untouched events resolve to their own message, physical attempt and source bytes |

A future implementation must also test real plugin disposal, both SDK projections when lifecycle or event types change, keyless snapshots for visible changes and cross-repository WTI/1 vectors before protected rollout.

## Risks

Durable recording competes with execution for storage and latency. Validate deployment-specific budgets under concurrency and slow consumers. Begin with isolated fixtures, then separately authorize instrumented routes. Roll back by closing new admission, draining obligations, sealing ranges and preserving authorized reads. Never discard unresolved attempts during rollback. An unobservable provider, unenforced bypass or unavailable source prevents protected coverage.
