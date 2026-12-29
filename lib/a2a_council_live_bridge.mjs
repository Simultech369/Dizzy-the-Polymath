/**
 * Live Operator-Pulled A2A -> Sanitization -> CouncilEngine -> HITL Inbox Bridge.
 *
 * Keeps `/api/a2a/incoming` strictly queue-and-ack so untrusted ingress callers
 * cannot trigger subprocess DoS, while allowing an authenticated operator or
 * bounded local worker to drain one leased A2A task through:
 *   1. Prompt-injection sanitization (`sanitizePromptInjection` + `InterAgentSanitizationProxy` receipt)
 *   2. Canonical W-0112 Node/Python CouncilEngine verification (`bridge_rehearsal_runner.py`)
 *   3. Crash-resumable `HitlApprovalGateway` checkpoint (`running -> waiting_for_approval`)
 *   4. Unified `correlation_id` (`message_id`) across `/api/operator/inbox` and `/api/operator/audit-replay`
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sanitizePromptInjection } from "./a2a_boundary_guard.mjs";
import { createA2AMessage, signA2AMessageEnvelope } from "./a2a_mailbox_bridge.mjs";
import { durableAppendJsonl, redactSecretMaterial } from "./durable_write_policy.mjs";
import {
  parseBountyTask,
  calculateBountyEv,
  createBountyA2AIngestEnvelope,
} from "./bounty_hunter_engine.mjs";
import {
  createBridgeRequest,
  validateBridgeRequest,
  validateBridgeResponse,
  sha256HexLower,
  stableJson,
} from "./node_python_council_bridge_contract.mjs";

export const A2A_COUNCIL_LIVE_BRIDGE_RECEIPT_SCHEMA = "dizzy.a2a_council_live_bridge.v1";
export const A2A_COMPLETION_RECEIPT_SCHEMA = "dizzy.a2a_completion_receipt.v1";

export function resolveCouncilEngineDir(explicitDir = null) {
  // An explicitly configured path (argument or COUNCIL_ENGINE_DIR) is
  // authoritative: never fall back to a different checkout (fail closed).
  const configured = explicitDir || process.env.COUNCIL_ENGINE_DIR || null;
  const candidates = configured
    ? [configured]
    : [path.resolve(process.cwd(), "../CouncilEngine")];

  for (const dir of candidates) {
    const abs = path.resolve(String(dir));
    if (fs.existsSync(path.join(abs, "bridge_rehearsal_runner.py"))) {
      return abs;
    }
  }
  return null;
}

export function resolvePythonBin(explicitBin = null) {
  const candidates = [
    explicitBin,
    process.env.PYTHON_BIN,
    ...(process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]),
  ].filter(Boolean);

  for (const bin of candidates) {
    const probe = spawnSync(bin, ["--version"], { encoding: "utf8", windowsHide: true });
    if (probe.status === 0) return bin;
  }
  return process.platform === "win32" ? "python" : "python3";
}

export function buildBridgeRequestFromSanitizedPayload(sanitizedPayload, {
  messageId,
  senderId = "external_agent",
  recipientId = "oss_council",
} = {}) {
  if (!sanitizedPayload || typeof sanitizedPayload !== "object" || Array.isArray(sanitizedPayload)) {
    const err = new Error("A2A Council dispatch requires an object payload");
    err.code = "INVALID_A2A_COUNCIL_PAYLOAD";
    throw err;
  }

  let ingestPayload;
  if (sanitizedPayload.schema_version === "dizzy.bounty_a2a_ingest.v1") {
    ingestPayload = sanitizedPayload;
  } else {
    const rawTask = (sanitizedPayload.verification_task && typeof sanitizedPayload.verification_task === "object")
      ? sanitizedPayload.verification_task
      : (sanitizedPayload.task && typeof sanitizedPayload.task === "object")
        ? sanitizedPayload.task
        : (sanitizedPayload.bounty_task && typeof sanitizedPayload.bounty_task === "object")
          ? sanitizedPayload.bounty_task
          : sanitizedPayload;
    const parsedTask = parseBountyTask({
      id: rawTask.id || rawTask.task_id || rawTask.bounty_id || messageId,
      title: rawTask.title,
      description: rawTask.description,
      platform: rawTask.platform || "github_issue",
      repository: rawTask.repository,
      sourceUrl: rawTask.sourceUrl || rawTask.source_url,
      testCommand: rawTask.testCommand || rawTask.test_command || "npm test",
      target_files: rawTask.target_files || rawTask.files || [],
      files: rawTask.files || rawTask.target_files || [],
      payoutUsd: Number(rawTask.payoutUsd ?? rawTask.payout_usd ?? 0),
      difficulty: rawTask.difficulty || "medium",
    });
    const triage = calculateBountyEv({
      payoutUsd: parsedTask.payout_usd,
      difficulty: parsedTask.difficulty,
      hasReproductionTests: Boolean(rawTask.hasReproductionTests ?? true),
      estimatedTokens: Number(rawTask.estimatedTokens ?? 40_000),
    });
    const ingestEnvelope = createBountyA2AIngestEnvelope({
      bountyTask: parsedTask,
      triageReceipt: triage,
      fromAgent: senderId,
      toAgent: recipientId,
    });
    ingestPayload = ingestEnvelope.envelope.payload;
  }

  const bridgePayload = {
    ...ingestPayload,
    proof_boundaries: Array.from(new Set([
      ...(Array.isArray(ingestPayload.proof_boundaries) ? ingestPayload.proof_boundaries : []),
      "sidecar_rehearsal_is_not_runtime_promotion",
      "bridge_payload_hash_lives_in_integrity_payload_sha256",
      "bounty_task_payload_sha256_remains_task_digest",
      "public_submission_requires_operator_approval",
    ])),
    operator_approval_required_for: Array.from(new Set([
      ...(Array.isArray(ingestPayload.operator_approval_required_for) ? ingestPayload.operator_approval_required_for : []),
      "public_submission",
      "runtime_promotion",
      "external_broadcast",
    ])),
  };

  const bridgeRequest = createBridgeRequest({
    requestId: `a2a_bridge_${messageId}`,
    payload: bridgePayload,
    requestedReceiptAuthority: "rehearsal_receipt",
  });

  const reqValidation = validateBridgeRequest(bridgeRequest);
  if (!reqValidation.ok) {
    const err = new Error(`W-0112 bridge request validation failed: ${JSON.stringify(reqValidation.errors)}`);
    err.code = "INVALID_BRIDGE_REQUEST";
    throw err;
  }

  return bridgeRequest;
}

const DETERMINISTIC_BRIDGE_REJECTION_RE =
  /Disallowed verification command|Unsafe target file path rejected|Invalid target file length|Hash-scope collision|Invalid request schema_version|Unsupported canonicalization scheme|Bridge payload SHA-256 integrity mismatch|Bridge payload must be a JSON object/i;

function isDeterministicCouncilRejection(err) {
  const combined = `${String(err?.message || "")}\n${String(err?.stderr || "")}\n${String(err?.stdout || "")}`;
  return DETERMINISTIC_BRIDGE_REJECTION_RE.test(combined);
}

export function dispatchNextA2AToCouncilHitl({
  a2aMailboxQueue,
  hitlApprovalGateway,
  unifiedAuditLedger = null,
  recipientId = "oss_council",
  councilEngineDir = null,
  pythonBin = null,
  timeoutMs = 15_000,
  leaseTimeoutMs = 300_000,
} = {}) {
  if (!a2aMailboxQueue || typeof a2aMailboxQueue.dequeue !== "function") {
    throw new Error("dispatchNextA2AToCouncilHitl requires a2aMailboxQueue");
  }
  if (!hitlApprovalGateway || typeof hitlApprovalGateway.startRun !== "function") {
    throw new Error("dispatchNextA2AToCouncilHitl requires hitlApprovalGateway");
  }

  const resolvedCouncilDir = resolveCouncilEngineDir(councilEngineDir);
  if (!resolvedCouncilDir) {
    const err = new Error("Sibling CouncilEngine directory with bridge_rehearsal_runner.py is not available");
    err.code = "COUNCIL_ENGINE_UNAVAILABLE";
    throw err;
  }

  const leasedList = a2aMailboxQueue.dequeue({
    recipientId,
    limit: 1,
    leaseTimeoutMs,
  });

  if (!Array.isArray(leasedList) || leasedList.length === 0) {
    return {
      ok: true,
      dispatched: false,
      status: "EMPTY_QUEUE",
    };
  }

  const leased = leasedList[0];
  const message = leased.message;
  const correlationId = String(message.message_id);
  const sanitizationStatus = leased.sanitization_receipt?.status || "SANITIZED";
  const sanitizationReceiptSha256 = leased.sanitization_receipt?.evidence_sha256 || null;

  // Durable idempotency & crash-recovery guard against HitlApprovalGateway:
  // If this message_id already crossed into a durable HITL checkpoint (or terminal state),
  // retire the duplicate A2A lease immediately without re-invoking CouncilEngine.
  const existingRun = typeof hitlApprovalGateway.getRun === "function"
    ? hitlApprovalGateway.getRun(correlationId)
    : (hitlApprovalGateway.runs?.get?.(correlationId) || null);

  if (existingRun && (existingRun.checkpoint_id || existingRun.workflow_state !== "running")) {
    const outcome = existingRun.checkpoint_id
      ? "DUPLICATE_ALREADY_CHECKPOINTED"
      : "DUPLICATE_TERMINAL_RUN";
    const dupAck = a2aMailboxQueue.acknowledge({
      messageId: correlationId,
      leaseToken: leased.lease_token,
      outcome,
    });
    if (unifiedAuditLedger) {
      unifiedAuditLedger.append({
        surface: "a2a_mailbox",
        eventType: "A2A_ENVELOPE_DEDUPLICATED",
        correlationId,
        trustZone: message.trust_zone || "trusted_collaborator",
        workflowState: existingRun.workflow_state || null,
        status: outcome.toLowerCase(),
        summary: `Deduplicated A2A message '${correlationId}'; durable HITL run already in '${existingRun.workflow_state}'`,
        receiptSha256: dupAck?.ack_sha256 || null,
      });
    }
    return {
      ok: true,
      dispatched: false,
      deduplicated: true,
      status: existingRun.checkpoint_id ? "ALREADY_CHECKPOINTED" : "ALREADY_TERMINAL",
      correlation_id: correlationId,
      a2a_message_id: correlationId,
      checkpoint_id: existingRun.checkpoint_id || null,
      workflow_state: existingRun.workflow_state || null,
      a2a_ack: dupAck,
    };
  }

  // Micro-window recovery: a prior process crashed after startRun ('running')
  // and before requestApproval wrote checkpoints.jsonl.
  const isOrphanedRunningRecovery = Boolean(
    existingRun && existingRun.workflow_state === "running" && !existingRun.checkpoint_id
  );

  const projectedPayload = sanitizePromptInjection(leased.sanitized_payload ?? message.payload);
  if (unifiedAuditLedger) {
    unifiedAuditLedger.append({
      surface: "a2a_mailbox",
      eventType: "A2A_PAYLOAD_SANITIZED",
      correlationId,
      trustZone: message.trust_zone || "trusted_collaborator",
      status: sanitizationStatus,
      summary: `Sanitized leased A2A payload '${correlationId}' (${sanitizationStatus})`,
      receiptSha256: sanitizationReceiptSha256,
    });
  }

  let bridgeRequest;
  try {
    bridgeRequest = buildBridgeRequestFromSanitizedPayload(projectedPayload, {
      messageId: correlationId,
      senderId: message.sender_id,
      recipientId: message.recipient_id,
    });
  } catch (err) {
    if (typeof a2aMailboxQueue.deadLetterMessage === "function") {
      a2aMailboxQueue.deadLetterMessage({
        messageId: correlationId,
        leaseToken: leased.lease_token,
        reason: "REJECTED_INVALID_BRIDGE_PAYLOAD",
      });
    } else {
      a2aMailboxQueue.acknowledge({
        messageId: correlationId,
        leaseToken: leased.lease_token,
        outcome: "REJECTED_INVALID_BRIDGE_PAYLOAD",
      });
    }
    if (unifiedAuditLedger) {
      unifiedAuditLedger.append({
        surface: "routing",
        eventType: "COUNCIL_BRIDGE_REJECTED",
        correlationId,
        status: "dead_lettered",
        summary: String(err?.message || "Invalid A2A Council payload"),
      });
    }
    throw err;
  }

  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-a2a-council-"));
  const inputPath = path.join(scratchDir, "bridge_request.json");
  const outputPath = path.join(scratchDir, "bridge_response.json");

  let councilReceipt;
  try {
    fs.writeFileSync(inputPath, JSON.stringify(bridgeRequest, null, 2), "utf8");
    const runnerPath = path.join(resolvedCouncilDir, "bridge_rehearsal_runner.py");
    const py = resolvePythonBin(pythonBin);
    execFileSync(py, ["-B", runnerPath, inputPath, outputPath], {
      cwd: resolvedCouncilDir,
      encoding: "utf8",
      timeout: Math.max(1_000, Number(timeoutMs) || 15_000),
      windowsHide: true,
    });
    councilReceipt = JSON.parse(fs.readFileSync(outputPath, "utf8"));
  } catch (err) {
    const deterministicReject = isDeterministicCouncilRejection(err);
    if (deterministicReject && typeof a2aMailboxQueue.deadLetterMessage === "function") {
      a2aMailboxQueue.deadLetterMessage({
        messageId: correlationId,
        leaseToken: leased.lease_token,
        reason: "COUNCIL_BRIDGE_DETERMINISTIC_REJECTION",
      });
    }
    if (unifiedAuditLedger) {
      unifiedAuditLedger.append({
        surface: "routing",
        eventType: "COUNCIL_BRIDGE_FAILED",
        correlationId,
        status: deterministicReject ? "dead_lettered" : "failed_closed",
        summary: `CouncilEngine subprocess failed: ${String(err?.message || "unknown error")}`,
      });
    }
    const wrapped = new Error(`CouncilEngine bridge execution failed: ${String(err?.message || err)}`);
    wrapped.code = deterministicReject ? "COUNCIL_BRIDGE_REJECTED" : "COUNCIL_BRIDGE_EXECUTION_FAILED";
    wrapped.dead_lettered = deterministicReject;
    throw wrapped;
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }

  const respValidation = validateBridgeResponse(councilReceipt, bridgeRequest);
  if (!respValidation.ok) {
    if (typeof a2aMailboxQueue.deadLetterMessage === "function") {
      a2aMailboxQueue.deadLetterMessage({
        messageId: correlationId,
        leaseToken: leased.lease_token,
        reason: "INVALID_BRIDGE_RESPONSE",
      });
    }
    if (unifiedAuditLedger) {
      unifiedAuditLedger.append({
        surface: "routing",
        eventType: "COUNCIL_BRIDGE_INVALID_RESPONSE",
        correlationId,
        status: "dead_lettered",
        summary: `CouncilEngine response failed W-0112 contract validation`,
      });
    }
    const err = new Error(`W-0112 response validation failed: ${JSON.stringify(respValidation.errors)}`);
    err.code = "INVALID_BRIDGE_RESPONSE";
    err.dead_lettered = true;
    throw err;
  }

  const councilReceiptSha256 = sha256HexLower(stableJson(councilReceipt));
  if (unifiedAuditLedger) {
    unifiedAuditLedger.append({
      surface: "routing",
      eventType: "COUNCIL_BRIDGE_VERIFIED",
      correlationId,
      trustZone: message.trust_zone || "trusted_collaborator",
      status: councilReceipt.status,
      summary: `CouncilEngine verified '${bridgeRequest.request_id}' in lane '${councilReceipt.assigned_lane}' (${councilReceipt.receipt_authority})`,
      receiptSha256: councilReceiptSha256,
    });
  }

  const actionPayload = {
    bridge_request_id: bridgeRequest.request_id,
    request_payload_sha256: bridgeRequest.integrity.payload_sha256,
    assigned_lane: councilReceipt.assigned_lane,
    receipt_authority: councilReceipt.receipt_authority,
    sanitized_target_files: councilReceipt.sanitized_target_files,
    enforced_verification_command: councilReceipt.enforced_verification_command,
    council_receipt_sha256: councilReceiptSha256,
  };

  const runContext = {
    a2a_message_id: correlationId,
    a2a_lease_token: leased.lease_token,
    sender_id: message.sender_id,
    recipient_id: message.recipient_id,
    trust_zone: message.trust_zone,
    sanitization_status: sanitizationStatus,
    sanitization_receipt_sha256: sanitizationReceiptSha256,
  };

  if (!isOrphanedRunningRecovery) {
    hitlApprovalGateway.startRun({
      runId: correlationId,
      actionType: "a2a_council_verification",
      actionPayload,
      context: runContext,
      highStakes: true,
    });
  }

  hitlApprovalGateway.saveProgress(correlationId, {
    step_index: 1,
    step_name: "council_rehearsal_verified",
    completed_steps: ["a2a_sanitized", "council_rehearsal_verified"],
    partial_outputs: {
      assigned_lane: councilReceipt.assigned_lane,
      council_receipt_sha256: councilReceiptSha256,
    },
  });

  const approval = hitlApprovalGateway.requestApproval(correlationId, {
    actionPayload,
    reason: `CouncilEngine (${councilReceipt.assigned_lane}) verified rehearsal receipt; operator sign-off required`,
  });

  if (unifiedAuditLedger) {
    unifiedAuditLedger.append({
      surface: "hitl_approval",
      eventType: "CHECKPOINT_CREATED",
      correlationId,
      trustZone: message.trust_zone || "trusted_collaborator",
      workflowState: approval.checkpoint.workflow_state,
      status: "waiting_for_approval",
      summary: `Created HITL checkpoint '${approval.checkpoint.checkpoint_id}' for A2A task '${correlationId}'`,
      receiptSha256: approval.receipt.receipt_sha256,
    });
  }

  // Option A Durable Handoff: retire the ephemeral A2A transport lease as soon as
  // HitlApprovalGateway has durably persisted the waiting_for_approval checkpoint.
  // This eliminates 5-min vs. 24h TTL split-brain and survives daemon restarts while paused.
  const a2aAck = a2aMailboxQueue.acknowledge({
    messageId: correlationId,
    leaseToken: leased.lease_token,
    outcome: "CHECKPOINTED_FOR_HITL",
  });
  if (unifiedAuditLedger && a2aAck?.action === "ACKNOWLEDGED") {
    unifiedAuditLedger.append({
      surface: "a2a_mailbox",
      eventType: "A2A_ENVELOPE_ACKNOWLEDGED",
      correlationId,
      trustZone: message.trust_zone || "trusted_collaborator",
      status: "checkpointed_for_hitl",
      summary: `Acknowledged leased A2A message '${correlationId}' upon durable HITL checkpoint handoff`,
      receiptSha256: a2aAck.ack_sha256 || null,
    });
  }

  const receiptBody = {
    schema_version: A2A_COUNCIL_LIVE_BRIDGE_RECEIPT_SCHEMA,
    dispatched: true,
    correlation_id: correlationId,
    a2a_message_id: correlationId,
    sanitization_status: sanitizationStatus,
    sanitization_receipt_sha256: sanitizationReceiptSha256,
    bridge_request_id: bridgeRequest.request_id,
    bridge_payload_sha256: bridgeRequest.integrity.payload_sha256,
    assigned_lane: councilReceipt.assigned_lane,
    council_receipt_authority: councilReceipt.receipt_authority,
    council_receipt_sha256: councilReceiptSha256,
    checkpoint_id: approval.checkpoint.checkpoint_id,
    resume_token: approval.resume_token,
    workflow_state: approval.checkpoint.workflow_state,
    recovered_orphaned_run: isOrphanedRunningRecovery,
    a2a_ack: a2aAck?.action === "ACKNOWLEDGED" ? a2aAck : null,
  };

  return {
    ok: true,
    ...receiptBody,
    receipt_sha256: sha256HexLower(stableJson(receiptBody)),
  };
}

export function acknowledgeLinkedA2ALease({
  runId = null,
  outcome = "PROCESSED",
  hitlApprovalGateway,
  a2aMailboxQueue,
  unifiedAuditLedger = null,
} = {}) {
  if (!runId || !hitlApprovalGateway || !a2aMailboxQueue) return null;
  const run = hitlApprovalGateway.runs?.get?.(String(runId));
  const msgId = run?.context?.a2a_message_id;
  const leaseToken = run?.context?.a2a_lease_token;
  if (!msgId || !leaseToken) return null;

  const ack = a2aMailboxQueue.acknowledge({
    messageId: msgId,
    leaseToken,
    outcome,
  });
  if (!ack || ack.ok === false) return null;

  if (unifiedAuditLedger) {
    unifiedAuditLedger.append({
      surface: "a2a_mailbox",
      eventType: "A2A_ENVELOPE_ACKNOWLEDGED",
      correlationId: msgId,
      trustZone: run?.context?.trust_zone || "trusted_collaborator",
      status: String(outcome).toLowerCase(),
      summary: `Acknowledged leased A2A message '${msgId}' with outcome '${outcome}'`,
      receiptSha256: ack.ack_sha256 || null,
    });
  }
  return ack;
}

/**
 * Issues a cryptographically signed outbound A2A completion or rejection receipt
 * addressed back to the original local calling agent once an operator resolves
 * a HITL checkpoint (`APPROVED_AND_RESUMED` or `REJECTED_BY_OPERATOR`).
 *
 * Fails closed (`signed: false`, `A2A_SIGNING_KEY_UNAVAILABLE`) when neither an
 * Ed25519 private key nor a 32+ character HMAC signing secret is configured.
 */
