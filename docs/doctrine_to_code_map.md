# Doctrine to Code Map

Purpose: connect every governing Dizzy claim to its exact status vocabulary label, runtime vs. offline surface tier, primary module or route, and deterministic verification command.

Every entry in the **Live Runtime Enforced** table is mechanically checked by `npm run check:docs` and `npm run check:council` (Layer 2) to verify that listed modules are reachable from `agent_server.mjs` or `worker.mjs`, listed HTTP routes are mounted, and listed `npm run` scripts exist in `package.json`.

---

## 1. Live Runtime Enforced (`runtime-enforced (live)`)

These invariants execute on live requests inside `agent_server.mjs`, `worker.mjs`, and their imported `lib/*.mjs` runtime graph.

| Claim / Control-Plane Invariant | Status | Live Modules & Mounted Routes | Verification Command |
| :--- | :--- | :--- | :--- |
| Loopback-first auth, proxy header mistrust, browser origin guard, and bounded rate/token ingress | `runtime-enforced (live)` | `agent_server.mjs`, `lib/ingress_gateway.mjs`, `lib/runtime_config.mjs`, `/health`, `/prompt`, `/governance` | `npm run test:ingress-gateway` |
| Mass-assignment rejection, prototype-pollution block, and SQLite/JSONL restart-durable `Idempotency-Key` replay | `runtime-enforced (live)` | `lib/mutate_guard.mjs`, `agent_server.mjs`, `lib/dashboard.mjs`, `/api/operator/inbox/resolve`, `/agent/execute`, `/agent/execute/stream` | `npm run test:mutate-guard` |
| Explicit workflow finite-state machines rejecting illegal jumps with `409 ILLEGAL_STATE_TRANSITION` | `runtime-enforced (live)` | `lib/workflow_state_machines.mjs`, `lib/hitl_approval_gateway.mjs`, `lib/active_policy_engine.mjs`, `lib/consensus.mjs`, `lib/consistency_boundary.mjs`, `/api/operator/resolve-containment` | `npm run test:workflow-states` |
| Crash-resumable HITL checkpoints, single-use resume tokens, and unified Operator Inbox | `runtime-enforced (live)` | `lib/hitl_approval_gateway.mjs`, `lib/operator_inbox.mjs`, `/api/operator/inbox`, `/api/operator/inbox/resolve` | `npm run test:hitl-gateway` |
| Signed A2A ingress (HMAC-SHA256 / Ed25519), persistent replay-nonce window, mailbox sanitization, and Council HITL handoff | `runtime-enforced (live)` | `lib/a2a_boundary_guard.mjs`, `lib/a2a_replay_window_store.mjs`, `lib/a2a_mailbox_bridge.mjs`, `lib/a2a_council_live_bridge.mjs`, `/api/a2a/incoming`, `/api/operator/a2a/dispatch-next`, `/api/operator/a2a/receipts` | `npm run test:a2a-council-live-hitl` |
| Trust-zone context assembly under byte budgets, poison scanning, and chunk-grounded provenance | `runtime-enforced (live)` | `lib/dispatch.mjs`, `lib/context_assembler.mjs`, `lib/context_packer.mjs`, `lib/citation_grounding_verifier.mjs`, `/dispatch/incoming` | `npm run test:memory-expiry-sieve` |
| Zone-partitioned cognitive memory TTL ceilings and two-step operator memory decay preview/commit | `runtime-enforced (live)` | `lib/cognitive_memory_engine.mjs`, `lib/memory_hygiene_scanner.mjs`, `/api/dashboard-data`, `/api/operator/memory-decay` | `npm run test:cognitive-memory` |
| Scoped `paid_public` client continuity retention, SHA-256 export verification, and permanent digest revocation ledger | `runtime-enforced (live)` | `lib/client_continuity.mjs`, `lib/dashboard.mjs`, `/api/operator-continuity`, `/api/operator-continuity/export`, `/api/operator-continuity/verify`, `/api/operator-continuity/revoke-export`, `/api/operator-continuity/delete` | `npm run check:safety` |
| Hosted-call PII surrogate masking and `private_self` cloud-egress block | `runtime-enforced (live)` | `lib/pii_safe_inference_proxy.mjs`, `lib/dispatch.mjs`, `lib/routing_policy.mjs` | `npm run test:pii-proxy` |
| Local Ollama SHA-256 manifest digest pinning and static GGUF/safetensors format check (weight integrity evidence, not backdoor proof) | `runtime-enforced (live)` | `lib/ollama_weight_integrity.mjs`, `lib/openai_compat_client.mjs`, `lib/review_model_runner.mjs`, `/api/operator/local-review` | `npm run test:ollama-weight-integrity` |
| Exact `BigInt` micro-USD spend reservations, rolling hourly/session kill-switch, and runaway loop containment | `runtime-enforced (live)` | `lib/cost_kill_switch.mjs`, `lib/runaway_execution_watchdog.mjs`, `/api/operator/budget-status`, `/api/operator/budget-reset`, `/api/operator/watchdog-check` | `npm run test:cost-kill-switch` |
| Live tool sandbox trust-zone allowlists, redirect-safe private-IP SSRF blocking, and input/output schema validation | `runtime-enforced (live)` | `lib/tool_guardrails_middleware.mjs`, `lib/tool_call_evaluator.mjs`, `lib/tools.mjs`, `lib/queue.mjs`, `worker.mjs` | `npm run test:tool-guardrails` |
| Structured external event triggers (deterministic code filters first + task/thread subscriptions) | `runtime-enforced (live)` | `lib/event_trigger_router.mjs`, `/api/events/trigger`, `/api/operator/subscriptions` | `npm run test:event-triggers` |
| SSE streaming state machine, inter-token stall detection, backpressure receipts, and upstream abort propagation | `runtime-enforced (live)` | `lib/sse_stream.mjs`, `agent_server.mjs`, `/agent/execute/stream` | `npm run test:streaming-response` |
| Unified hash-linked SHA-256 audit ledger, correlation replay, and time-travel trajectory fork/divergence comparison | `runtime-enforced (live)` | `lib/unified_audit_ledger.mjs`, `lib/trajectory_replay_debugger.mjs`, `/api/operator/audit-replay`, `/api/operator/trajectory-replay`, `/api/operator/trajectory-replay/compare` | `npm run test:trajectory-debugger` |
| Calm local Operator Dashboard with `prefers-reduced-motion` instant swaps, `>400ms` honest pending announcements, and tabular numeric columns | `runtime-enforced (live)` | `lib/dashboard.mjs`, `dashboard/index.html`, `dashboard/dashboard.js`, `/dashboard` | `npm run test:dashboard-public-surface` |

