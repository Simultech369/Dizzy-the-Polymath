/**
 * Slice 3 & 4 Verification Suite:
 * 1. Graceful shutdown (SIGTERM / SIGINT) single-fire idempotency & runtime stop
 * 2. POST /api/operator/inbox/resolve Idempotency-Key validation, replay deduplication,
 *    payload-mismatch 409 conflict rejection, and non-caching of 409 state errors
 * 3. Audit replay verifies no duplicate CHECKPOINT_APPROVED or CHECKPOINT_RESUMED entries on retry
 */

import assert from "node:assert/strict";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer, installGracefulShutdown } from "../agent_server.mjs";

console.log("=== Graceful Shutdown & Operator Inbox Idempotency Test Suite ===");

// ---------------------------------------------------------------------------
// Test 1: installGracefulShutdown handles SIGTERM / SIGINT once & drains stop()
// ---------------------------------------------------------------------------
{
  const fakeProcess = new EventEmitter();
  let stopCalls = 0;
  const exitCodes = [];
  const started = {
    stop: async () => {
      stopCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
    },
  };

  const handle = installGracefulShutdown(started, {
    processRef: fakeProcess,
    timeoutMs: 2000,
    onExit: (code) => exitCodes.push(code),
    logger: { log() {}, error() {} },
  });

  // Fire SIGTERM and SIGINT back-to-back; stop() must run exactly once
  fakeProcess.emit("SIGTERM");
  fakeProcess.emit("SIGINT");
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(stopCalls, 1, "Graceful shutdown must invoke stop() exactly once");
  assert.deepEqual(exitCodes, [0], "Graceful shutdown must exit with code 0 after clean stop");
  handle.detach();
  assert.equal(fakeProcess.listenerCount("SIGTERM"), 0, "detach() must remove SIGTERM listener");
  assert.equal(fakeProcess.listenerCount("SIGINT"), 0, "detach() must remove SIGINT listener");
  console.log("  [PASS] 1. SIGTERM/SIGINT graceful shutdown drains cleanly once and exits 0.");
}

// ---------------------------------------------------------------------------
// Test 2: POST /api/operator/inbox/resolve Idempotency-Key enforcement
// ---------------------------------------------------------------------------
const TOKEN = "slice3-idempotency-operator-token-32bytes!!";
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-inbox-idem-"));
const runtime = await startServer({
  port: 0,
  bindHost: "127.0.0.1",
  dashboardEnabled: true,
  authToken: TOKEN,
  publicSurfaceMode: "closed",
  redisUrl: "",
  auditLedgerPath: path.join(tempDir, "unified_audit_ledger.jsonl"),
  hitlLedgerDir: path.join(tempDir, "hitl"),
  hitlSecret: TOKEN,
});

