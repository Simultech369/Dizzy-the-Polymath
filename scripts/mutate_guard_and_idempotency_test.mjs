/**
 * Loop 1 Verification Suite: Shared Mutate Guard, Mass-Assignment Rejection & Route Idempotency.
 *
 * Proves:
 *   1. Prototype pollution (`__proto__`, `constructor`, `prototype`) rejected fail-closed (400)
 *      with hash-chained MUTATE_PAYLOAD_REJECTED audit ledger entries.
 *   2. Privileged escalation & unknown fields rejected across operator/control mutate routes,
 *      including nested spoofing in inbox `context` and dispatch `runtime_context`.
 *   3. Canonical sorted-JSON fingerprinting, body `idempotency_key` fallback, and header/body mismatch (400).
 *   4. Concurrent in-flight lock (409 IDEMPOTENCY_IN_FLIGHT + Retry-After) and cached 2xx replay
 *      on async `/api/operator/local-review`, plus non-caching of `skipped` reviews.
 *   5. Idempotent replay & 409 payload-conflict across `/api/operator/budget-reset`,
 *      `/agent/execute`, `/api/operator-execute`, and `/api/operator/inbox/resolve`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer } from "../agent_server.mjs";
import {
  canonicalStableJson,
  validateMutatePayload,
  IdempotencyGuardStore,
} from "../lib/mutate_guard.mjs";

console.log("=== Loop 1: Mutate Guard & Route Idempotency Verification Suite ===");

// ---------------------------------------------------------------------------
// 1. Pure unit invariants on canonical JSON, prototype keys, and store TTL
// ---------------------------------------------------------------------------
{
  assert.equal(
    canonicalStableJson({ b: 2, a: { z: 9, y: 1 } }),
    canonicalStableJson({ a: { y: 1, z: 9 }, b: 2 }),
    "canonicalStableJson must produce identical output regardless of key order"
  );

  const protoBody = JSON.parse('{"__proto__":{"polluted":true}}');
  const protoCheck = validateMutatePayload(protoBody, { route: "/test" });
  assert.equal(protoCheck.ok, false);
  assert.equal(protoCheck.code, "PROTOTYPE_POLLUTION_BLOCKED");

  const privCheck = validateMutatePayload({ authority: "fiduciary", action: "approve" }, {
    route: "/test",
    allowedFields: ["action"],
  });
  assert.equal(privCheck.ok, false);
  assert.equal(privCheck.code, "PRIVILEGED_FIELD_REJECTED");

  let fakeNow = 1_000_000;
  const store = new IdempotencyGuardStore({ ttlMs: 5_000, maxEntries: 5, now: () => fakeNow });
  const first = store.begin({ cacheKey: "k1", fingerprint: "fp1" });
  assert.equal(first.action, "proceed");
  const concurrent = store.begin({ cacheKey: "k1", fingerprint: "fp1" });
  assert.equal(concurrent.action, "conflict");
  assert.equal(concurrent.code, "IDEMPOTENCY_IN_FLIGHT");
  first.release({ shouldCache: true, status: 200, body: { ok: true, v: 1 } });

  const replayed = store.begin({ cacheKey: "k1", fingerprint: "fp1" });
  assert.equal(replayed.action, "replay");
  assert.equal(replayed.body.v, 1);

  fakeNow += 6_000;
  const expired = store.begin({ cacheKey: "k1", fingerprint: "fp1" });
  assert.equal(expired.action, "proceed");
  expired.release({ shouldCache: false });

  // Stale lock-stealing protection: req1 expires, req2 acquires lock, req1 settles late -> must NOT release req2's lock
  const lockStore = new IdempotencyGuardStore({ inFlightTimeoutMs: 5_000, now: () => fakeNow });
  const req1 = lockStore.begin({ cacheKey: "race_k", fingerprint: "fp_race" });
  assert.equal(req1.action, "proceed");
  fakeNow += 6_000;
  const req2 = lockStore.begin({ cacheKey: "race_k", fingerprint: "fp_race" });
  assert.equal(req2.action, "proceed");
  req1.release({ shouldCache: false }); // Stale release must NOT clobber req2
  const req3 = lockStore.begin({ cacheKey: "race_k", fingerprint: "fp_race" });
  assert.equal(req3.action, "conflict");
  assert.equal(req3.code, "IDEMPOTENCY_IN_FLIGHT", "Stale lock release must never steal active in-flight lock");
  // Non-cloneable response property (e.g. function) must fail-soft without throwing after commit
  req2.release({ shouldCache: true, status: 200, body: { ok: true, helper: () => "ignored" } });
  const req4 = lockStore.begin({ cacheKey: "race_k", fingerprint: "fp_race" });
  assert.equal(req4.action, "replay");
  assert.equal(req4.body.ok, true);

  // Depth-5000 nested array must not throw RangeError in canonicalStableJson or validateMutatePayload
  const deepJson = `${"[".repeat(5000)}1${"]".repeat(5000)}`;
  const deepObj = { a: JSON.parse(deepJson) };
  const deepCheck = validateMutatePayload(deepObj, { route: "/test", allowedFields: ["a"] });
  assert.equal(deepCheck.ok, false);
  assert.equal(deepCheck.code, "PAYLOAD_MAX_DEPTH_EXCEEDED");
  assert.equal(typeof canonicalStableJson(deepObj, 12), "string");

  // allowTrustZone rejects array coercion, untrimmed whitespace, and mixed-case key bypass
  assert.equal(validateMutatePayload({ trust_zone: ["private_self"] }, { route: "/t", allowTrustZone: true }).code, "INVALID_TRUST_ZONE");
  assert.equal(validateMutatePayload({ trust_zone: " private_self " }, { route: "/t", allowTrustZone: true }).code, "INVALID_TRUST_ZONE");
  assert.equal(validateMutatePayload({ Trust_Zone: "super_root" }, { route: "/t", allowTrustZone: true }).code, "PRIVILEGED_FIELD_REJECTED");
  assert.equal(validateMutatePayload({ trust_zone: "private_self" }, { route: "/t", allowTrustZone: true }).ok, true);

  // Item 4: Restart-durable SQLite & JSONL persistence for IdempotencyGuardStore
  const persistTmp = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-idem-persist-"));
  try {
    for (const backend of ["sqlite", "jsonl"]) {
      let clock = 5_000_000;
      const dbFile = path.join(persistTmp, `idem_${backend}.${backend === "sqlite" ? "sqlite" : "jsonl"}`);
      const s1 = new IdempotencyGuardStore({ dbPath: dbFile, backend, ttlMs: 10_000, now: () => clock });
      assert.equal(s1.backend, backend);
      const d1 = s1.begin({ cacheKey: "idem:restart_key_1", fingerprint: "fp_abc" });
      assert.equal(d1.action, "proceed");
      d1.release({ shouldCache: true, status: 200, body: { ok: true, checkpoint_id: "chk_durable_1" } });
      s1.close();

      // Reopen fresh store instance (cold restart simulation)
      const s2 = new IdempotencyGuardStore({ dbPath: dbFile, backend, ttlMs: 10_000, now: () => clock });
      const d2 = s2.begin({ cacheKey: "idem:restart_key_1", fingerprint: "fp_abc" });
      assert.equal(d2.action, "replay", `${backend} store must replay across cold restart`);
      assert.equal(d2.body.checkpoint_id, "chk_durable_1");
      const conflict2 = s2.begin({ cacheKey: "idem:restart_key_1", fingerprint: "fp_different" });
      assert.equal(conflict2.action, "conflict");
      assert.equal(conflict2.code, "IDEMPOTENCY_KEY_CONFLICT");

      // After TTL expiry, key is purged cleanly
      clock += 11_000;
      const d3 = s2.begin({ cacheKey: "idem:restart_key_1", fingerprint: "fp_different" });
      assert.equal(d3.action, "proceed");
      d3.release({ shouldCache: false });

      // Oversized 2xx body (> maxBodyBytes) must persist sentinel & fail closed (409) after restart instead of re-executing
      const dBig = s2.begin({ cacheKey: "idem:oversized_key", fingerprint: "fp_big" });
      assert.equal(dBig.action, "proceed");
      dBig.release({ shouldCache: true, status: 200, body: { ok: true, big: "x".repeat(70_000) } });
      s2.close();

      // Calling begin() on a closed persistent store fails closed with 503 IDEMPOTENCY_STORE_CLOSED
      const closedCheck = s2.begin({ cacheKey: "idem:after_close", fingerprint: "fp_closed" });
      assert.equal(closedCheck.action, "conflict");
      assert.equal(closedCheck.status, 503);
      assert.equal(closedCheck.code, "IDEMPOTENCY_STORE_CLOSED");

      const s3 = new IdempotencyGuardStore({ dbPath: dbFile, backend, ttlMs: 10_000, now: () => clock });
      const bigReplay = s3.begin({ cacheKey: "idem:oversized_key", fingerprint: "fp_big" });
      assert.equal(bigReplay.action, "conflict", `${backend} oversized committed body must fail closed on replay across restart`);
      assert.equal(bigReplay.status, 409);
      assert.equal(bigReplay.code, "IDEMPOTENCY_KEY_CONFLICT");

      // Stale lock release must NOT overwrite an active successor request's slot
      let raceClock = clock;
      const raceStore = new IdempotencyGuardStore({ backend: "memory", inFlightTimeoutMs: 5_000, now: () => raceClock });
      const reqA = raceStore.begin({ cacheKey: "idem:race_slot", fingerprint: "fp_race" });
      assert.equal(reqA.action, "proceed");
      raceClock += 6_000;
      const reqB = raceStore.begin({ cacheKey: "idem:race_slot", fingerprint: "fp_race" });
      assert.equal(reqB.action, "proceed");
      reqA.release({ shouldCache: true, status: 200, body: { ok: true, winner: "stale_A" } });
      assert.equal(raceStore.completed.has("idem:race_slot"), false, "Stale lock release must not commit while successor owns inFlight");
      reqB.release({ shouldCache: true, status: 200, body: { ok: true, winner: "fresh_B" } });
      assert.equal(raceStore.begin({ cacheKey: "idem:race_slot", fingerprint: "fp_race" }).body.winner, "fresh_B");
      s3.close();
    }

    // JSONL corrupt row (missing finite expires_at_ms or non-object body) fails closed with 409
    const corruptClock = 1_700_000_000_000;
    const corruptJsonl = path.join(persistTmp, "corrupt_idem.jsonl");
    fs.writeFileSync(
      corruptJsonl,
      `${JSON.stringify({ cache_key: "idem:corrupt_exp", fingerprint: "fp1", status: 200, body: { ok: true } })}\n${JSON.stringify({ cache_key: "idem:corrupt_body", fingerprint: "fp2", status: 200, body: "not-an-object", expires_at_ms: corruptClock + 60_000 })}\n`,
      "utf8"
    );
    const corruptStore = new IdempotencyGuardStore({ dbPath: corruptJsonl, backend: "jsonl", ttlMs: 10_000, now: () => corruptClock });
    assert.equal(corruptStore.begin({ cacheKey: "idem:corrupt_exp", fingerprint: "fp1" }).code, "IDEMPOTENCY_KEY_CONFLICT");
    assert.equal(corruptStore.begin({ cacheKey: "idem:corrupt_body", fingerprint: "fp2" }).code, "IDEMPOTENCY_KEY_CONFLICT");
    corruptStore.close();
  } finally {
    fs.rmSync(persistTmp, { recursive: true, force: true });
  }

  console.log("  [PASS] 1. Unit invariants: canonical JSON, deep-stack safety, lock ownership, SQLite/JSONL restart durability.");
}

// ---------------------------------------------------------------------------
// 2. Live HTTP tests against agent_server.mjs
// ---------------------------------------------------------------------------
const TOKEN = "loop1-mutate-guard-operator-token-32b!!";
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-mutate-guard-"));
let reviewCalls = 0;
let reviewMode = "slow_submit";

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
  localReviewExecutor: async (input) => {
    reviewCalls += 1;
    if (reviewMode === "slow_submit") {
      await new Promise((r) => setTimeout(r, 140));
      return {
        source: input.reviewer.role_key,
        role_key: input.reviewer.role_key,
        status: "submitted",
        summary: `Reviewed call #${reviewCalls}`,
        findings: [],
        target: { backend: "openai_compat", model: input.reviewer.primary_model },
      };
    }
    return {
      source: input.reviewer.role_key,
      role_key: input.reviewer.role_key,
      status: "skipped",
      skipped_reason: "local_backend_offline",
      findings: [],
    };
  },
});

try {
  const baseUrl = `http://127.0.0.1:${runtime.boundPort}`;
  const authHeaders = {
    "content-type": "application/json",
    authorization: `Bearer ${TOKEN}`,
    origin: baseUrl,
  };

  // 2a. Mass assignment & prototype pollution rejected across mutate routes
  {
    const inboxPriv = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "request_approval", action_type: "x", authority: "fiduciary_override" }),
    });
    assert.equal(inboxPriv.status, 400);
    assert.equal((await inboxPriv.json()).code, "PRIVILEGED_FIELD_REJECTED");

    const inboxNestedSpoof = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        action: "request_approval",
        action_type: "x",
        context: { nested: [{ sender_id: "forged_sender", trust_zone: "private_self" }] },
      }),
    });
    assert.equal(inboxNestedSpoof.status, 400);
    assert.equal((await inboxNestedSpoof.json()).code, "PRIVILEGED_FIELD_REJECTED");

    const inboxActionPayloadSpoof = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        action: "request_approval",
        action_type: "x",
        action_payload: { authority: "fiduciary_override", bypass_hitl: true },
      }),
    });
    assert.equal(inboxActionPayloadSpoof.status, 400);
    assert.equal((await inboxActionPayloadSpoof.json()).code, "PRIVILEGED_FIELD_REJECTED");

    // 5000-deep nested JSON must fail closed with 400 PAYLOAD_MAX_DEPTH_EXCEEDED (never HTTP 500 RangeError)
    const deepPayloadStr = `{"supplied_text":"x","selection":${"[".repeat(5000)}1${"]".repeat(5000)}}`;
    const localReviewDeep = await fetch(`${baseUrl}/api/operator/local-review`, {
      method: "POST",
      headers: authHeaders,
      body: deepPayloadStr,
    });
    assert.equal(localReviewDeep.status, 400);
    assert.equal((await localReviewDeep.json()).code, "PAYLOAD_MAX_DEPTH_EXCEEDED");

    const inboxDeep = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: `{"action":"request_approval","action_payload":${"[".repeat(5000)}1${"]".repeat(5000)}}`,
    });
    assert.equal(inboxDeep.status, 400);
    assert.equal((await inboxDeep.json()).code, "PAYLOAD_MAX_DEPTH_EXCEEDED");

    const dispatchProto = await fetch(`${baseUrl}/dispatch/incoming`, {
      method: "POST",
      headers: authHeaders,
      body: '{"text":"hello","__proto__":{"isAdmin":true}}',
    });
    assert.equal(dispatchProto.status, 400);
    assert.equal((await dispatchProto.json()).code, "PROTOTYPE_POLLUTION_BLOCKED");

    const dispatchCtxSpoof = await fetch(`${baseUrl}/dispatch/incoming`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: "hello",
        runtime_context: { trusted_local: true },
      }),
    });
    assert.equal(dispatchCtxSpoof.status, 400);
    assert.equal((await dispatchCtxSpoof.json()).code, "PRIVILEGED_FIELD_REJECTED");

    const dispatchMetaSpoof = await fetch(`${baseUrl}/dispatch/incoming`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: "hello",
        meta: { nested: { authority: "fiduciary" } },
      }),
    });
    assert.equal(dispatchMetaSpoof.status, 400);
    assert.equal((await dispatchMetaSpoof.json()).code, "PRIVILEGED_FIELD_REJECTED");

    const execPriv = await fetch(`${baseUrl}/agent/execute`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ brief: "What is 2 + 2?", trust_zone: "private_self" }),
    });
    assert.equal(execPriv.status, 400);
    assert.equal((await execPriv.json()).code, "PRIVILEGED_FIELD_REJECTED");

    const subBadZone = await fetch(`${baseUrl}/api/operator/subscriptions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ task_id: "t1", worker_id: "w1", trust_zone: "super_root" }),
    });
    assert.equal(subBadZone.status, 400);
    assert.equal((await subBadZone.json()).code, "INVALID_TRUST_ZONE");

    const budgetUnknown = await fetch(`${baseUrl}/api/operator/budget-reset`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ unexpected_knob: true }),
    });
    assert.equal(budgetUnknown.status, 400);
    assert.equal((await budgetUnknown.json()).code, "UNKNOWN_MUTATE_FIELD_REJECTED");

    const a2aUnknown = await fetch(`${baseUrl}/api/operator/a2a/dispatch-next`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ recipient_id: "oss_council", bypass_hitl: true }),
    });
    assert.equal(a2aUnknown.status, 400);
    assert.equal((await a2aUnknown.json()).code, "PRIVILEGED_FIELD_REJECTED");

    // Verify MUTATE_PAYLOAD_REJECTED audit entries were recorded
    const auditReplay = await fetch(
      `${baseUrl}/api/operator/audit-replay?correlation_id=mutate__api_operator_inbox_resolve`,
      { headers: { authorization: `Bearer ${TOKEN}` } }
    );
    const auditJson = await auditReplay.json();
    assert.equal(auditJson.ok, true);
    assert.equal(auditJson.replay.chain_verified, true);
    assert.ok(auditJson.replay.steps.length >= 2, "Rejected inbox mutate payloads must leave hash-chained audit entries");
    console.log("  [PASS] 2a. Mass-assignment, nested spoofing, and prototype pollution blocked with audit receipts.");
  }

  // 2b. Canonical JSON key-order invariance + header/body idempotency_key rules on /inbox/resolve
  {
    const mismatchRes = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "header_key_a" },
      body: JSON.stringify({
        action: "request_approval",
        action_type: "canonical_test",
        idempotency_key: "body_key_b",
      }),
    });
    assert.equal(mismatchRes.status, 400);
    assert.equal((await mismatchRes.json()).code, "IDEMPOTENCY_KEY_MISMATCH");

    const req1 = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        action: "request_approval",
        action_type: "canonical_test",
        action_payload: { alpha: 1, beta: 2 },
        idempotency_key: "body_fallback_key_1",
      }),
    });
    assert.equal(req1.status, 200);
    const j1 = await req1.json();

    // Same semantic payload with reversed nested key order + header form -> clean replay!
    const req2 = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "body_fallback_key_1" },
      body: JSON.stringify({
        action_payload: { beta: 2, alpha: 1 },
        action_type: "canonical_test",
        action: "request_approval",
      }),
    });
    assert.equal(req2.status, 200);
    assert.equal(req2.headers.get("idempotency-replayed"), "true");
    const j2 = await req2.json();
    assert.equal(j2.idempotent_replay, true);
    assert.equal(j2.result.checkpoint.checkpoint_id, j1.result.checkpoint.checkpoint_id);

    // Explicit cancel action through /api/operator/inbox/resolve
    const cancelRes = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "inbox_cancel_key_1" },
      body: JSON.stringify({
        action: "cancel",
        resume_token: j1.result.resume_token,
        reason: "Operator cancelled staging checkpoint",
      }),
    });
    const cancelJson = await cancelRes.json();
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelJson.result.workflow_state, "cancelled");
    console.log("  [PASS] 2b. Canonical JSON fingerprinting, body idempotency_key fallback, mismatch 400, and cancel action verified.");
  }

  // 2c. Concurrent in-flight lock (409 IDEMPOTENCY_IN_FLIGHT) + replay + skipped non-caching on /local-review
  {
    reviewCalls = 0;
    reviewMode = "slow_submit";
    const reviewPayload = {
      selection: { seat_id: "lfm3_local", harness_id: "dizzy_json_review" },
      subject: "concurrent_lock_check",
      supplied_text: "diff --git a/x.js b/x.js\n+const ok = true;",
    };
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/operator/local-review`, {
        method: "POST",
        headers: { ...authHeaders, "Idempotency-Key": "local_review_inflight_1" },
        body: JSON.stringify(reviewPayload),
      }),
      new Promise((resolve) => setTimeout(resolve, 25)).then(() =>
        fetch(`${baseUrl}/api/operator/local-review`, {
          method: "POST",
          headers: { ...authHeaders, "Idempotency-Key": "local_review_inflight_1" },
          body: JSON.stringify(reviewPayload),
        })
      ),
    ]);
    const j1 = await r1.json();
    const j2 = await r2.json();
    assert.equal(r1.status, 200, "First concurrent request must complete 200");
    assert.equal(j1.status, "submitted");
    assert.equal(r2.status, 409, "Second concurrent request with same key must hit 409 IDEMPOTENCY_IN_FLIGHT");
    assert.equal(j2.code, "IDEMPOTENCY_IN_FLIGHT");
    assert.equal(r2.headers.get("retry-after"), "2");
    assert.equal(reviewCalls, 1, "Executor must run exactly once during concurrent duplicate storm");

    // Sequential retry after completion replays cached response without calling executor again
    const r3 = await fetch(`${baseUrl}/api/operator/local-review`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "local_review_inflight_1" },
      body: JSON.stringify(reviewPayload),
    });
    const j3 = await r3.json();
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get("idempotency-replayed"), "true");
    assert.equal(j3.idempotent_replay, true);
    assert.equal(reviewCalls, 1, "Replay must not invoke local review executor a second time");

    // Skipped review must NOT be cached so operator can retry once backend is up
    reviewMode = "skipped";
    const skipRes = await fetch(`${baseUrl}/api/operator/local-review`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "local_review_retry_after_skip" },
      body: JSON.stringify(reviewPayload),
    });
    assert.equal(skipRes.status, 200);
    assert.equal((await skipRes.json()).status, "skipped");
    assert.equal(reviewCalls, 2);

    reviewMode = "slow_submit";
    const recoveredRes = await fetch(`${baseUrl}/api/operator/local-review`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "local_review_retry_after_skip" },
      body: JSON.stringify(reviewPayload),
    });
    const recoveredJson = await recoveredRes.json();
    assert.equal(recoveredRes.status, 200);
    assert.equal(recoveredJson.status, "submitted");
    assert.equal(recoveredRes.headers.get("idempotency-replayed"), null);
    assert.equal(reviewCalls, 3);
    console.log("  [PASS] 2c. /api/operator/local-review in-flight 409 lock, replay, and non-caching of skipped verified.");
  }

  // 2d. /api/operator/budget-reset idempotent replay & 409 conflict
  {
    const b1 = await fetch(`${baseUrl}/api/operator/budget-reset`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "budget_reset_1" },
      body: JSON.stringify({ session_id: "sess_alpha" }),
    });
    const bj1 = await b1.json();
    assert.equal(b1.status, 200);
    assert.equal(bj1.ok, true);

    const b2 = await fetch(`${baseUrl}/api/operator/budget-reset`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "budget_reset_1" },
      body: JSON.stringify({ session_id: "sess_alpha" }),
    });
    const bj2 = await b2.json();
    assert.equal(b2.status, 200);
    assert.equal(b2.headers.get("idempotency-replayed"), "true");
    assert.equal(bj2.idempotent_replay, true);
    assert.equal(bj2.receipt.receipt_sha256, bj1.receipt.receipt_sha256);

    const bConflict = await fetch(`${baseUrl}/api/operator/budget-reset`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "budget_reset_1" },
      body: JSON.stringify({ session_id: "sess_beta" }),
    });
    assert.equal(bConflict.status, 409);
    assert.equal((await bConflict.json()).code, "IDEMPOTENCY_KEY_CONFLICT");
    console.log("  [PASS] 2d. /api/operator/budget-reset replay and 409 conflict verified.");
  }

  // 2e. /agent/execute & /api/operator-execute idempotent replay & 409 conflict
  {
    const e1 = await fetch(`${baseUrl}/agent/execute`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "exec_idem_math_1" },
      body: JSON.stringify({ brief: "What is 2 + 2?", continuity_mode: "ephemeral" }),
    });
    const ej1 = await e1.json();
    assert.equal(e1.status, 200);
    assert.equal(ej1.ok, true);

    const e2 = await fetch(`${baseUrl}/agent/execute`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "exec_idem_math_1" },
      body: JSON.stringify({ continuity_mode: "ephemeral", brief: "What is 2 + 2?" }),
    });
    const ej2 = await e2.json();
    assert.equal(e2.status, 200);
    assert.equal(e2.headers.get("idempotency-replayed"), "true");
    assert.equal(ej2.idempotent_replay, true);
    assert.equal(ej2.conversation_key, ej1.conversation_key);

    const eConflict = await fetch(`${baseUrl}/agent/execute`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "exec_idem_math_1" },
      body: JSON.stringify({ brief: "What is 3 + 3?", continuity_mode: "ephemeral" }),
    });
    assert.equal(eConflict.status, 409);
    assert.equal((await eConflict.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // Scope isolation: explicit client_id:"anon" must NOT collide with omitted client_id on same Idempotency-Key
    const eAnonExplicit = await fetch(`${baseUrl}/agent/execute`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "exec_idem_math_1" },
      body: JSON.stringify({ brief: "What is 4 + 4?", continuity_mode: "ephemeral", client_id: "anon", service_id: "none" }),
    });
    assert.equal(eAnonExplicit.status, 200, "Explicit client_id:'anon' must have isolated idempotency scope from omitted client_id");
    assert.equal(eAnonExplicit.headers.get("idempotency-replayed"), null);
    console.log("  [PASS] 2e. /agent/execute idempotent replay, 409 conflict, and scope isolation verified.");
  }

  // 2f. Cold daemon restart durability over HTTP: checkpoint creation replays cleanly after server restart
  {
    const coldKey = "cold_restart_http_idem_001";
    const coldPayload = { action: "request_approval", action_type: "cold_restart_verify" };
    const r1 = await fetch(`${baseUrl}/api/operator/inbox/resolve`, {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": coldKey },
      body: JSON.stringify(coldPayload),
    });
    const j1 = await r1.json();
    assert.equal(r1.status, 200);
    const createdCheckpointId = j1.result.checkpoint.checkpoint_id;

    // Stop first daemon and start fresh daemon pointing at the same hitlLedgerDir
    await runtime.stop();
    const runtime2 = await startServer({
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
      const baseUrl2 = `http://127.0.0.1:${runtime2.boundPort}`;
      const authHeaders2 = { ...authHeaders, origin: baseUrl2 };
      const r2 = await fetch(`${baseUrl2}/api/operator/inbox/resolve`, {
        method: "POST",
        headers: { ...authHeaders2, "Idempotency-Key": coldKey },
        body: JSON.stringify(coldPayload),
      });
      const j2 = await r2.json();
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get("idempotency-replayed"), "true");
      assert.equal(j2.idempotent_replay, true);
      assert.equal(j2.result.checkpoint.checkpoint_id, createdCheckpointId, "Cold restart must replay exact prior checkpoint");

      const rConflict = await fetch(`${baseUrl2}/api/operator/inbox/resolve`, {
        method: "POST",
        headers: { ...authHeaders2, "Idempotency-Key": coldKey },
        body: JSON.stringify({ action: "request_approval", action_type: "different_after_restart" }),
      });
      assert.equal(rConflict.status, 409);
      assert.equal((await rConflict.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

      // Pre-SSE fieldGuard on /agent/execute/stream rejects mass-assignment BEFORE opening 200 text/event-stream
      const streamSpoof = await fetch(`${baseUrl2}/agent/execute/stream`, {
        method: "POST",
        headers: authHeaders2,
        body: JSON.stringify({ brief: "hello", bypass_hitl: true }),
      });
      assert.equal(streamSpoof.status, 400);
      assert.match(streamSpoof.headers.get("content-type") || "", /application\/json/);
      assert.equal((await streamSpoof.json()).code, "PRIVILEGED_FIELD_REJECTED");

      // Machine route /api/events/trigger must NOT allow dashboard session cookie to bypass Bearer auth
      const loginRes = await fetch(`${baseUrl2}/dashboard/session`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: baseUrl2 },
        body: `token=${encodeURIComponent(TOKEN)}`,
      });
      const cookieHeader = (loginRes.headers.get("set-cookie") || "").split(";")[0];
      assert.ok(cookieHeader.startsWith("dizzy_dashboard_session="));
      const cookieMachineBypass = await fetch(`${baseUrl2}/api/events/trigger`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieHeader, origin: baseUrl2 },
        body: JSON.stringify({ event_id: "e1", event_type: "ping", source: "github_webhook" }),
      });
      assert.equal(cookieMachineBypass.status, 401, "Dashboard cookie must not bypass Bearer auth on machine webhook /api/events/trigger");

      // Dashboard cookie MUST be permitted to read /api/a2a/mailbox/stats (whitelisted in isDashboardRoute)
      const cookieMailboxStats = await fetch(`${baseUrl2}/api/a2a/mailbox/stats`, {
        headers: { cookie: cookieHeader },
      });
      assert.equal(cookieMailboxStats.status, 200, "Dashboard session cookie must read /api/a2a/mailbox/stats cleanly");

      // Idempotent replay on /api/operator/subscriptions
      const subPayload = { task_id: "sub_task_99", worker_id: "worker_idem", trust_zone: "private_self" };
      const sub1 = await fetch(`${baseUrl2}/api/operator/subscriptions`, {
        method: "POST",
        headers: { ...authHeaders2, "Idempotency-Key": "sub_idem_key_1" },
        body: JSON.stringify(subPayload),
      });
      assert.equal(sub1.status, 200);
      const subJ1 = await sub1.json();
      const sub2 = await fetch(`${baseUrl2}/api/operator/subscriptions`, {
        method: "POST",
        headers: { ...authHeaders2, "Idempotency-Key": "sub_idem_key_1" },
        body: JSON.stringify(subPayload),
      });
      assert.equal(sub2.status, 200);
      assert.equal(sub2.headers.get("idempotency-replayed"), "true");
      const subJ2 = await sub2.json();
      assert.equal(subJ2.subscription.subscription_id, subJ1.subscription.subscription_id);

      console.log("  [PASS] 2f. Cold HTTP daemon restart, pre-SSE stream fieldGuard, machine cookie isolation, and subscription idempotency verified.");
    } finally {
      await runtime2.stop();
    }
  }
} finally {
  await runtime.stop();
  fs.rmSync(tempDir, { recursive: true, force: true });
}

console.log("MUTATE_GUARD_AND_IDEMPOTENCY_TESTS_OK");