---

## 2. Offline Verification Harnesses & Publishable SDK (`runtime-enforced (offline_gate)`)

These modules are deterministic CLI/CI verification engines, rehearsal bridges, or standalone SDK packages. They are verified in CI and local checks, not mounted as ambient chat authority.

| Surface | Status | Modules / Paths | Verification Command |
| :--- | :--- | :--- | :--- |
| 3-layer OSS Model Council syntax, governance, and subprocess execution audit | `runtime-enforced (offline_gate)` | `scripts/oss_council_audit.mjs` | `npm run check:council` |
| Cross-repo Dizzy <-> CouncilEngine approval contract & offline verification runner | `runtime-enforced (offline_gate)` | `lib/node_python_council_bridge_contract.mjs` | `npm run test:dizzy-council-contract` |
| Path-jailed Markdown wiki storage adapter (invoked by memory evaluation & offline workflows) | `runtime-enforced (offline_gate)` | `lib/memory_wiki_adapter.mjs` | `npm run test:memory-wiki` |
| Offline receipt trace viewer, shadow route comparator, and 4-phase StateM runbook bridge | `runtime-enforced (offline_gate)` | `lib/receipt_trace_viewer.mjs`, `lib/shadow_routing_comparator.mjs`, `lib/statem_runbook_bridge.mjs` | `npm run test:trace-replay` |
| Skill & dependency supply-chain Trojan-Source / lockfile integrity / Node `>=20.19.0` drift gates | `runtime-enforced (offline_gate)` | `lib/supply_chain_guard.mjs`, `scripts/dependency_api_drift_check.mjs` | `npm run check:dependencies` |
| Multi-turn jailbreak, fuzzing, and boundary chaos regression suite | `runtime-enforced (offline_gate)` | `scripts/automated_attack_suite.mjs`, `scripts/fuzzing_and_injection_tests.mjs` | `npm run test:attack-suite` |
| Standalone zero-dependency npm SDK (`@simultech369/dizzy-control-plane`, TOCTOU-free x402 v2 spend guard) | `runtime-enforced (offline_gate)` | `packages/dizzy-control-plane/src/index.mjs`, `packages/dizzy-control-plane/src/x402_guard.mjs` | `npm run maintain` |

