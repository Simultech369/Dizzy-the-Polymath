/**
 * Explicit Workflow Registry & Finite State Machine Guards (Phase 0.5).
 *
 * Enforces the repository-wide rule:
 *   Every multi-step workflow must declare named states, explicit allowed transitions,
 *   clear operator/developer next steps, and deterministic rejection of illegal jumps.
 *
 * Primary executable state machines:
 *   1. human_approval: running -> waiting_for_approval -> approved | rejected -> resumed | cancelled
 *   2. streaming:      open -> streaming -> stalled -> completed | aborted
 *   3. dashboard_load: booting -> checking_session -> loading_data -> ready | degraded_offline | auth_required
 *
 * Also exports WORKFLOW_CATALOG enumerating every multi-stage workflow in Dizzy + CouncilEngine.
 */

import crypto from "node:crypto";

export const WORKFLOW_TRANSITION_RECEIPT_SCHEMA = "dizzy.workflow_transition_receipt.v1";

export class IllegalWorkflowTransitionError extends Error {
  constructor({ workflow, fromState, toState, allowedNext = [] }) {
    const allowedText = allowedNext.length > 0 ? allowedNext.join(", ") : "none (terminal state)";
    super(
      `Illegal '${workflow}' state transition: '${fromState}' -> '${toState}'. Allowed next states: [${allowedText}]`
    );
    this.name = "IllegalWorkflowTransitionError";
    this.code = "ILLEGAL_STATE_TRANSITION";
    this.workflow = workflow;
    this.fromState = fromState;
    this.toState = toState;
    this.allowedNext = allowedNext;
  }
}