try {
  const baseUrl = `http://127.0.0.1:${runtime.boundPort}`;
  const baseHeaders = {
    "content-type": "application/json",
    authorization: `Bearer ${TOKEN}`,
    origin: baseUrl,
  };

  // 2a. Invalid Idempotency-Key header rejected with 400
  {
    const res = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: { ...baseHeaders, "Idempotency-Key": "invalid key with spaces" },
      body: JSON.stringify({ action: "request_approval", action_type: "idem_test" }),
    });
    const json = await res.json();
    assert.equal(res.status, 400);
    assert.equal(json.code, "INVALID_IDEMPOTENCY_KEY");
    console.log("  [PASS] 2a. Invalid Idempotency-Key rejected with 400 INVALID_IDEMPOTENCY_KEY.");
  }

  // 2b. Create a checkpoint with Idempotency-Key and replay it
  const createKey = "inbox_create_key_001";
  const createBody = {
    action: "request_approval",
    action_type: "slice3_idempotent_gate",
    action_payload: { target: "docs/a2a_council_hitl_walkthrough.md" },
  };
  const create1Res = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
    method: "POST",
    headers: { ...baseHeaders, "Idempotency-Key": createKey },
    body: JSON.stringify(createBody),
  });
  const create1Json = await create1Res.json();
  assert.equal(create1Res.status, 200);
  const resumeToken = create1Json.result.resume_token;
  const checkpointId = create1Json.result.checkpoint.checkpoint_id;
  assert.ok(resumeToken.startsWith("hitl_tok_"));

  const create2Res = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
    method: "POST",
    headers: { ...baseHeaders, "Idempotency-Key": createKey },
    body: JSON.stringify(createBody),
  });
  const create2Json = await create2Res.json();
  assert.equal(create2Res.status, 200);
  assert.equal(create2Res.headers.get("idempotency-replayed"), "true");
  assert.equal(create2Json.idempotent_replay, true);
  assert.equal(create2Json.result.checkpoint.checkpoint_id, checkpointId, "Replay must return identical checkpoint");
  console.log("  [PASS] 2b. Duplicate request_approval with identical Idempotency-Key replayed cleanly.");

  // 2c. Reusing same Idempotency-Key with different payload fails closed with 409
  {
    const conflictRes = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: { ...baseHeaders, "Idempotency-Key": createKey },
      body: JSON.stringify({
        action: "request_approval",
        action_type: "different_action_type",
      }),
    });
    const conflictJson = await conflictRes.json();
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictJson.code, "IDEMPOTENCY_KEY_CONFLICT");
    console.log("  [PASS] 2c. Reused Idempotency-Key with mismatched payload rejected with 409.");
  }

  // 2d. Premature resume (409 ILLEGAL_STATE_TRANSITION) is NOT poisoned into idempotency cache
  const resumeKey = "inbox_resume_key_001";
  {
    const prematureRes = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: { ...baseHeaders, "Idempotency-Key": resumeKey },
      body: JSON.stringify({ action: "resume", resume_token: resumeToken }),
    });
    assert.equal(prematureRes.status, 409, "Premature resume before approve must fail closed with 409");
  }

  // 2e. Approve with Idempotency-Key twice (simulating double-click) -> second returns cached 200 without duplicate audit entry
  const approveKey = "inbox_approve_key_001";
  const approveBody = {
    action: "approve",
    resume_token: resumeToken,
    approver_id: "simul_operator",
    reason: "Double-click resilience test",
  };
  const app1Res = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
    method: "POST",
    headers: { ...baseHeaders, "Idempotency-Key": approveKey },
    body: JSON.stringify(approveBody),
  });
  const app1Json = await app1Res.json();
  assert.equal(app1Res.status, 200);
  assert.equal(app1Json.result.workflow_state, "approved");

  const app2Res = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
    method: "POST",
    headers: { ...baseHeaders, "Idempotency-Key": approveKey },
    body: JSON.stringify(approveBody),
  });
  const app2Json = await app2Res.json();
  assert.equal(app2Res.status, 200);
  assert.equal(app2Res.headers.get("idempotency-replayed"), "true");
  assert.equal(app2Json.idempotent_replay, true);
  assert.equal(app2Json.result.workflow_state, "approved");

  // 2f. Retry resume with same resumeKey now succeeds (409 wasn't cached) and double-submit replays cleanly
  const res1Res = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
    method: "POST",
    headers: { ...baseHeaders, "Idempotency-Key": resumeKey },
    body: JSON.stringify({ action: "resume", resume_token: resumeToken }),
  });
  const res1Json = await res1Res.json();
  assert.equal(res1Res.status, 200);
  assert.equal(res1Json.result.workflow_state, "resumed");

  const res2Res = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
    method: "POST",
    headers: { ...baseHeaders, "Idempotency-Key": resumeKey },
    body: JSON.stringify({ action: "resume", resume_token: resumeToken }),
  });
  const res2Json = await res2Res.json();
  assert.equal(res2Res.status, 200);
  assert.equal(res2Json.idempotent_replay, true);

  // 2g. Audit replay confirms exactly 3 unique events (CREATED -> APPROVED -> RESUMED), zero duplicates
  const replayRes = await fetch(
    `${baseUrl}/api/operator/audit-replay?correlation_id=${encodeURIComponent(checkpointId)}`,
    { headers: { authorization: `Bearer ${TOKEN}` } }
  );
  const replayJson = await replayRes.json();
  assert.equal(replayJson.ok, true);
  assert.equal(replayJson.replay.chain_verified, true);
  assert.deepEqual(
    replayJson.replay.steps.map((s) => s.event_type),
    ["CHECKPOINT_CREATED", "CHECKPOINT_APPROVED", "CHECKPOINT_RESUMED"],
    "Idempotent replays must not append duplicate audit ledger entries"
  );
  console.log("  [PASS] 2d-2g. Double-approve/double-resume replayed cleanly with 0 duplicate audit entries.");
} finally {
  await runtime.stop();
  fs.rmSync(tempDir, { recursive: true, force: true });
}

console.log("SHUTDOWN_AND_INBOX_IDEMPOTENCY_TESTS_OK");