---

## 3. Experimental Local Sidecars (`runtime-enforced (experimental_sidecar)`)

Retained behind explicit non-authoritative boundaries; fallback or removal does not corrupt canonical state.

| Sidecar | Status | Module | Verification Command |
| :--- | :--- | :--- | :--- |
| Zone-keyed SQLite structural query cache for `/api/dashboard-query` | `runtime-enforced (experimental_sidecar)` | `lib/structural_query_cache.mjs` | `npm run test:structural-query-cache` |
| Optional `node:sqlite` local operational sidecar prototype | `runtime-enforced (experimental_sidecar)` | `lib/sqlite_operational_store.mjs` | `npm run check:safety` |

---

## 4. Constitutional, Operator Overlay, Planning, Provenance & Deprecated

| Category | Status | Canonical Files | Check / Boundary Rule |
| :--- | :--- | :--- | :--- |
| Live prompt-pack behavioral core & identity | `constitutional` | `CONSTITUTIONAL_KERNEL.md`, `CONSTITUTION.md`, `IDENTITY.md`, `PROMPT_CORE.md`, `TOOLS.md`, `identity/personas/SOUL.md`, `identity/personas/USER.md` | Checked by `npm run check:prompt` and `/prompt` |
| Public truth vocabulary & positioning boundaries | `constitutional` | `docs/public_truth_language.md`, `docs/positioning_and_doctrine.md`, `INTERACTION_NORMS.md` | Checked by `npm run test:public-view-readiness` |
| Local startup, incident triage, backup/restore, and Council promotion gates | `operator overlay` | `QUICKSTART.md`, `RUNBOOK.md`, `PRODUCTION_READINESS.md`, `docs/a2a_council_hitl_walkthrough.md` | Checked by `npm run check:production` and `npm run test:ops-hardening` |
| Active upgrade proposals & unpromoted architecture candidates | `planning candidate` | `NEXT.md`, `upgrades/active/`, `context-packs/experiments/` | Checked by `npm run check:next` and `npm run check:docs` |
| Clean-room external pattern attribution & third-party license audit | `historical provenance` | `docs/external_pattern_license_audit.md`, `THIRD_PARTY_NOTICES.md`, `EXPERIMENT_RECONCILIATION.md` | Checked by `npm run check:pattern-provenance` |
| Retired root documents and unselectable legacy local seat defaults | `deprecated` | Standalone root heartbeat and governance markdown docs (consolidated into `AGENTS.md` and `INTERACTION_NORMS.md`), `deepseek-r1:7b` default dashboard chat choice (replaced by `lfm3_local` / `qwen_local` / `gemma3_local`) | Enforced absent from live docs by `npm run check:docs` |