function stableJson(value, depth = 0, seen = new WeakSet()) {
  if (depth > 24) return '"[MAX_DEPTH]"';
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value !== "object") return JSON.stringify(value);
  if (seen.has(value)) return '"[CIRCULAR]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableJson(item, depth + 1, seen)).join(",")}]`;
    }
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key], depth + 1, seen)}`)
      .join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

export function sha256HexLower(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

export const HUMAN_APPROVAL_STATES = Object.freeze({
  RUNNING: "running",
  WAITING_FOR_APPROVAL: "waiting_for_approval",
  APPROVED: "approved",
  REJECTED: "rejected",
  RESUMED: "resumed",
  CANCELLED: "cancelled",
});

export const HUMAN_APPROVAL_TRANSITIONS = Object.freeze({
  running: Object.freeze(["waiting_for_approval", "cancelled"]),
  waiting_for_approval: Object.freeze(["approved", "rejected", "cancelled"]),
  approved: Object.freeze(["resumed", "cancelled"]),
  rejected: Object.freeze(["cancelled"]),
  resumed: Object.freeze([]),
  cancelled: Object.freeze([]),
});

export const HUMAN_APPROVAL_NEXT_STEPS = Object.freeze({
  running: "Save step progress or pause at a sensitive boundary (waiting_for_approval), or cancel.",
  waiting_for_approval: "Operator must review checkpoint in Operator Inbox and approve or reject (or cancel).",
  approved: "Caller/worker may verify resume_token, restore saved progress, and transition to resumed (or cancel).",
  rejected: "Execution blocked by operator rejection. Record failure or transition to cancelled; never resume.",
  resumed: "Terminal approval handoff complete; resumed execution proceeds from saved checkpoint.",
  cancelled: "Terminal cancelled state; no further transitions permitted.",
});

export const STREAMING_STATES = Object.freeze({
  OPEN: "open",
  STREAMING: "streaming",
  STALLED: "stalled",
  COMPLETED: "completed",
  ABORTED: "aborted",
});

export const STREAMING_TRANSITIONS = Object.freeze({
  open: Object.freeze(["streaming", "stalled", "completed", "aborted"]),
  streaming: Object.freeze(["streaming", "stalled", "completed", "aborted"]),
  stalled: Object.freeze(["streaming", "completed", "aborted"]),
  completed: Object.freeze([]),
  aborted: Object.freeze([]),
});

export const STREAMING_NEXT_STEPS = Object.freeze({
  open: "Emit first SSE frame (streaming), complete empty response, mark stalled, or abort on disconnect.",
  streaming: "Continue emitting frames, mark stalled if ITL exceeds stallThresholdMs, complete, or abort.",
  stalled: "Recover to streaming if upstream emits before stallAbortMs, complete, or abort on stall timeout.",
  completed: "Terminal completed stream; emit hash-bound stream receipt only.",
  aborted: "Terminal aborted stream; propagate AbortController to upstream provider and seal receipt.",
});

export const DASHBOARD_LOAD_STATES = Object.freeze({
  BOOTING: "booting",
  CHECKING_SESSION: "checking_session",
  LOADING_DATA: "loading_data",
  READY: "ready",
  DEGRADED_OFFLINE: "degraded_offline",
  AUTH_REQUIRED: "auth_required",
});

export const DASHBOARD_LOAD_TRANSITIONS = Object.freeze({
  booting: Object.freeze(["checking_session", "loading_data", "degraded_offline"]),
  checking_session: Object.freeze(["loading_data", "auth_required", "degraded_offline"]),
  loading_data: Object.freeze(["ready", "degraded_offline", "auth_required"]),
  ready: Object.freeze(["loading_data", "degraded_offline", "auth_required"]),
  degraded_offline: Object.freeze(["checking_session", "loading_data", "ready"]),
  auth_required: Object.freeze(["checking_session", "loading_data"]),
});

export const EXPORT_VERIFY_STATES = Object.freeze({
  DRAFT: "draft",
  EXPORTED: "exported",
  VERIFIED: "verified",
  VERIFICATION_FAILED: "verification_failed",
  REVOKED: "revoked",
});

export const EXPORT_VERIFY_TRANSITIONS = Object.freeze({
  draft: Object.freeze(["exported", "revoked"]),
  exported: Object.freeze(["verified", "verification_failed", "revoked"]),
  verified: Object.freeze(["revoked"]),
  verification_failed: Object.freeze(["exported", "revoked"]),
  revoked: Object.freeze([]),
});

export const EXPORT_VERIFY_NEXT_STEPS = Object.freeze({
  draft: "Serialize redacted snapshot and seal SHA-256 export digest (exported), or revoke.",
  exported: "Verify digest/signature into verified or record verification_failed, or revoke.",
  verified: "Export integrity verified. Only explicit revocation (revoked) is permitted.",
  verification_failed: "Digest or signature verification failed. Re-export clean snapshot or revoke.",
  revoked: "Terminal revoked export; no further verification or reuse permitted.",
});

export const POLICY_CONTAINMENT_STATES = Object.freeze({
  NORMAL: "normal",
  CONTAINED: "contained",
  RESOLVED: "resolved",
});

export const POLICY_CONTAINMENT_TRANSITIONS = Object.freeze({
  normal: Object.freeze(["contained"]),
  contained: Object.freeze(["resolved"]),
  resolved: Object.freeze(["normal", "contained"]),
});

export const POLICY_CONTAINMENT_NEXT_STEPS = Object.freeze({
  normal: "Routine policy posture; enter contained state if anomaly z-score exceeds threshold.",
  contained: "Durable writes suspended / bridges vetoed; operator must supply explicit resolution reason (resolved).",
  resolved: "Containment manually resolved by operator; return to normal monitoring or re-enter contained on new anomaly.",
});

export const CONSENSUS_REHEARSAL_STATES = Object.freeze({
  AWAITING_OPERATOR: "awaiting_operator",
  CONSENSUS_REACHED: "consensus_reached",
  VETOED: "vetoed",
});

export const CONSENSUS_REHEARSAL_TRANSITIONS = Object.freeze({
  awaiting_operator: Object.freeze(["consensus_reached", "vetoed", "awaiting_operator"]),
  consensus_reached: Object.freeze(["vetoed", "awaiting_operator"]),
  vetoed: Object.freeze(["awaiting_operator"]),
});

export const CONSENSUS_REHEARSAL_NEXT_STEPS = Object.freeze({
  awaiting_operator: "Operator may record simulated sign-off (consensus_reached), veto (vetoed), or reset proposal.",
  consensus_reached: "Rehearsal consensus recorded; operator may still veto or initialize a new proposal (awaiting_operator).",
  vetoed: "Proposal vetoed; initialize a new proposal (awaiting_operator) before signing off again.",
});

export const CONSISTENCY_BOUNDARY_STATES = Object.freeze({
  SYNTHETIC_REHEARSAL: "SYNTHETIC_REHEARSAL",
  LOCAL_RECEIPT_VERIFIED: "LOCAL_RECEIPT_VERIFIED",
  GLOBAL_CONSENSUS_FINALIZED: "GLOBAL_CONSENSUS_FINALIZED",
});

export const CONSISTENCY_BOUNDARY_TRANSITIONS = Object.freeze({
  SYNTHETIC_REHEARSAL: Object.freeze(["SYNTHETIC_REHEARSAL", "LOCAL_RECEIPT_VERIFIED"]),
  LOCAL_RECEIPT_VERIFIED: Object.freeze(["LOCAL_RECEIPT_VERIFIED", "GLOBAL_CONSENSUS_FINALIZED", "SYNTHETIC_REHEARSAL"]),
  GLOBAL_CONSENSUS_FINALIZED: Object.freeze(["GLOBAL_CONSENSUS_FINALIZED", "LOCAL_RECEIPT_VERIFIED", "SYNTHETIC_REHEARSAL"]),
});

export const CONSISTENCY_BOUNDARY_NEXT_STEPS = Object.freeze({
  SYNTHETIC_REHEARSAL: "Collect VERIFIED_PASSED 64-char SHA-256 local evidence before promoting to LOCAL_RECEIPT_VERIFIED (leapfrogging to GLOBAL_CONSENSUS_FINALIZED is forbidden).",
  LOCAL_RECEIPT_VERIFIED: "Bounded local authority active; attach settlement proof and dual-control approval (or inbound settlement proof) to finalize, or demote with downgrade_reason.",
  GLOBAL_CONSENSUS_FINALIZED: "Finalized settlement state; demote explicitly with downgrade_reason if a circuit breaker trips.",
});

export const CLIENT_CONTINUITY_STATES = Object.freeze({
  CLEAN_START: "clean_start",
  REUSED_SCOPED_CONTEXT: "reused_scoped_context",
  EXPORTED: "exported",
  PRUNED_EXPIRED: "pruned_expired",
  DELETED_BY_OPERATOR: "deleted_by_operator",
});

export const CLIENT_CONTINUITY_TRANSITIONS = Object.freeze({
  clean_start: Object.freeze(["clean_start", "reused_scoped_context", "exported", "pruned_expired", "deleted_by_operator"]),
  reused_scoped_context: Object.freeze(["reused_scoped_context", "clean_start", "exported", "pruned_expired", "deleted_by_operator"]),
  exported: Object.freeze(["reused_scoped_context", "clean_start", "exported", "pruned_expired", "deleted_by_operator"]),
  pruned_expired: Object.freeze([]),
  deleted_by_operator: Object.freeze([]),
});

export const CLIENT_CONTINUITY_NEXT_STEPS = Object.freeze({
  clean_start: "Start fresh without prior transcript bleed; transition to reused_scoped_context on valid multi-turn client reuse, export, prune, or delete.",
  reused_scoped_context: "Scoped conversation continuity active within trust zone and inactivity TTL; may export, reset to clean_start, prune on expiry, or delete.",
  exported: "Redacted continuity snapshot exported; conversation remains governed by inactivity TTL and operator delete controls.",
  pruned_expired: "Terminal pruned state; expired continuity transcript and history rows removed.",
  deleted_by_operator: "Terminal operator-deleted state; continuity transcript and history rows removed.",
});

/**
 * Complete inventory of staged workflows across Dizzy (control plane) and CouncilEngine (offline verifier).
 */
export const WORKFLOW_CATALOG = Object.freeze([
  {
    id: "human_approval",
    owner: "dizzy+council",
    module: "lib/hitl_approval_gateway.mjs, CouncilEngine/human_approval.py",
    states: ["running", "waiting_for_approval", "approved", "rejected", "resumed", "cancelled"],
    persistence: "runtime/hitl/runs.jsonl + runtime/hitl/checkpoints.jsonl + runtime/hitl/audit_log.jsonl",
    test_command: "npm run test:workflow-states && npm run test:hitl-gateway",
    summary: "Pauses sensitive actions for human dual-control approval with crash-safe progress snapshots and single-use resume.",
  },
  {
    id: "streaming_response",
    owner: "dizzy",
    module: "lib/sse_stream.mjs, agent_server.mjs",
    states: ["open", "streaming", "stalled", "completed", "aborted"],
    persistence: "dizzy.stream_receipt.v1 JSONL receipts",
    test_command: "npm run test:streaming-response && npm run test:workflow-states",
    summary: "Tracks SSE response lifecycle, inter-token latency stalls, backpressure, and upstream abort propagation.",
  },
  {
    id: "statem_runbook",
    owner: "dizzy+council",
    module: "lib/statem_runbook_bridge.mjs, lib/statem_checkpoint.mjs, CouncilEngine/statem_runbook_bridge.py",
    states: ["plan", "execute", "verify", "handoff"],
    persistence: "runtime/checkpoints/statem.jsonl",
    test_command: "npm run test:statem-runbook",
    summary: "Four-phase deterministic runbook FSM requiring passing verification barriers before handoff.",
  },
  {
    id: "cognitive_memory_lifecycle",
    owner: "dizzy",
    module: "lib/cognitive_memory_engine.mjs, lib/memory_wiki_adapter.mjs",
    states: ["captured", "consolidated", "retrieved", "reconciled", "decayed", "deleted"],
    persistence: "trust-zone partitioned wiki Markdown + memory audit receipts",
    test_command: "npm run test:cognitive-memory && npm run test:memory-wiki",
    summary: "Five-stage bounded memory lifecycle partitioned by trust_zone and sensitivity_tier with explicit deletion records.",
  },
  {
    id: "tool_execution_guardrails",
    owner: "dizzy",
    module: "lib/lifecycle_hooks.mjs, lib/tool_guardrails_middleware.mjs, lib/tools.mjs",
    states: ["session_start", "pre_tool_check", "executing_sandbox", "post_tool_scrub", "completed", "denied"],
    persistence: "PreToolUse/PostToolUse + dizzy.tool_guardrail_receipt.v1",
    test_command: "npm run test:tool-guardrails && npm run test:lifecycle-hooks",
    summary: "Zone capability check, traversal/injection input guard, bounded execution, PII output scrub, and hash receipt.",
  },
  {
    id: "a2a_mailbox_delivery",
    owner: "dizzy",
    module: "lib/a2a_boundary_guard.mjs, lib/a2a_mailbox_bridge.mjs, lib/inter_agent_sanitization_proxy.mjs",
    states: ["signed_ingress", "sanitized_queued", "leased", "acked", "expired_requeued", "dead_letter"],
    persistence: "in-memory/durable mailbox queue + dizzy.a2a_dispatch_receipt.v1",
    test_command: "npm run test:a2a-mailbox && npm run test:a2a-boundary && npm run test:inter-agent-proxy",
    summary: "Verifies Ed25519/HMAC signatures, strips prompt injection across agent boundaries, leases work, and tracks ACKs.",
  },
  {
    id: "model_routing_fallback",
    owner: "dizzy",
    module: "lib/routing_policy.mjs, lib/dispatch.mjs",
    states: ["classified", "budget_checked", "primary_attempt", "fallback_attempt", "local_or_cache_degraded", "hitl_approval_required", "failed_closed"],
    persistence: "dizzy.routing_delta_receipt.v1",
    test_command: "npm run test:routing-policy && npm run test:physical-budget-routing",
    summary: "Routes deterministic math/logic to T0 code/Council and NL to bounded model tiers with ordered fallback.",
  },
  {
    id: "context_assembly_budget",
    owner: "dizzy",
    module: "lib/context_assembler.mjs, lib/context_packer.mjs",
    states: ["zone_scoped", "sources_admitted", "scored_deduped", "packed", "truncated_with_receipt", "failed_safe_overflow"],
    persistence: "dizzy.context_assembler.v2 provenance receipt",
    test_command: "npm run test:context-packer",
    summary: "Packs MUST_INCLUDE / OPTIONAL_EVIDENCE / FORBIDDEN slots within zone byte budgets; fails safe if context overflows.",
  },
  {
    id: "pii_safe_external_inference",
    owner: "dizzy",
    module: "lib/pii_safe_inference_proxy.mjs, lib/dispatch.mjs",
    states: ["raw_input", "egress_zone_checked", "masked_placeholders", "hosted_call", "rehydrated", "blocked_private_leak"],
    persistence: "dizzy.pii_proxy_receipt.v1",
    test_command: "npm run test:pii-proxy",
    summary: "Replaces PII with stable surrogates before hosted calls, blocks private-zone exfiltration, and restores locally.",
  },
  {
    id: "external_event_triggers",
    owner: "dizzy",
    module: "lib/event_trigger_router.mjs, worker.mjs",
    states: ["event_received", "code_filtered", "subscribed_worker_routed", "model_triaged", "dropped_noise"],
    persistence: "dizzy.event_trigger_receipt.v1",
    test_command: "npm run test:event-triggers",
    summary: "Runs cheap deterministic code filters on structured events first and routes follow-ups to subscribed task owners.",
  },
  {
    id: "worker_job_queue",
    owner: "dizzy",
    module: "lib/queue.mjs, worker.mjs",
    states: ["queued", "running", "succeeded", "retry_scheduled", "dead"],
    persistence: "Redis/local queue + runtime/dlq/*.jsonl",
    test_command: "npm test",
    summary: "Background worker execution with READ-only exponential backoff retries (1s/4s/16s) and dead-letter receipts.",
  },
  {
    id: "consistency_boundary_promotion",
    owner: "dizzy+council",
    module: "lib/consistency_boundary.mjs",
    states: ["SYNTHETIC_REHEARSAL", "LOCAL_RECEIPT_VERIFIED", "GLOBAL_CONSENSUS_FINALIZED"],
    persistence: "dizzy.trajectory_contract_receipt.v1",
    test_command: "npm run test:consistency-boundary",
    summary: "Prevents leapfrogging from dry-run rehearsal to finalized authority without local receipts and human sign-off.",
  },
  {
    id: "council_verification_bridge",
    owner: "dizzy+council",
    module: "lib/node_python_council_bridge_contract.mjs, CouncilEngine/council_api_server.py",
    states: ["queued", "verifying", "waiting_for_approval", "approved", "rejected", "blocked"],
    persistence: "dizzy.node_python_council_bridge_contract.v1 + CouncilEngine receipts",
    test_command: "npm run test:node-python-bridge-contract && npm run test:dizzy-council-contract",
    summary: "Offline Council verification job lifecycle reporting promotion blockers and shared HITL approval states.",
  },
  {
    id: "client_continuity_retention",
    owner: "dizzy",
    module: "lib/client_continuity.mjs",
    states: ["clean_start", "reused_scoped_context", "exported", "pruned_expired", "deleted_by_operator"],
    persistence: "runtime/continuity/*.json + audit receipts",
    test_command: "npm test",
    summary: "Controls when multi-turn chats may reuse context vs must start clean by trust zone and inactivity TTL.",
  },
  {
    id: "export_verify",
    owner: "dizzy",
    module: "lib/workflow_state_machines.mjs, lib/client_continuity.mjs, lib/consistency_boundary.mjs",
    states: ["draft", "exported", "verified", "verification_failed", "revoked"],
    persistence: "dizzy.workflow_transition_receipt.v1",
    test_command: "npm run test:workflow-states",
    summary: "Separates staging exports from checksum/signature-verified snapshots and terminal revocations.",
  },
  {
    id: "policy_containment",
    owner: "dizzy",
    module: "lib/active_policy_engine.mjs",
    states: ["normal", "contained", "resolved"],
    persistence: "runtime/active_policy_state.json",
    test_command: "npm run test:workflow-states && npm run check:active-policy",
    summary: "Explicit containment lifecycle replacing raw boolean flags for anomaly-triggered write suspension and bridge vetoes.",
  },
  {
    id: "consensus_rehearsal",
    owner: "dizzy",
    module: "lib/consensus.mjs",
    states: ["awaiting_operator", "consensus_reached", "vetoed"],
    persistence: "runtime/consensus_state.json",
    test_command: "npm run test:workflow-states && npm run check:safety",
    summary: "Explicit local rehearsal proposal lifecycle forbidding direct vetoed -> consensus_reached jumps without re-initializing a proposal.",
  },
  {
    id: "dashboard_ui_lifecycle",
    owner: "dizzy",
    module: "dashboard/index.html, dashboard/dashboard.js",
    states: ["booting", "checking_session", "loading_data", "ready", "degraded_offline", "auth_required"],
    persistence: "localStorage UI preferences + server session cookie",
    test_command: "npm run test:dashboard-public-surface && npm run test:dashboard-safety",
    summary: "Non-blocking operator UI startup, settings persistence across updates, and explicit offline/degraded banners.",
  },
]);

export function validateWorkflowTransition(transitionTable, workflowName, fromState, toState) {
  const normalizedFrom = String(fromState ?? "").trim();
  const normalizedTo = String(toState ?? "").trim();

  if (!Object.prototype.hasOwnProperty.call(transitionTable, normalizedFrom)) {
    throw new IllegalWorkflowTransitionError({
      workflow: workflowName,
      fromState: normalizedFrom,
      toState: normalizedTo,
      allowedNext: [],
    });
  }

  const allowedNext = transitionTable[normalizedFrom] || [];
  if (!allowedNext.includes(normalizedTo)) {
    throw new IllegalWorkflowTransitionError({
      workflow: workflowName,
      fromState: normalizedFrom,
      toState: normalizedTo,
      allowedNext,
    });
  }

  return {
    ok: true,
    workflow: workflowName,
    from_state: normalizedFrom,
    to_state: normalizedTo,
    allowed_next: transitionTable[normalizedTo] || [],
  };
}

/**
 * Reusable explicit finite state machine with transition history and hash-backed receipts.
 */
export class FiniteWorkflowMachine {
  constructor({
    workflowName,
    initialState,
    transitions,
    nextSteps = {},
    runId = null,
    now = () => new Date(),
  }) {
    if (!workflowName || typeof workflowName !== "string") {
      throw new Error("workflowName is required");
    }
    if (!transitions || !Object.prototype.hasOwnProperty.call(transitions, initialState)) {
      throw new Error(`Invalid initialState '${initialState}' for workflow '${workflowName}'`);
    }
    this.workflowName = workflowName;
    this.transitions = transitions;
    this.nextSteps = nextSteps;
    this.state = initialState;
    this.runId = runId || `${workflowName}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    this.now = now;
    this.history = [];
  }

  getAllowedNextStates() {
    return [...(this.transitions[this.state] || [])];
  }

  getNextStepGuidance() {
    return this.nextSteps[this.state] || "";
  }

  isTerminal() {
    return this.getAllowedNextStates().length === 0;
  }

  canTransitionTo(targetState) {
    return (this.transitions[this.state] || []).includes(String(targetState ?? "").trim());
  }

  transition(targetState, { actor = "system", reason = "", metadata = {}, now = null } = {}) {
    const check = validateWorkflowTransition(this.transitions, this.workflowName, this.state, targetState);
    const tsValue = typeof (now || this.now) === "function" ? (now || this.now)() : (now || this.now);
    const timestamp = tsValue instanceof Date ? tsValue.toISOString() : new Date(tsValue || Date.now()).toISOString();

    const prevReceiptHash = this.history.length > 0
      ? this.history[this.history.length - 1].receipt_sha256
      : "0".repeat(64);

    const record = {
      schema_version: WORKFLOW_TRANSITION_RECEIPT_SCHEMA,
      workflow: this.workflowName,
      run_id: this.runId,
      from_state: check.from_state,
      to_state: check.to_state,
      actor: String(actor || "system"),
      reason: String(reason || ""),
      metadata: metadata && typeof metadata === "object" ? { ...metadata } : {},
      allowed_next_states: [...check.allowed_next],
      next_step: this.nextSteps[check.to_state] || "",
      prev_receipt_sha256: prevReceiptHash,
      timestamp,
    };
    record.receipt_sha256 = sha256HexLower(stableJson(record));

    this.state = check.to_state;
    this.history.push(record);
    return record;
  }

  toSnapshot() {
    return {
      workflow: this.workflowName,
      run_id: this.runId,
      state: this.state,
      allowed_next_states: this.getAllowedNextStates(),
      next_step: this.getNextStepGuidance(),
      is_terminal: this.isTerminal(),
      history: [...this.history],
    };
  }

  static fromSnapshot(snapshot, { transitions, nextSteps = {}, now = () => new Date() }) {
    if (!snapshot || typeof snapshot !== "object") {
      throw new Error("Invalid workflow snapshot");
    }
    const machine = new FiniteWorkflowMachine({
      workflowName: snapshot.workflow,
      initialState: snapshot.state,
      transitions,
      nextSteps,
      runId: snapshot.run_id,
      now,
    });
    machine.history = Array.isArray(snapshot.history) ? [...snapshot.history] : [];
    return machine;
  }
}

