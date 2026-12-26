# Live A2A -> CouncilEngine -> HITL Audit Replay Walkthrough

This guide walks through one continuous local daemon trace from signed HTTP A2A ingress through prompt-injection sanitization, offline `CouncilEngine` verification, Operator Inbox human sign-off (`waiting_for_approval -> approved -> resumed`), and hash-chained audit replay.

---

## 1. Boundary Design (Why Pull Instead of Inline Push)

1. **`POST /api/a2a/incoming` stays queue-and-ack only**: Verifies the detached HMAC-SHA256 or Ed25519 request signature (`lib/a2a_boundary_guard.mjs`), checks both HTTP header nonces and inner signed envelope nonces against the persistent local SQLite/JSONL replay window (`lib/a2a_replay_window_store.mjs`), runs `InterAgentSanitizationProxy` (`lib/inter_agent_sanitization_proxy.mjs`), enqueues the signed envelope into `A2AMailboxQueue`, and appends `A2A_ENVELOPE_ENQUEUED` to the unified audit ledger. Untrusted callers cannot spawn Python subprocesses directly on HTTP ingress.
2. **`POST /api/operator/a2a/dispatch-next` pulls under operator authentication**: Leases one queued A2A task, checks `HitlApprovalGateway` for durable deduplication or orphaned `running` crash recovery, strips residual prompt-injection markers, seals a canonical W-0112 request (`dizzy.node_python_council_bridge.request.v1`), invokes sibling `CouncilEngine/bridge_rehearsal_runner.py`, verifies the `rehearsal_receipt` response, opens a `waiting_for_approval` checkpoint in `HitlApprovalGateway` bound to the originating `message_id`, and immediately acknowledges/retires the ephemeral A2A transport lease (`CHECKPOINTED_FOR_HITL`) so 5-minute transport leases never collide with 24-hour human approval waits or daemon restarts.
3. **`POST /api/operator/inbox/resolve` enforces dual-control state transitions and signs outbound receipts**: Rejects illegal `waiting_for_approval -> resumed` jumps with HTTP `409`, transitions `approved -> resumed` (or `rejected`) against durable `HitlApprovalGateway` state (surviving cold restarts while paused), and emits a signed outbound `task_result` completion or rejection receipt (`dizzy.a2a_completion_receipt.v1`) persisted to `a2a_outbound_receipts.jsonl` and queryable via authenticated `GET /api/operator/a2a/receipts`.
4. **`GET /api/operator/audit-replay?correlation_id=<message_id>`**: Returns the complete cross-surface hash chain under one `correlation_id`.

---

## 2. Run the Automated Live Daemon Proof

With `Dizzy-the-Polymath` and sibling `CouncilEngine` checked out side-by-side:

```bash
npm run test:a2a-council-live-hitl
```

PowerShell:

```powershell
$env:COUNCIL_ENGINE_DIR = "..\CouncilEngine"
npm run test:a2a-council-live-hitl
```

---

## 3. Eight-Event Unified Audit Replay Trace

Querying `GET /api/operator/audit-replay?correlation_id=<a2a_message_id>` after approval and resume returns the following verified hash-linked sequence (`dizzy.unified_audit_replay.v1`, `chain_verified: true`):

| Step | Surface | Event Type | Workflow / Status | Evidence Bound |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `a2a_mailbox` | `A2A_ENVELOPE_ENQUEUED` | `SANITIZED_RELAYED` | Detached ingress auth + `InterAgentSanitizationProxy` receipt SHA-256 |
| 2 | `a2a_mailbox` | `A2A_PAYLOAD_SANITIZED` | `SANITIZED_RELAYED` | Consumer-side prompt-injection projection check |
| 3 | `routing` | `COUNCIL_BRIDGE_VERIFIED` | `VERIFIED_DISPATCH` | `CouncilEngine` W-0112 `rehearsal_receipt` SHA-256 + assigned lane (`SECURITY_REVIEWER`) |
| 4 | `hitl_approval` | `CHECKPOINT_CREATED` | `waiting_for_approval` | Signed `dizzy.hitl_checkpoint.v1` receipt SHA-256 + `resume_token` |
| 5 | `a2a_mailbox` | `A2A_ENVELOPE_ACKNOWLEDGED` | `checkpointed_for_hitl` | Lease-bound mailbox ACK SHA-256 on durable HITL handoff |
| 6 | `hitl_approval` | `CHECKPOINT_APPROVED` | `approved` | Signed `dizzy.hitl_resolution.v1` receipt SHA-256 |
| 7 | `hitl_approval` | `CHECKPOINT_RESUMED` | `resumed` | Crash-resumable run completion state |
| 8 | `a2a_mailbox` | `A2A_COMPLETION_RECEIPT_ISSUED` | `completed` | Signed `dizzy.a2a_completion_receipt.v1` SHA-256 + `envelope_sha256` (`A2A_REJECTION_RECEIPT_ISSUED` on reject) |

---

## 4. Current Scope & Next Steps (Desktop OSS Council Workbench)

### What Is Proven Today
- Single-machine, two-process HTTP A2A ingress (`HMAC-SHA256` and local `Ed25519` trust store), bidirectional sanitization, offline `CouncilEngine` task routing (`task_router.py` + `bridge_rehearsal_runner.py`), Operator Inbox HITL gating, and unified hash-chained replay (`npm run test:a2a-council-live-hitl`).
- **Signed Outbound Completion/Rejection Receipts**: Detached-signature `dizzy.a2a_completion_receipt.v1` envelopes (`ed25519` or `hmac-sha256`, fail-closed when keys are absent/malformed) persisted to JSONL and retrievable via authenticated `GET /api/operator/a2a/receipts`.
- **Persistent Local Replay-Nonce Window**: Bounded local `node:sqlite` (WAL) store with automatic crash-safe JSONL fallback (`lib/a2a_replay_window_store.mjs`, `npm run test:a2a-replay-window`) blocking both HTTP ingress and inner envelope replays across daemon restarts without writing plaintext nonces to disk.

### Deliberate Non-Claims & Next Workbench Priorities
1. **Live Desktop OSS Council Task Dogfooding**: Run real domain-neutral OSS diffs, bugfixes, and security audits through the local desktop OSS council setup (keeping vertical domain repos such as `Pharmacy-Fiduciary-Commons` decoupled as optional downstream workloads).
2. **Deferred Until Needed**:
   - **Persistent Un-Dispatched Mailbox Queue/DLQ**: Currently un-dispatched `A2AMailboxQueue` items remain in memory while HITL checkpoints, outbound signed receipts, and replay nonces persist durably across restarts.
   - Cross-network peer discovery, distributed cross-host replay caches, and hosted multi-tenant A2A federation remain intentionally out of scope until single-operator desktop workflows demand them.