export function createSignedOutboundA2AReceipt({
  runId = null,
  outcome = "APPROVED_AND_RESUMED",
  checkpointId = null,
  workflowState = null,
  actorId = "operator_dashboard",
  reason = null,
  resolutionReceiptSha256 = null,
  hitlApprovalGateway,
  a2aMailboxQueue = null,
  unifiedAuditLedger = null,
  signingSecret = null,
  ed25519PrivateKey = null,
  signerKeyId = null,
  outboxPath = null,
  now = () => new Date(),
} = {}) {
  if (!runId || !hitlApprovalGateway) return null;
  const run = typeof hitlApprovalGateway.getRun === "function"
    ? hitlApprovalGateway.getRun(String(runId))
    : (hitlApprovalGateway.runs?.get?.(String(runId)) || null);

  const originalMsgId = String(run?.context?.a2a_message_id || "").trim();
  const originalSender = String(run?.context?.sender_id || "").trim().toLowerCase();
  if (!originalMsgId || !originalSender) return null;

  const normalizedOutcomeDetail = String(outcome || "").trim().toUpperCase();
  let normalizedOutcome;
  let auditEventType;
  if (normalizedOutcomeDetail === "APPROVED_AND_RESUMED" || normalizedOutcomeDetail === "COMPLETED") {
    normalizedOutcome = "COMPLETED";
    auditEventType = "A2A_COMPLETION_RECEIPT_ISSUED";
  } else if (normalizedOutcomeDetail === "REJECTED_BY_OPERATOR" || normalizedOutcomeDetail === "REJECTED") {
    normalizedOutcome = "REJECTED";
    auditEventType = "A2A_REJECTION_RECEIPT_ISSUED";
  } else if (normalizedOutcomeDetail === "CANCELLED_BY_OPERATOR" || normalizedOutcomeDetail === "CANCELLED") {
    normalizedOutcome = "CANCELLED";
    auditEventType = "A2A_CANCELLATION_RECEIPT_ISSUED";
  } else {
    return null;
  }

  const handledBy = String(run?.context?.recipient_id || "oss_council").trim().toLowerCase() || "oss_council";
  const trustZone = String(run?.context?.trust_zone || "trusted_collaborator").trim().toLowerCase() || "trusted_collaborator";
  const issuedAtDate = typeof now === "function" ? now() : new Date(now || Date.now());
  const issuedAt = issuedAtDate instanceof Date ? issuedAtDate.toISOString() : new Date(issuedAtDate).toISOString();

  const receiptCore = {
    schema_version: A2A_COMPLETION_RECEIPT_SCHEMA,
    correlation_id: originalMsgId,
    original_message_id: originalMsgId,
    original_sender_id: originalSender,
    handled_by_recipient_id: handledBy,
    outcome: normalizedOutcome,
    outcome_detail: normalizedOutcomeDetail,
    checkpoint_id: checkpointId || run.checkpoint_id || null,
    workflow_state: workflowState || run.workflow_state || null,
    actor_id: String(actorId || "operator_dashboard").trim().slice(0, 120) || "operator_dashboard",
    reason: reason ? redactSecretMaterial(String(reason).trim()).slice(0, 400) : null,
    assigned_lane: run.action_payload?.assigned_lane || null,
    council_receipt_authority: run.action_payload?.receipt_authority || "rehearsal_receipt",
    council_receipt_sha256: run.action_payload?.council_receipt_sha256 || null,
    resolution_receipt_sha256: resolutionReceiptSha256 ? String(resolutionReceiptSha256) : null,
    authority: "local_operator_receipt",
    issued_at: issuedAt,
  };
  const receiptSha256 = sha256HexLower(stableJson(receiptCore));

  const effectivePrivateKey = ed25519PrivateKey || null;
  const effectiveSignerKeyId = String(signerKeyId || handledBy).trim();
  const effectiveSecret = String(signingSecret || a2aMailboxQueue?.secretKey || "").trim();

  let signOpts = null;
  if (effectivePrivateKey && effectiveSignerKeyId) {
    signOpts = {
      algorithm: "ed25519",
      privateKey: effectivePrivateKey,
      keyId: effectiveSignerKeyId,
      now: () => issuedAtDate,
    };
  } else if (effectiveSecret.length >= 32) {
    signOpts = {
      algorithm: "hmac-sha256",
      secretKey: effectiveSecret,
      keyId: effectiveSignerKeyId || handledBy,
      now: () => issuedAtDate,
    };
  }

  if (!signOpts) {
    if (unifiedAuditLedger) {
      unifiedAuditLedger.append({
        surface: "a2a_mailbox",
        eventType: "A2A_OUTBOUND_RECEIPT_UNAVAILABLE",
        correlationId: originalMsgId,
        trustZone,
        workflowState: receiptCore.workflow_state,
        status: "signing_key_unavailable",
        summary: `Failed closed issuing outbound A2A ${normalizedOutcome.toLowerCase()} receipt for '${originalMsgId}': signing key unavailable`,
        receiptSha256,
      });
    }
    return {
      ok: false,
      signed: false,
      code: "A2A_SIGNING_KEY_UNAVAILABLE",
      schema_version: A2A_COMPLETION_RECEIPT_SCHEMA,
      correlation_id: originalMsgId,
      recipient_id: originalSender,
      outcome: normalizedOutcome,
      receipt_sha256: receiptSha256,
    };
  }

  const outboundMsg = createA2AMessage({
    senderId: handledBy,
    recipientId: originalSender,
    messageType: "task_result",
    trustZone,
    priority: "normal",
    parentTaskId: originalMsgId,
    payload: {
      ...receiptCore,
      receipt_sha256: receiptSha256,
    },
    now: () => issuedAtDate,
  });

  let signedEnvelope;
  try {
    signedEnvelope = signA2AMessageEnvelope(outboundMsg, signOpts);
  } catch (err) {
    if (unifiedAuditLedger) {
      unifiedAuditLedger.append({
        surface: "a2a_mailbox",
        eventType: "A2A_OUTBOUND_RECEIPT_SIGNING_FAILED",
        correlationId: originalMsgId,
        trustZone,
        workflowState: receiptCore.workflow_state,
        status: "signing_failed",
        summary: `Failed closed signing outbound A2A ${normalizedOutcome.toLowerCase()} receipt for '${originalMsgId}': ${String(err?.message || "signing error").slice(0, 200)}`,
        receiptSha256,
      });
    }
    return {
      ok: false,
      signed: false,
      code: "A2A_SIGNING_FAILED",
      schema_version: A2A_COMPLETION_RECEIPT_SCHEMA,
      correlation_id: originalMsgId,
      recipient_id: originalSender,
      outcome: normalizedOutcome,
      receipt_sha256: receiptSha256,
    };
  }
  const envelopeSha256 = sha256HexLower(stableJson(signedEnvelope));
  const record = {
    schema_version: A2A_COMPLETION_RECEIPT_SCHEMA,
    correlation_id: originalMsgId,
    recipient_id: originalSender,
    sender_id: handledBy,
    outcome: normalizedOutcome,
    outcome_detail: normalizedOutcomeDetail,
    checkpoint_id: receiptCore.checkpoint_id,
    workflow_state: receiptCore.workflow_state,
    authority: receiptCore.authority,
    receipt_sha256: receiptSha256,
    envelope_sha256: envelopeSha256,
    signature_algorithm: signedEnvelope.signature_algorithm,
    signer_key_id: signedEnvelope.signer_key_id || null,
    issued_at: issuedAt,
    signed_envelope: signedEnvelope,
  };

  if (outboxPath) {
    durableAppendJsonl(path.resolve(String(outboxPath)), record);
  }

  if (unifiedAuditLedger) {
    unifiedAuditLedger.append({
      surface: "a2a_mailbox",
      eventType: auditEventType,
      correlationId: originalMsgId,
      trustZone,
      workflowState: receiptCore.workflow_state,
      status: normalizedOutcome.toLowerCase(),
      summary: `Issued signed outbound A2A ${normalizedOutcome.toLowerCase()} receipt to '${originalSender}' (${signedEnvelope.signature_algorithm})`,
      receiptSha256,
      metadata: {
        recipient_id: originalSender,
        sender_id: handledBy,
        outcome: normalizedOutcome,
        signature_algorithm: signedEnvelope.signature_algorithm,
        envelope_sha256: envelopeSha256,
      },
    });
  }

  return {
    ok: true,
    signed: true,
    ...record,
  };
}

/**
 * Reads persisted signed outbound A2A completion/rejection receipts from JSONL.
 */
export function readSignedOutboundA2AReceipts({
  outboxPath = null,
  correlationId = "",
  recipientId = "",
  limit = 50,
} = {}) {
  if (!outboxPath) return [];
  const resolved = path.resolve(String(outboxPath));
  if (!fs.existsSync(resolved)) return [];
  const targetCorr = String(correlationId || "").trim();
  const targetRecipient = String(recipientId || "").trim().toLowerCase();
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));

  const lines = fs.readFileSync(resolved, "utf8").split(/\r?\n/).filter(Boolean);
  const matched = [];
  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    if (targetCorr && String(parsed.correlation_id || "") !== targetCorr) continue;
    if (targetRecipient && String(parsed.recipient_id || "").toLowerCase() !== targetRecipient) continue;
    matched.push(parsed);
  }
  return matched.slice(-safeLimit).reverse();
}