export function createHumanApprovalStateMachine({
  runId = null,
  initialState = HUMAN_APPROVAL_STATES.RUNNING,
  now = () => new Date(),
} = {}) {
  return new FiniteWorkflowMachine({
    workflowName: "human_approval",
    initialState,
    transitions: HUMAN_APPROVAL_TRANSITIONS,
    nextSteps: HUMAN_APPROVAL_NEXT_STEPS,
    runId,
    now,
  });
}

export function createStreamStateMachine({
  streamId = null,
  initialState = STREAMING_STATES.OPEN,
  now = () => new Date(),
} = {}) {
  return new FiniteWorkflowMachine({
    workflowName: "streaming",
    initialState,
    transitions: STREAMING_TRANSITIONS,
    nextSteps: STREAMING_NEXT_STEPS,
    runId: streamId,
    now,
  });
}

export function createExportVerifyStateMachine({
  exportId = null,
  initialState = EXPORT_VERIFY_STATES.DRAFT,
  now = () => new Date(),
} = {}) {
  return new FiniteWorkflowMachine({
    workflowName: "export_verify",
    initialState,
    transitions: EXPORT_VERIFY_TRANSITIONS,
    nextSteps: EXPORT_VERIFY_NEXT_STEPS,
    runId: exportId,
    now,
  });
}

