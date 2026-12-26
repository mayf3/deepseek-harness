# Agent Note: Capture complete workflow execution evidence in the Harness

Status: proposed

English | [中文](2026-12-26-workflow-trace-capture.zh.md)

## Problem

A failed model request can change the context of a retry in the same step. Two tools can finish in reverse order. A restarted session can contain a synthetic result for a call whose external effect remains unknown. A workflow investigator needs the exact attempts, inputs, outputs and gaps for every participating session.

The [session log](../../implemented/architecture/2026-06-11-event-sourced-sessions.md) owns conversation state. [Relationship queries](../../implemented/feature/2026-07-13-session-query-tracing.md) follow recorded links. Neither observes every execution. The [telemetry coordinator](../../../../packages/session/session-telemetry/src/coordinator.ts) projects only the first chunk per turn and step. Its handoff cursor cannot attest to durable reception.

## Proposal

`DSH_WORKFLOW_TRACE_CAPTURE_V1` proposes the Harness source for `AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1` at `a34dc67dc4bf2ca732c2a1b00929c598e038f25b`. All four implementation proposals require separate approval. `AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1` owns orchestration, global verification and delivery. `SVC_WORKFLOW_TRACE_SOURCE_V1` owns workflow facts and business effects. `AUTH_WORKFLOW_TRACE_ACCESS_V1` owns caller grants. This note grants no implementation, activation, export or data access.

The proposed Cordis Service Definition declares admission, durable append, object storage and snapshot operations. A local Service Provider owns a separate append-only evidence journal and immutable objects. Consumers at the actual session, provider, tool and worker operations enforce the checks. Capture remains independent of remote readers, optional telemetry, model context and business decisions. No duplicate trace-only conversation events are required.

### Source baseline

At `fork/master` revision `0a9bc91e9465e3d31944bb13771530d02b5cd89e`, unlike `514ab7b002`, the [loop](../../../../packages/core/agent-loop/src/agent.ts) runs `agent/pre-request` before deriving messages on each attempt and emits `agent/cancel-requested`. [Pressure compaction](../../../../packages/compaction/compaction-basic/src/index.ts) can run there. The [tool registry](../../../../packages/core/tools/src/index.ts) also enforces the [trusted native policy](../../implemented/feature/2026-10-28-trusted-native-tool-policy.md). A cancellation request alone cannot settle a call.

The fork [recognizes](../../../../packages/core/session/src/types.ts) `web/openai-codex-search-llm-request` from an external plugin. The [persistence coordinator](../../../../packages/session/session-persistence/src/coordinator.ts) tolerates this diagnostic on load. The event alone cannot establish the provider response or retry history. These observations describe source code. Each deployment must attest its own build, plugin set and configuration.

### CTR-DSH-001 · Identity and admission

Use `wireProfile=WTI/1`. Bind `tenantId, environmentId, workflowInstanceId, rootRevision` and the authenticated producer to a private runtime carrier. UUIDs are lowercase canonical strings. Preserve other native IDs. Revisions are positive decimal strings without leading zeros. Each physical handoff carries `rootSet,parentEventIds[],launchId,operationId,invocationId,attemptOrdinal,producerEpoch,schemaVersion`. Assign a fresh `launchId` and distinct `invocationId` per physical handoff. Preserve the logical `operationId` across retries. Set `producerEpoch` to the sending stream’s writer epoch. Increment `attemptOrdinal` from one. Encode both as positive decimal strings without leading zeros. Only pre-creation work may lack an instance binding. Append the binding from the creation receipt on that exact launch. Retain all proven roots for shared work.

Each edge uses `[fromRoot,fromKey,toRoot,toKey,kind,launchId,invocationId,edgeOrdinal]` with the full root tuple and `eventKey` at each end. The sender durably assigns contiguous `edgeOrdinal` values from zero per `(fromRoot,fromKey,kind)` as decimal strings without leading zeros. Reserve the ordinal before sending. The receiver verifies it unchanged. Bind the full edge once the target key exists. Keep distinct edges even when both endpoints match. Set both handoff IDs to JSON `null` only for proven absence of a physical handoff. Missing evidence leaves a gap. Never synthesize keys during a query.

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

