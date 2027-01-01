/**
 * Phase 0.5 Verification Suite: Explicit Workflow State Machines, Crash-Safe Resume,
 * and Illegal Transition Rejection.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  WORKFLOW_CATALOG,
  HUMAN_APPROVAL_STATES,
  STREAMING_STATES,
  EXPORT_VERIFY_STATES,
  POLICY_CONTAINMENT_STATES,
  CONSENSUS_REHEARSAL_STATES,
  CONSISTENCY_BOUNDARY_STATES,
  CLIENT_CONTINUITY_STATES,
  IllegalWorkflowTransitionError,
  createHumanApprovalStateMachine,
  createStreamStateMachine,
  createExportVerifyStateMachine,
  createPolicyContainmentStateMachine,
  createConsensusRehearsalStateMachine,
  createConsistencyBoundaryStateMachine,
  createClientContinuityStateMachine,
} from "../lib/workflow_state_machines.mjs";
import { HitlApprovalGateway } from "../lib/hitl_approval_gateway.mjs";
import { StreamingLatencyTracker } from "../lib/sse_stream.mjs";
import { ActivePolicyEngine } from "../lib/active_policy_engine.mjs";
import {
  deleteClientContinuity,
  evaluateConversationReusePolicy,
  exportClientContinuity,
  revokeClientContinuityExport,
  verifyClientContinuityExport,
} from "../lib/client_continuity.mjs";
import { getConsensusState, signOffOperator, vetoOperator, initializeNewProposal } from "../lib/consensus.mjs";
import { createConsistencyBoundaryMachine, transitionConsistencyState, validateConsistencyTransition } from "../lib/consistency_boundary.mjs";
import { getSeatReviewBudget } from "../lib/model_router.mjs";
import { startServer } from "../agent_server.mjs";

console.log("=== Phase 0.5: Explicit Workflow State Machines & Crash Resume Suite ===");

// 1. Verify Complete Workflow Catalog
console.log("[Test 1] Verifying staged workflow catalog completeness...");
assert.ok(WORKFLOW_CATALOG.length >= 12, "Expected complete staged workflow catalog");
const requiredIds = [
  "human_approval",
  "streaming_response",
  "statem_runbook",
  "cognitive_memory_lifecycle",
  "tool_execution_guardrails",
  "a2a_mailbox_delivery",
  "model_routing_fallback",
  "context_assembly_budget",
  "dashboard_ui_lifecycle",
];
for (const id of requiredIds) {
  const entry = WORKFLOW_CATALOG.find((item) => item.id === id);
  assert.ok(entry, `Missing required workflow '${id}' in WORKFLOW_CATALOG`);
  assert.ok(Array.isArray(entry.states) && entry.states.length >= 3, `Workflow '${id}' must declare named states`);
  assert.ok(entry.test_command, `Workflow '${id}' must declare its verification test command`);
}
console.log(`  [PASS] ${WORKFLOW_CATALOG.length} staged workflows inventoried with named states & test commands.`);

// 2. Human-Approval Crash-Resumable Happy Path + Illegal Jump Failures
console.log("[Test 2] Verifying crash-safe human-approval lifecycle and illegal jump failures...");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-phase05-hitl-"));

try {
  const t0 = new Date("2026-11-25T20:00:00.000Z");
  const secret = "phase05-crash-safe-hitl-secret-32bytes";

  // Instance 1: Start run, save multi-step progress, then pause for human approval
  const gw1 = new HitlApprovalGateway({ ledgerDir: tempDir, secret, now: () => t0 });
  const started = gw1.startRun({
    runId: "run_crash_test_001",
    actionType: "council_promotion_gate",
    actionPayload: { candidate_id: "W-0200", target_env: "local_verified" },
    context: { trust_zone: "private_self" },
    initialProgress: { step_index: 1, step_name: "plan_verified", completed_steps: ["plan"] },
  });
  assert.equal(started.workflow_state, HUMAN_APPROVAL_STATES.RUNNING);

  // Illegal jump check: running -> approved or running -> resumed MUST fail
  assert.throws(
    () => gw1.transitionRunState("run_crash_test_001", HUMAN_APPROVAL_STATES.APPROVED),
    (err) => err instanceof IllegalWorkflowTransitionError && err.code === "ILLEGAL_STATE_TRANSITION"
  );
  assert.throws(
    () => gw1.transitionRunState("run_crash_test_001", HUMAN_APPROVAL_STATES.RESUMED),
    (err) => err instanceof IllegalWorkflowTransitionError && err.code === "ILLEGAL_STATE_TRANSITION"
  );

  // Save step 2 progress before pausing at sensitive boundary
  gw1.saveProgress("run_crash_test_001", {
    step_index: 2,
    step_name: "tests_passed_awaiting_signoff",
    completed_steps: ["plan", "execute", "verify"],
    partial_outputs: { diff_sha256: "abc123def456", suites_passed: 91 },
  });

  const requested = gw1.requestApproval("run_crash_test_001", {
    reason: "Promotion requires human operator approval",
  });
  assert.equal(requested.run.workflow_state, HUMAN_APPROVAL_STATES.WAITING_FOR_APPROVAL);
  const resumeToken = requested.resume_token;

  // Illegal jump check: waiting_for_approval -> resumed MUST fail (cannot skip approval!)
  assert.throws(
    () => gw1.resumeCheckpoint({ resumeToken, runId: "run_crash_test_001" }),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "waiting_for_approval" && err.toState === "resumed"
  );

  // --- SIMULATE PROCESS CRASH #1 (discard gw1, boot fresh gw2 from disk) ---
  const t1 = new Date("2026-11-25T20:05:00.000Z");
  const gw2 = new HitlApprovalGateway({ ledgerDir: tempDir, secret, now: () => t1 });
  const recoverable = gw2.listRecoverableRuns();
  assert.equal(recoverable.length, 1);
  assert.equal(recoverable[0].run_id, "run_crash_test_001");
  assert.equal(recoverable[0].workflow_state, HUMAN_APPROVAL_STATES.WAITING_FOR_APPROVAL);
  assert.equal(recoverable[0].saved_progress.step_index, 2);

  // Operator approves on recovered gateway
  const approved = gw2.resolveCheckpoint({
    resumeToken,
    action: "APPROVE",
    approverId: "operator_josh",
    reason: "Verified council audit receipt",
    now: t1,
  });
  assert.equal(approved.workflow_state, HUMAN_APPROVAL_STATES.APPROVED);

  // Illegal jump check: approved -> rejected MUST fail
  assert.throws(
    () => gw2.resolveCheckpoint({ resumeToken, action: "REJECT", approverId: "rogue", now: t1 }),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "approved" && err.toState === "rejected"
  );

  // --- SIMULATE PROCESS CRASH #2 BEFORE WORKER RESUMES (discard gw2, boot fresh gw3) ---
  const t2 = new Date("2026-11-25T20:06:00.000Z");
  const gw3 = new HitlApprovalGateway({ ledgerDir: tempDir, secret, now: () => t2 });
  const resumed = gw3.resumeCheckpoint({
    resumeToken,
    runId: "run_crash_test_001",
    actorId: "worker_recovered",
    now: t2,
  });

  assert.equal(resumed.ok, true);
  assert.equal(resumed.workflow_state, HUMAN_APPROVAL_STATES.RESUMED);
  assert.equal(resumed.saved_progress.step_index, 2);
  assert.equal(resumed.saved_progress.step_name, "tests_passed_awaiting_signoff");
  assert.deepEqual(resumed.saved_progress.completed_steps, ["plan", "execute", "verify"]);
  assert.equal(resumed.saved_progress.partial_outputs.suites_passed, 91);

  // Illegal jump checks after terminal `resumed`: double-resume and cancel after resume MUST fail
  assert.throws(
    () => gw3.resumeCheckpoint({ resumeToken, runId: "run_crash_test_001", now: t2 }),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "resumed" && err.toState === "resumed"
  );
  assert.throws(
    () => gw3.cancelRun({ runId: "run_crash_test_001", now: t2 }),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "resumed" && err.toState === "cancelled"
  );

  // Rejection -> Cancelled path & illegal rejected -> resumed jump
  const r2 = gw3.startRun({
    runId: "run_reject_test_002",
    actionType: "external_broadcast",
    actionPayload: { target: "public" },
  });
  assert.equal(r2.workflow_state, "running");
  const req2 = gw3.requestApproval("run_reject_test_002");
  const rej2 = gw3.resolveCheckpoint({
    resumeToken: req2.resume_token,
    action: "REJECT",
    approverId: "operator_josh",
    reason: "Blocked external broadcast",
  });
  assert.equal(rej2.workflow_state, HUMAN_APPROVAL_STATES.REJECTED);

  // Illegal jump: rejected -> resumed MUST fail!
  assert.throws(
    () => gw3.resumeCheckpoint({ resumeToken: req2.resume_token, runId: "run_reject_test_002" }),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "rejected" && err.toState === "resumed"
  );

  // Legal transition: rejected -> cancelled succeeds; cancelled -> running fails
  const cancelled = gw3.cancelRun({ runId: "run_reject_test_002", reason: "Cleaned up rejected run" });
  assert.equal(cancelled.workflow_state, HUMAN_APPROVAL_STATES.CANCELLED);
  assert.throws(
    () => gw3.transitionRunState("run_reject_test_002", HUMAN_APPROVAL_STATES.RUNNING),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "cancelled"
  );

  // Verify cancelRun via resumeToken ONLY cancels BOTH checkpoint AND linked run (zero ghost Inbox item)
  const r3 = gw3.startRun({
    runId: "run_cancel_token_only_003",
    actionType: "token_only_cancel",
    actionPayload: { target: "sandbox" },
  });
  const req3 = gw3.requestApproval(r3.run_id);
  gw3.resolveCheckpoint({ resumeToken: req3.resume_token, action: "APPROVE", approverId: "operator_josh" });
  const cancelledByToken = gw3.cancelRun({ resumeToken: req3.resume_token, reason: "Cancelled by token only" });
  assert.equal(cancelledByToken.workflow_state, HUMAN_APPROVAL_STATES.CANCELLED);
  assert.equal(gw3.getRun(r3.run_id).workflow_state, HUMAN_APPROVAL_STATES.CANCELLED, "Linked run must be cancelled when cancelling by resumeToken only");
  assert.equal(gw3.listRecoverableRuns().some((r) => r.run_id === r3.run_id), false, "Cancelled run must not remain as a phantom recoverable run");

  // Verify hash-chained audit log across all 3 crash-recovered gateway instances!
  const auditCheck = gw3.verifyAuditLog();
  assert.equal(auditCheck.valid, true);
  assert.ok(auditCheck.entry_count >= 9);
  console.log("  [PASS] Crash-safe checkpoint/resume and illegal transition rejection verified.");
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

// 3. Streaming State Machine: open -> streaming -> stalled -> completed | aborted
console.log("[Test 3] Verifying explicit streaming state machine and illegal jump failures...");
const tracker = new StreamingLatencyTracker({
  streamId: "stream_test_01",
  stallThresholdMs: 1000,
  stallAbortMs: 5000,
});
assert.equal(tracker.getWorkflowState(), STREAMING_STATES.OPEN);

const f1 = tracker.recordFrame(1000);
assert.equal(f1.workflow_state, STREAMING_STATES.STREAMING);

// Stall detected at +1500ms -> transitions to `stalled`
const f2 = tracker.recordFrame(2500);
assert.equal(f2.stalled, true);
assert.equal(f2.workflow_state, STREAMING_STATES.STALLED);

// Fast frame at +200ms -> recovers `stalled -> streaming`
const f3 = tracker.recordFrame(2700);
assert.equal(f3.stalled, false);
assert.equal(f3.workflow_state, STREAMING_STATES.STREAMING);

// Complete stream -> `completed`
tracker.complete(2800);
assert.equal(tracker.getWorkflowState(), STREAMING_STATES.COMPLETED);

// Illegal jumps after `completed`: cannot emit frames, abort, or reopen!
assert.throws(
  () => tracker.recordFrame(2900),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "completed"
);
assert.throws(
  () => tracker.abort("late_abort", 2950),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "completed" && err.toState === "aborted"
);

const sm = createStreamStateMachine({ streamId: "stream_test_02" });
sm.transition(STREAMING_STATES.STREAMING);
assert.throws(
  () => sm.transition(STREAMING_STATES.OPEN),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "streaming" && err.toState === "open"
);
sm.transition(STREAMING_STATES.ABORTED);
assert.throws(
  () => sm.transition(STREAMING_STATES.COMPLETED),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "aborted" && err.toState === "completed"
);

const hm = createHumanApprovalStateMachine({ runId: "hm_unit_01" });
assert.equal(hm.state, "running");
assert.deepEqual(hm.getAllowedNextStates(), ["waiting_for_approval", "cancelled"]);
console.log("  [PASS] Streaming state machine transitions and illegal jump guards verified.");

// 4. Export/Verify State Machine: draft -> exported -> verified | verification_failed | revoked
console.log("[Test 4] Verifying explicit export_verify state machine and illegal jump failures...");
const evm = createExportVerifyStateMachine({ exportId: "exp_test_01" });
assert.equal(evm.state, EXPORT_VERIFY_STATES.DRAFT);
assert.throws(
  () => evm.transition(EXPORT_VERIFY_STATES.VERIFIED),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "draft" && err.toState === "verified"
);
evm.transition(EXPORT_VERIFY_STATES.EXPORTED, { reason: "snapshot_written" });
evm.transition(EXPORT_VERIFY_STATES.VERIFICATION_FAILED, { reason: "checksum_mismatch" });
assert.throws(
  () => evm.transition(EXPORT_VERIFY_STATES.VERIFIED),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "verification_failed" && err.toState === "verified"
);
evm.transition(EXPORT_VERIFY_STATES.EXPORTED, { reason: "clean_reexport" });
evm.transition(EXPORT_VERIFY_STATES.VERIFIED, { reason: "sha256_verified" });
evm.transition(EXPORT_VERIFY_STATES.REVOKED, { reason: "operator_revoked" });
assert.equal(evm.isTerminal(), true);
assert.throws(
  () => evm.transition(EXPORT_VERIFY_STATES.EXPORTED),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "revoked"
);
console.log("  [PASS] export_verify FSM transitions and illegal jumps verified.");

// 5. Policy Containment State Machine: normal -> contained -> resolved -> normal | contained
console.log("[Test 5] Verifying policy_containment state machine and ActivePolicyEngine integration...");
const pcm = createPolicyContainmentStateMachine({ policyId: "pol_test_01" });
assert.equal(pcm.state, POLICY_CONTAINMENT_STATES.NORMAL);
assert.throws(
  () => pcm.transition(POLICY_CONTAINMENT_STATES.RESOLVED),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "normal" && err.toState === "resolved"
);
pcm.transition(POLICY_CONTAINMENT_STATES.CONTAINED, { reason: "anomaly_spike" });
assert.throws(
  () => pcm.transition(POLICY_CONTAINMENT_STATES.NORMAL),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "contained" && err.toState === "normal"
);
pcm.transition(POLICY_CONTAINMENT_STATES.RESOLVED, { reason: "operator_resolved" });
pcm.transition(POLICY_CONTAINMENT_STATES.NORMAL, { reason: "post_resolution_clean_eval" });

const policyTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-policy-fsm-"));
try {
  const policyEngine = new ActivePolicyEngine({
    configPath: path.join(policyTmpDir, "policy_config.json"),
    statePath: path.join(policyTmpDir, "policy_state.json"),
    ledgerPath: path.join(policyTmpDir, "friction.jsonl"),
    quarantinePath: path.join(policyTmpDir, "quarantine"),
  });
  assert.equal(policyEngine.state.workflow_state, POLICY_CONTAINMENT_STATES.NORMAL);
  assert.equal(policyEngine.state.containment_active, false);

  const baseline = [
    { id: "f1", friction_type: "latency", severity: 1, frequency: "once" },
    { id: "f2", friction_type: "latency", severity: 1, frequency: "once" },
    { id: "f3", friction_type: "latency", severity: 2, frequency: "once" },
    { id: "f4", friction_type: "latency", severity: 1, frequency: "once" },
    { id: "f5", friction_type: "latency", severity: 1, frequency: "once" },
  ];
  const containedState = policyEngine.evaluate({ id: "f6", friction_type: "latency", severity: 5, frequency: "chronic" }, baseline);
  assert.equal(containedState.workflow_state, POLICY_CONTAINMENT_STATES.CONTAINED);
  assert.equal(containedState.containment_active, true);

  policyEngine.resolveContainment("Operator verified transient local CPU load spike.");
  assert.equal(policyEngine.state.workflow_state, POLICY_CONTAINMENT_STATES.RESOLVED);
  assert.equal(policyEngine.state.containment_active, false);

  const backNormal = policyEngine.evaluate({ id: "f7", friction_type: "latency", severity: 1, frequency: "once" }, baseline);
  assert.equal(backNormal.workflow_state, POLICY_CONTAINMENT_STATES.NORMAL);
  assert.equal(backNormal.containment_active, false);

  // Illegal transition: resolving containment when already normal must throw IllegalWorkflowTransitionError
  assert.throws(
    () => policyEngine.resolveContainment("Cannot resolve when already normal"),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "normal" && err.toState === "resolved"
  );

  // Fail-closed on corrupt state file on disk
  fs.writeFileSync(path.join(policyTmpDir, "policy_state.json"), "{corrupt_json", "utf8");
  const corruptReader = new ActivePolicyEngine({
    configPath: path.join(policyTmpDir, "policy_config.json"),
    statePath: path.join(policyTmpDir, "policy_state.json"),
    ledgerPath: path.join(policyTmpDir, "friction.jsonl"),
    quarantinePath: path.join(policyTmpDir, "quarantine"),
  });
  assert.equal(corruptReader.state.workflow_state, POLICY_CONTAINMENT_STATES.CONTAINED, "Corrupt state JSON must fail closed to contained");
  assert.equal(corruptReader.state.containment_active, true);

  // Runtime exportClientContinuity emits explicit export_verify workflow_state & export_sha256
  const exportSnap = exportClientContinuity({
    client_id: "fsm_client",
    service_id: "fsm_service",
    historyPath: path.join(policyTmpDir, "history.jsonl"),
    conversationsDir: path.join(policyTmpDir, "convos"),
  });
  assert.equal(exportSnap.ok, true);
  assert.equal(exportSnap.workflow_state, EXPORT_VERIFY_STATES.EXPORTED);
  assert.match(exportSnap.export_sha256, /^[a-f0-9]{64}$/);
  assert.equal(exportSnap.export_transition_receipt.to_state, EXPORT_VERIFY_STATES.EXPORTED);

  // verifyClientContinuityExport: valid (including key-reordered) -> verified, tampered -> verification_failed, revoked -> fail closed
  const reorderedSnap = Object.fromEntries(Object.entries(exportSnap).reverse());
  const verifiedSnap = verifyClientContinuityExport(reorderedSnap);
  assert.equal(verifiedSnap.ok, true);
  assert.equal(verifiedSnap.verified, true);
  assert.equal(verifiedSnap.workflow_state, EXPORT_VERIFY_STATES.VERIFIED);
  assert.equal(verifiedSnap.verification_receipt.from_state, EXPORT_VERIFY_STATES.EXPORTED);
  assert.equal(verifiedSnap.verification_receipt.to_state, EXPORT_VERIFY_STATES.VERIFIED);

  const tamperedSnap = { ...exportSnap, counts: { history_rows: 999, conversation_rows: 0 } };
  const tamperedRes = verifyClientContinuityExport(tamperedSnap);
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.verified, false);
  assert.equal(tamperedRes.workflow_state, EXPORT_VERIFY_STATES.VERIFICATION_FAILED);
  assert.equal(tamperedRes.error, "EXPORT_DIGEST_MISMATCH");
  assert.equal(tamperedRes.verification_receipt.to_state, EXPORT_VERIFY_STATES.VERIFICATION_FAILED);

  const revokedRes = verifyClientContinuityExport({ ...exportSnap, workflow_state: EXPORT_VERIFY_STATES.REVOKED });
  assert.equal(revokedRes.ok, false);
  assert.equal(revokedRes.workflow_state, EXPORT_VERIFY_STATES.REVOKED);
  assert.equal(revokedRes.error, "EXPORT_REVOKED");

  const draftRes = verifyClientContinuityExport({ ...exportSnap, workflow_state: EXPORT_VERIFY_STATES.DRAFT });
  assert.equal(draftRes.ok, false);
  assert.equal(draftRes.workflow_state, EXPORT_VERIFY_STATES.VERIFICATION_FAILED);
  assert.equal(draftRes.error, "EXPORT_NOT_FINALIZED");

  const protoRes = verifyClientContinuityExport(JSON.parse('{"__proto__":{"admin":true},"schema_version":"dizzy.client_continuity.export.v1"}'));
  assert.equal(protoRes.ok, false);
  assert.equal(protoRes.error, "PROTOTYPE_POLLUTION_REJECTED");

  // Fail-closed depth limit (>20 levels) & export_verify FSM guards & forged export_transition_receipt
  let deepObj = { leaf: "ok" };
  for (let i = 0; i < 25; i += 1) deepObj = { nested: deepObj };
  const deepRes = verifyClientContinuityExport({ ...exportSnap, extra_deep: deepObj });
  assert.equal(deepRes.ok, false);
  assert.equal(deepRes.error, "PAYLOAD_MAX_DEPTH_EXCEEDED");

  const failedStateRes = verifyClientContinuityExport({ ...exportSnap, workflow_state: EXPORT_VERIFY_STATES.VERIFICATION_FAILED });
  assert.equal(failedStateRes.ok, false);
  assert.equal(failedStateRes.workflow_state, EXPORT_VERIFY_STATES.VERIFICATION_FAILED);
  assert.equal(failedStateRes.error, "EXPORT_VERIFICATION_FAILED_REQUIRES_REEXPORT");

  const { workflow_state: _omitState, ...missingStateSnap } = exportSnap;
  const missingStateRes = verifyClientContinuityExport(missingStateSnap);
  assert.equal(missingStateRes.ok, false);
  assert.equal(missingStateRes.error, "INVALID_EXPORT_WORKFLOW_STATE");

  const forgedReceiptRes = verifyClientContinuityExport({
    ...exportSnap,
    export_transition_receipt: {
      ...exportSnap.export_transition_receipt,
      metadata: {
        ...exportSnap.export_transition_receipt.metadata,
        conversation_key: "forged_other_client",
      },
    },
  });
  assert.equal(forgedReceiptRes.ok, false);
  assert.equal(forgedReceiptRes.error, "FORGED_EXPORT_TRANSITION_RECEIPT");

  // Prototype-safe lookup in getSeatReviewBudget
  assert.equal(getSeatReviewBudget("constructor").timeout_ms, 180_000);
  assert.equal(getSeatReviewBudget("toString").latency_tier, "unknown");
} finally {
  fs.rmSync(policyTmpDir, { recursive: true, force: true });
}
console.log("  [PASS] policy_containment & export_verify verification round-trip verified.");

// 6. Consensus Rehearsal State Machine (lib/consensus.mjs)
console.log("[Test 6] Verifying consensus_rehearsal FSM and illegal vetoed -> consensus_reached jump rejection...");
const crm = createConsensusRehearsalStateMachine({ proposalId: "prop_unit_01" });
assert.equal(crm.state, CONSENSUS_REHEARSAL_STATES.AWAITING_OPERATOR);
crm.transition(CONSENSUS_REHEARSAL_STATES.VETOED);
assert.throws(
  () => crm.transition(CONSENSUS_REHEARSAL_STATES.CONSENSUS_REACHED),
  (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "vetoed" && err.toState === "consensus_reached"
);

const consensusTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-consensus-fsm-"));
const consensusStatePath = path.join(consensusTmpDir, "consensus_state.json");
const prevConsensusEnv = process.env.DIZZY_CONSENSUS_STATE_PATH;
process.env.DIZZY_CONSENSUS_STATE_PATH = consensusStatePath;
try {
  const initState = getConsensusState();
  assert.equal(initState.workflow_state, CONSENSUS_REHEARSAL_STATES.AWAITING_OPERATOR);
  const signed = signOffOperator();
  assert.equal(signed.ok, true);
  assert.equal(signed.workflow_state, CONSENSUS_REHEARSAL_STATES.CONSENSUS_REACHED);
  // Duplicate sign-off from consensus_reached -> consensus_reached is forbidden
  assert.throws(
    () => signOffOperator(),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "consensus_reached"
  );
  const vetoed = vetoOperator();
  assert.equal(vetoed.ok, true);
  assert.equal(vetoed.workflow_state, CONSENSUS_REHEARSAL_STATES.VETOED);
  // Illegal jump: vetoed -> consensus_reached without initializeNewProposal MUST throw
  assert.throws(
    () => signOffOperator(),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "vetoed" && err.toState === "consensus_reached"
  );
  const reset = initializeNewProposal();
  assert.equal(reset.ok, true);
  assert.equal(reset.workflow_state, CONSENSUS_REHEARSAL_STATES.AWAITING_OPERATOR);
  assert.ok(String(reset.proposal_id || "").startsWith("consensus_rehearsal_"), "proposal_id must persist on initializeNewProposal");
  const resigned = signOffOperator();
  assert.equal(resigned.ok, true);
  assert.equal(resigned.workflow_state, CONSENSUS_REHEARSAL_STATES.CONSENSUS_REACHED);
  assert.equal(resigned.proposal_id, reset.proposal_id);

  // Fail-closed on corrupt disk JSON without overwriting corrupt evidence on read
  const corruptRaw = "{corrupt_consensus_json";
  fs.writeFileSync(consensusStatePath, corruptRaw, "utf8");
  const origErr = console.error;
  try {
    console.error = () => {};
    const corruptState = getConsensusState();
    assert.equal(corruptState.ok, false);
    assert.equal(corruptState.corrupt_state, true);
    assert.equal(corruptState.workflow_state, CONSENSUS_REHEARSAL_STATES.VETOED);
    assert.equal(fs.readFileSync(consensusStatePath, "utf8"), corruptRaw, "Corrupt consensus state file must not be overwritten during read");
    assert.throws(
      () => signOffOperator(),
      (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "vetoed"
    );
  } finally {
    console.error = origErr;
  }

  // Stale/tampered workflow_state: awaiting_operator with Vetoed status must fail closed to vetoed
  fs.writeFileSync(consensusStatePath, JSON.stringify({
    workflow_state: "awaiting_operator",
    consensus_status: "Vetoed",
    signing_chain: { codex: "VETOED", openclaude: "VETOED", antigravity: "VETOED" },
  }), "utf8");
  assert.equal(getConsensusState().workflow_state, CONSENSUS_REHEARSAL_STATES.VETOED);
} finally {
  if (prevConsensusEnv === undefined) delete process.env.DIZZY_CONSENSUS_STATE_PATH;
  else process.env.DIZZY_CONSENSUS_STATE_PATH = prevConsensusEnv;
  fs.rmSync(consensusTmpDir, { recursive: true, force: true });
}
console.log("  [PASS] consensus_rehearsal FSM & lib/consensus.mjs transitions verified.");

// 7. Consistency Boundary State Machine (lib/consistency_boundary.mjs)
console.log("[Test 7] Verifying consistency_boundary_promotion FSM & leapfrog rejection...");
const nullEv = validateConsistencyTransition(
  CONSISTENCY_BOUNDARY_STATES.SYNTHETIC_REHEARSAL,
  CONSISTENCY_BOUNDARY_STATES.LOCAL_RECEIPT_VERIFIED,
  null
);
assert.equal(nullEv.allowed, false);
const cbm = createConsistencyBoundaryMachine({ claimId: "claim_fsm_01" });
assert.equal(cbm.state, CONSISTENCY_BOUNDARY_STATES.SYNTHETIC_REHEARSAL);
assert.throws(
  () => transitionConsistencyState(cbm, CONSISTENCY_BOUNDARY_STATES.GLOBAL_CONSENSUS_FINALIZED, {
    tx_hash: "0xabc",
    dual_control_approved: true,
  }),
  (err) => err instanceof IllegalWorkflowTransitionError
    && err.fromState === "SYNTHETIC_REHEARSAL"
    && err.toState === "GLOBAL_CONSENSUS_FINALIZED"
);
const localProm = transitionConsistencyState(cbm, CONSISTENCY_BOUNDARY_STATES.LOCAL_RECEIPT_VERIFIED, {
  evidence_sha256: "b".repeat(64),
  verdict: "VERIFIED_PASSED",
  orchestration_faults: 0,
});
assert.equal(localProm.to_class, CONSISTENCY_BOUNDARY_STATES.LOCAL_RECEIPT_VERIFIED);
assert.match(localProm.transition_receipt.receipt_sha256, /^[a-f0-9]{64}$/);
const finalProm = transitionConsistencyState(cbm, CONSISTENCY_BOUNDARY_STATES.GLOBAL_CONSENSUS_FINALIZED, {
  tx_hash: "0xdef456",
  dual_control_approved: true,
});
assert.equal(finalProm.to_class, CONSISTENCY_BOUNDARY_STATES.GLOBAL_CONSENSUS_FINALIZED);
const demoted = transitionConsistencyState(cbm, CONSISTENCY_BOUNDARY_STATES.SYNTHETIC_REHEARSAL, {
  downgrade_reason: "circuit_breaker_tripped",
});
assert.equal(demoted.to_class, CONSISTENCY_BOUNDARY_STATES.SYNTHETIC_REHEARSAL);
const standaloneCbm = createConsistencyBoundaryStateMachine({ claimId: "claim_fsm_02" });
assert.equal(standaloneCbm.canTransitionTo(CONSISTENCY_BOUNDARY_STATES.GLOBAL_CONSENSUS_FINALIZED), false);
console.log("  [PASS] consistency_boundary_promotion FSM & cryptographic evidence barriers verified.");

// 8. Live HTTP Route Check: POST /api/operator-continuity/verify & GET /api/dashboard-data cognitive_memory
console.log("[Test 8] Verifying live HTTP /api/operator-continuity/verify & /api/dashboard-data cognitive_memory...");
const httpTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-fsm-http-"));
const authToken = "workflow-fsm-http-token-0123456789abcdef";
const prevDash = process.env.DIZZY_DASHBOARD_ENABLED;
process.env.DIZZY_DASHBOARD_ENABLED = "1";
const srv = await startServer({
  port: 0,
  host: "127.0.0.1",
  authToken,
  hitlLedgerDir: path.join(httpTmpDir, "hitl"),
  auditLedgerPath: path.join(httpTmpDir, "audit.jsonl"),
  idempotencyDbPath: path.join(httpTmpDir, "idemp.sqlite"),
  exportRevocationLogPath: path.join(httpTmpDir, "revoked_exports.jsonl"),
});
try {
  const addr = srv.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = {
    Authorization: `Bearer ${authToken}`,
    "Content-Type": "application/json",
  };
  const dashRes = await fetch(`${baseUrl}/api/dashboard-data`, { headers });
  assert.equal(dashRes.status, 200);
  const dashBody = await dashRes.json();
  assert.equal(dashBody.ok, true);
  assert.equal(dashBody.cognitive_memory?.schema_version, "dizzy.cognitive_memory_telemetry.v1");
  assert.equal(dashBody.cognitive_memory?.by_zone?.paid_public?.ttl_ceiling_days, 7);
  assert.equal(dashBody.cognitive_memory?.by_zone?.outside_contact?.ttl_ceiling_days, 1);

  const exportRes = await fetch(`${baseUrl}/api/operator-continuity/export?conversation_key=client_fsm_test`, { headers });
  assert.equal(exportRes.status, 200);
  const exported = await exportRes.json();
  assert.equal(exported.workflow_state, EXPORT_VERIFY_STATES.EXPORTED);

  const verifyOk = await fetch(`${baseUrl}/api/operator-continuity/verify`, {
    method: "POST",
    headers,
    body: JSON.stringify({ snapshot: exported }),
  });
  assert.equal(verifyOk.status, 200);
  const verifyOkBody = await verifyOk.json();
  assert.equal(verifyOkBody.verified, true);
  assert.equal(verifyOkBody.workflow_state, EXPORT_VERIFY_STATES.VERIFIED);

  const verifyTampered = await fetch(`${baseUrl}/api/operator-continuity/verify`, {
    method: "POST",
    headers,
    body: JSON.stringify({ snapshot: { ...exported, scope: "tampered_scope" } }),
  });
  assert.equal(verifyTampered.status, 422);
  const verifyTamperedBody = await verifyTampered.json();
  assert.equal(verifyTamperedBody.verified, false);
  assert.equal(verifyTamperedBody.workflow_state, EXPORT_VERIFY_STATES.VERIFICATION_FAILED);
  assert.equal(verifyTamperedBody.error, "EXPORT_DIGEST_MISMATCH");

  const verifyExtraField = await fetch(`${baseUrl}/api/operator-continuity/verify`, {
    method: "POST",
    headers,
    body: JSON.stringify({ snapshot: exported, verified: true }),
  });
  assert.equal(verifyExtraField.status, 400);

  // Durable export revocation ledger: confirm required -> revoke -> replaying old exported copy fails closed with 409 EXPORT_REVOKED
  const revokeNoConfirm = await fetch(`${baseUrl}/api/operator-continuity/revoke-export`, {
    method: "POST",
    headers,
    body: JSON.stringify({ export_sha256: exported.export_sha256, conversation_key: exported.conversation_key }),
  });
  assert.equal(revokeNoConfirm.status, 400);
  assert.equal((await revokeNoConfirm.json()).code, "EXPORT_REVOKE_CONFIRM_REQUIRED");

  const revokeOk = await fetch(`${baseUrl}/api/operator-continuity/revoke-export`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      export_sha256: exported.export_sha256,
      conversation_key: exported.conversation_key,
      reason: "test_permanent_revocation",
      confirm: true,
    }),
  });
  assert.equal(revokeOk.status, 200);
  const revokeOkBody = await revokeOk.json();
  assert.equal(revokeOkBody.revoked, true);
  assert.equal(revokeOkBody.already_revoked, false);
  assert.equal(revokeOkBody.workflow_state, EXPORT_VERIFY_STATES.REVOKED);
  assert.equal(revokeOkBody.revocation_receipt.to_state, EXPORT_VERIFY_STATES.REVOKED);

  // Idempotent second revocation
  const revokeAgain = await fetch(`${baseUrl}/api/operator-continuity/revoke-export`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      export_sha256: exported.export_sha256,
      confirm: true,
    }),
  });
  assert.equal(revokeAgain.status, 200);
  assert.equal((await revokeAgain.json()).already_revoked, true);

  // Re-submitting the original untouched exported snapshot must now FAIL CLOSED with 409 EXPORT_REVOKED
  const replayRevoked = await fetch(`${baseUrl}/api/operator-continuity/verify`, {
    method: "POST",
    headers,
    body: JSON.stringify({ snapshot: exported }),
  });
  assert.equal(replayRevoked.status, 409);
  const replayRevokedBody = await replayRevoked.json();
  assert.equal(replayRevokedBody.verified, false);
  assert.equal(replayRevokedBody.workflow_state, EXPORT_VERIFY_STATES.REVOKED);
  assert.equal(replayRevokedBody.error, "EXPORT_REVOKED");

  // Corrupt revocation ledger fails closed on both verify and revoke
  const corruptRevLog = path.join(httpTmpDir, "corrupt_revoked_exports.jsonl");
  fs.writeFileSync(corruptRevLog, "{corrupt_jsonl_line\n", "utf8");
  const corruptVerify = verifyClientContinuityExport(exported, { revocationLogPath: corruptRevLog });
  assert.equal(corruptVerify.verified, false);
  assert.equal(corruptVerify.error, "EXPORT_REVOCATION_LOG_CORRUPT");
  const corruptRevoke = await revokeClientContinuityExport({
    export_sha256: exported.export_sha256,
    revocationLogPath: corruptRevLog,
  });
  assert.equal(corruptRevoke.ok, false);
  assert.equal(corruptRevoke.error, "EXPORT_REVOCATION_LOG_CORRUPT");

  // Concurrent revocations on a fresh nested path serialize cleanly via createLock (zero duplicate rows)
  const nestedRevLog = path.join(httpTmpDir, "nested_fresh_dir", "sub", "revoked_exports.jsonl");
  const digestB = "b".repeat(64);
  const [concA, concB] = await Promise.all([
    revokeClientContinuityExport({ export_sha256: digestB, reason: "concurrent_a", revocationLogPath: nestedRevLog }),
    revokeClientContinuityExport({ export_sha256: digestB, reason: "concurrent_b", revocationLogPath: nestedRevLog }),
  ]);
  assert.equal(concA.revoked, true);
  assert.equal(concB.revoked, true);
  const revLines = fs.readFileSync(nestedRevLog, "utf8").split(/\r?\n/).filter(Boolean);
  assert.equal(revLines.length, 1, "Concurrent revocations must serialize and append exactly 1 row");
  assert.equal(concA.revocation_receipt.receipt_sha256, concB.revocation_receipt.receipt_sha256);

  // Non-string reason rejected with 400
  const badReasonRes = await fetch(`${baseUrl}/api/operator-continuity/revoke-export`, {
    method: "POST",
    headers,
    body: JSON.stringify({ export_sha256: digestB, reason: { bad: 1 }, confirm: true }),
  });
  assert.equal(badReasonRes.status, 400);

  // Client Continuity State Machine: terminal deleted_by_operator / pruned_expired reject illegal resurrection
  const ccm = createClientContinuityStateMachine({ conversationKey: "execute_client_test_a" });
  assert.equal(ccm.state, CLIENT_CONTINUITY_STATES.CLEAN_START);
  ccm.transition(CLIENT_CONTINUITY_STATES.REUSED_SCOPED_CONTEXT);
  ccm.transition(CLIENT_CONTINUITY_STATES.DELETED_BY_OPERATOR);
  assert.equal(ccm.isTerminal(), true);
  assert.throws(
    () => ccm.transition(CLIENT_CONTINUITY_STATES.REUSED_SCOPED_CONTEXT),
    (err) => err instanceof IllegalWorkflowTransitionError && err.fromState === "deleted_by_operator"
  );
  const delOutcome = await deleteClientContinuity({
    client_id: "fsm_del_client",
    service_id: "fsm_del_svc",
    historyPath: path.join(httpTmpDir, "del_hist.jsonl"),
    conversationsDir: path.join(httpTmpDir, "del_convos"),
    deletionPath: path.join(httpTmpDir, "del_log.jsonl"),
  });
  assert.equal(delOutcome.ok, true);
  assert.equal(delOutcome.workflow_state, CLIENT_CONTINUITY_STATES.DELETED_BY_OPERATOR);
  assert.match(delOutcome.transition_receipt.receipt_sha256, /^[a-f0-9]{64}$/);
  assert.equal(
    evaluateConversationReusePolicy({ trustZone: "paid_public", continuityMode: "client" }).workflow_state,
    CLIENT_CONTINUITY_STATES.REUSED_SCOPED_CONTEXT
  );
  assert.equal(
    evaluateConversationReusePolicy({ trustZone: "outside_contact", continuityMode: "client" }).workflow_state,
    CLIENT_CONTINUITY_STATES.CLEAN_START
  );

  console.log("  [PASS] Live HTTP /api/operator-continuity/verify, /revoke-export durable ledger, and /api/dashboard-data cognitive_memory verified.");
} finally {
  if (prevDash === undefined) delete process.env.DIZZY_DASHBOARD_ENABLED;
  else process.env.DIZZY_DASHBOARD_ENABLED = prevDash;
  await srv.stop();
  fs.rmSync(httpTmpDir, { recursive: true, force: true });
}

console.log("\nWORKFLOW_STATE_MACHINES_TESTS_OK\n");