export function createPolicyContainmentStateMachine({
  policyId = null,
  initialState = POLICY_CONTAINMENT_STATES.NORMAL,
  now = () => new Date(),
} = {}) {
  return new FiniteWorkflowMachine({
    workflowName: "policy_containment",
    initialState,
    transitions: POLICY_CONTAINMENT_TRANSITIONS,
    nextSteps: POLICY_CONTAINMENT_NEXT_STEPS,
    runId: policyId,
    now,
  });
}

export function createConsensusRehearsalStateMachine({
  proposalId = null,
  initialState = CONSENSUS_REHEARSAL_STATES.AWAITING_OPERATOR,
  now = () => new Date(),
} = {}) {
  return new FiniteWorkflowMachine({
    workflowName: "consensus_rehearsal",
    initialState,
    transitions: CONSENSUS_REHEARSAL_TRANSITIONS,
    nextSteps: CONSENSUS_REHEARSAL_NEXT_STEPS,
    runId: proposalId,
    now,
  });
}

export function createConsistencyBoundaryStateMachine({
  claimId = null,
  initialState = CONSISTENCY_BOUNDARY_STATES.SYNTHETIC_REHEARSAL,
  now = () => new Date(),
} = {}) {
  return new FiniteWorkflowMachine({
    workflowName: "consistency_boundary_promotion",
    initialState,
    transitions: CONSISTENCY_BOUNDARY_TRANSITIONS,
    nextSteps: CONSISTENCY_BOUNDARY_NEXT_STEPS,
    runId: claimId,
    now,
  });
}

export function createClientContinuityStateMachine({
  conversationKey = null,
  initialState = CLIENT_CONTINUITY_STATES.CLEAN_START,
  now = () => new Date(),
} = {}) {
  return new FiniteWorkflowMachine({
    workflowName: "client_continuity_retention",
    initialState,
    transitions: CLIENT_CONTINUITY_TRANSITIONS,
    nextSteps: CLIENT_CONTINUITY_NEXT_STEPS,
    runId: conversationKey,
    now,
  });
}