For the initial cut, `openInstanceSnapshot` needs only the coordinator’s signed barrier seed and known upstream reservations as synchronization inputs. Return a signed local candidate proof at open or via a frozen read of the same `sourceSnapshotId`. Bind the complete root assignments, source identity, snapshot, barrier, catalog, local prefixes, obligations, policy, authorized scope, mode and validity period. Compute `localProofDigest` as SHA-256 over the entire signed candidate encoded in JCS. Exclude final cross-source signatures.

Compute `barrierVectorDigest=sha256(JCS(vector))` with `vector=["WTI/1",barrierId,roots,candidates]`. Use tuples `[tenantId,environmentId,workflowInstanceId,rootRevision]` for `roots` and `[sourceId,sourceSnapshotId,localProofDigest]` for `candidates`. Deduplicate exact tuples in each list and sort them lexicographically by their JCS UTF-8 bytes. Check snapshot identity and exact source membership. Reject conflicting proofs, missing required sources or roots and any change of vector under the same `barrierId`. After checking the candidate set and cross-source obligations, sign `seal` without waiting for any peer’s final signature. The coordinator verifies every required final signature over the same vector.

Page by the exclusive last key in the frozen partition. Bind the opaque cursor to the capability, cut, version and digest. Retransmit identical page members for the same position. Report gaps and terminal proof separately. A missing archive, expired token, partial payload or empty page cannot establish end of stream. Never resume on a different cut.

### CTR-DSH-007 · Custody and lifecycle

Filter credentials, private reasoning and non-exportable state at source before capture. Keep required but prohibited content explicitly unavailable. Each permitted object carries opaque ID, source version, classification, stage, encoding, byte length, chunk map, expiry and SHA-256 over original bytes. Derived versions have separate digests. Maintain source custody and separate storage permissions for each generation. Validate the intersection of source and current grants per object, page, renewal, recovery and export. Core owns `authEpoch`. For snapshot identity, the first release to Core binds the resolved local `sourceSnapshotId`. Only the separate release to the managed reader requires the global `snapshotId`. Accept only short-lived internal capabilities bound to the authenticated process, principal, purpose, scope, authorized objects, epoch and snapshot. Intersect grants for every root, agent, session generation, range, field class, object version and recipient. Core issues a single-use `releaseId` for each actual disclosure, including each retry and cached view. Acquire revocable source barriers in stable order before the Core release check. Hold them through the first irreversible handoff to the managed recipient. Abort on disconnection, revocation or barrier loss before that point. Discard unsent buffers and require new authorization for any retry. A preflight check alone cannot authorize a later send. Reject unverifiable grants, stale policy, unavailable audit or mismatched domain. Hide denied identifiers, counts, hashes and content from unauthorized readers and logs. A caller JWT or an object ID cannot authorize direct Harness reads.

Preserve narrower private-session rules. Inherited and mixed content retains all restrictions. Revocation stops disclosure, including cached views. Expiry, erasure and restoration preserve authorized tombstones without resurrecting content. Archive only after verifying the replacement and recording continuity. Old records without independent coverage remain `LEGACY_UNSEALED`. The weakest interval limits the whole result.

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

A future implementation must also test real plugin disposal, both SDK projections when lifecycle or event types change, keyless snapshots for visible changes and cross-repository WTI/1 vectors before protected rollout.

## Risks

Durable recording competes with execution for storage and latency. Validate deployment-specific budgets under concurrency and slow consumers. Begin with isolated fixtures, then separately authorize instrumented routes. Roll back by closing new admission, draining obligations, sealing ranges and preserving authorized reads. Never discard unresolved attempts during rollback. An unobservable provider, unenforced bypass or unavailable source prevents protected coverage.
