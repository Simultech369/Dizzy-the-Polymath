/**
 * Persistent A2A Replay-Nonce Window Test Suite.
 *
 * Verifies:
 *   1. SQLite backend restart durability, TTL expiry/pruning, namespace isolation,
 *      fail-closed capacity exhaustion, and zero plaintext nonce leakage on disk.
 *   2. JSONL fallback backend restart durability, TTL expiry/pruning, compaction,
 *      fail-closed capacity exhaustion, and zero plaintext nonce leakage on disk.
 *   3. End-to-end live daemon cold-restart replay defense across BOTH:
 *      - HTTP ingress nonce replay (`x-a2a-nonce` -> 401 Replayed nonce rejected)
 *      - Inner signed envelope nonce replay with fresh HTTP headers (-> 400 Replay attack detected)
 *      - Non-leaky `/api/a2a/mailbox/stats` `replay_window` telemetry
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer } from "../agent_server.mjs";
import { generateA2ASignature } from "../lib/a2a_boundary_guard.mjs";
import { createA2AMessage, signA2AMessageEnvelope } from "../lib/a2a_mailbox_bridge.mjs";
import {
  A2A_REPLAY_WINDOW_SCHEMA,
  A2AReplayWindowStore,
} from "../lib/a2a_replay_window_store.mjs";

console.log("=== Persistent A2A Replay-Nonce Window Test Suite ===");

async function runBackendContractTests(backend) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `dizzy-a2a-replay-${backend}-`));
  try {
    let clockMs = 1_750_000_000_000;
    const nowMs = () => clockMs;
    const storePath = path.join(tmp, backend === "sqlite" ? "replay.sqlite" : "replay.jsonl");

    const store1 = new A2AReplayWindowStore({
      dbPath: storePath,
      backend,
      defaultTtlMs: 60_000,
      maxEntries: 3,
      nowMs,
    });
    assert.equal(store1.backend, backend);

    const secretNonce = "super_unique_nonce_alpha_998877";
    assert.equal(store1.has("ingress", secretNonce), false);
    const first = store1.remember("ingress", secretNonce, { signedTimestampMs: clockMs });
    assert.equal(first.ok, true);
    assert.equal(first.replayed, false);
    assert.equal(store1.has("ingress", secretNonce), true);

    // Same nonce in same namespace is rejected as replay
    const dup = store1.remember("ingress", secretNonce, { signedTimestampMs: clockMs });
    assert.equal(dup.ok, false);
    assert.equal(dup.replayed, true);

    // Separate namespace does not collide
    assert.equal(store1.has("envelope", secretNonce), false);
    const envFirst = store1.remember("envelope", secretNonce, { signedTimestampMs: clockMs });
    assert.equal(envFirst.ok, true);
    assert.equal(store1.count(), 2);

    // Fill to maxEntries (3) and verify fail-closed capacity exhaustion
    assert.equal(store1.remember("ingress", "nonce_cap_slot_3", { signedTimestampMs: clockMs }).ok, true);
    assert.throws(
      () => store1.remember("ingress", "nonce_cap_overflow_4", { signedTimestampMs: clockMs }),
      /Nonce cache exhausted/,
    );

    const stats1 = store1.getStats();
    assert.equal(stats1.schema_version, A2A_REPLAY_WINDOW_SCHEMA);
    assert.equal(stats1.backend, backend);
    assert.equal(stats1.persistent, true);
    assert.equal(stats1.active_entries, 3);
    assert.equal(stats1.ingress_entries, 2);
    assert.equal(stats1.envelope_entries, 1);

    // Close store #1 -> verify fail-closed after close and zero plaintext nonce on disk
    store1.close();
    assert.equal(store1.getStats().closed, true);
    assert.throws(() => store1.remember("ingress", "after_close_nonce"), /closed/i);
    const rawOnDisk = fs.readFileSync(storePath);
    assert.equal(
      rawOnDisk.includes(Buffer.from(secretNonce, "utf8")),
      false,
      `[${backend}] Raw nonce must never be written in plaintext on disk`,
    );

    // For JSONL backend, append a malformed line to verify resilient hydration
    if (backend === "jsonl") {
      fs.appendFileSync(storePath, "{broken_json_line\n", "utf8");
    }

    // Reopen store #2 at same path (simulating daemon cold restart within TTL)
    const store2 = new A2AReplayWindowStore({
      dbPath: storePath,
      backend,
      defaultTtlMs: 60_000,
      maxEntries: 3,
      nowMs,
    });
    assert.equal(store2.has("ingress", secretNonce), true, `[${backend}] Ingress nonce must persist across restart`);
    assert.equal(store2.has("envelope", secretNonce), true, `[${backend}] Envelope nonce must persist across restart`);
    assert.equal(store2.remember("ingress", secretNonce).ok, false);

    // Advance clock past TTL -> expired nonces prune cleanly and free capacity
    clockMs += 61_000;
    const pruned = store2.prune();
    assert.equal(pruned.pruned, 3);
    assert.equal(store2.has("ingress", secretNonce), false);
    assert.equal(store2.count(), 0);
    assert.equal(store2.remember("ingress", "post_expiry_fresh_nonce").ok, true);
    assert.equal(store2.has("ingress", "post_expiry_fresh_nonce"), true, `[${backend}] Fresh nonce without explicit opts must stay unexpired`);
    assert.equal(store2.count("ingress"), 1);

    // Adapter add() without explicit opts must also persist as unexpired
    const envAdapter = store2.asEnvelopeSeenNonces();
    assert.equal(envAdapter.add("sender_a:no_opts_nonce").ok, true);
    assert.equal(envAdapter.has("sender_a:no_opts_nonce"), true);
    assert.equal(store2.count("envelope"), 1);

    if (backend === "jsonl") {
      store2.compact();
      const compactedLines = fs.readFileSync(storePath, "utf8").split(/\r?\n/).filter(Boolean);
      assert.equal(compactedLines.length, 2, "JSONL compaction must retain only unexpired entries (and drop malformed/expired lines)");
    }

    store2.close();
    console.log(`  [PASS] Backend '${backend}': restart persistence, TTL pruning, namespace isolation, fail-closed cap, zero plaintext leakage.`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

await runBackendContractTests("sqlite");
await runBackendContractTests("jsonl");

// 3. Live HTTP daemon cold-restart replay defense (both ingress header nonce & inner envelope nonce)
{
  const A2A_SECRET = "persistent-replay-window-live-secret-32b!!";
  const OPERATOR_TOKEN = "persistent-replay-window-operator-32b!!";
  const runtimeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-a2a-replay-live-"));
  const hitlDir = path.join(runtimeTmp, "hitl");
  const auditPath = path.join(runtimeTmp, "audit.jsonl");

  const makeSignedEnvelope = (msgId) => {
    const msg = createA2AMessage({
      id: msgId,
      senderId: "subagent_researcher",
      recipientId: "oss_council",
      messageType: "task_delegation",
      trustZone: "trusted_collaborator",
      payload: { task: "replay_window_check", ref: msgId },
    });
    return signA2AMessageEnvelope(msg, {
      algorithm: "hmac-sha256",
      secretKey: A2A_SECRET,
    });
  };

  const makeHttpHeaders = (rawBody, { nonce = crypto.randomBytes(16).toString("hex"), timestamp = String(Date.now()) } = {}) => ({
    "content-type": "application/json",
    "x-a2a-signature": generateA2ASignature(rawBody, timestamp, nonce, A2A_SECRET),
    "x-a2a-timestamp": timestamp,
    "x-a2a-nonce": nonce,
  });

  const envelope1 = makeSignedEnvelope(`a2a_replay_live_${Date.now()}`);
  const rawBody1 = JSON.stringify(envelope1);
  const headers1 = makeHttpHeaders(rawBody1);

  let server1 = null;
  let server2 = null;
  try {
    server1 = await startServer({
      port: 0,
      bindHost: "127.0.0.1",
      dashboardEnabled: true,
      authToken: OPERATOR_TOKEN,
      publicSurfaceMode: "closed",
      redisUrl: "",
      a2aSecret: A2A_SECRET,
      auditLedgerPath: auditPath,
      hitlLedgerDir: hitlDir,
      hitlSecret: OPERATOR_TOKEN,
    });
    const baseUrl1 = `http://127.0.0.1:${server1.boundPort}`;

    // First admission succeeds
    const firstRes = await fetch(`${baseUrl1}/api/a2a/incoming`, {
      method: "POST",
      headers: headers1,
      body: rawBody1,
    });
    assert.equal(firstRes.status, 200);

    // Stats report persistent replay_window telemetry
    const stats1 = await (
      await fetch(`${baseUrl1}/api/a2a/mailbox/stats`, {
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
      })
    ).json();
    assert.equal(stats1.replay_window?.persistent, true);
    assert.ok(stats1.replay_window?.ingress_entries >= 1);
    assert.ok(stats1.replay_window?.envelope_entries >= 1);

    // Cold restart daemon #1 -> daemon #2 against same hitlLedgerDir
    await server1.stop();
    server1 = null;

    server2 = await startServer({
      port: 0,
      bindHost: "127.0.0.1",
      dashboardEnabled: true,
      authToken: OPERATOR_TOKEN,
      publicSurfaceMode: "closed",
      redisUrl: "",
      a2aSecret: A2A_SECRET,
      auditLedgerPath: auditPath,
      hitlLedgerDir: hitlDir,
      hitlSecret: OPERATOR_TOKEN,
    });
    const baseUrl2 = `http://127.0.0.1:${server2.boundPort}`;

    // 3a. Exact HTTP header + body replay after cold restart MUST fail closed with 401
    const replayHttpRes = await fetch(`${baseUrl2}/api/a2a/incoming`, {
      method: "POST",
      headers: headers1,
      body: rawBody1,
    });
    const replayHttpJson = await replayHttpRes.json();
    assert.equal(replayHttpRes.status, 401, `Expected 401 on post-restart HTTP nonce replay, got ${replayHttpRes.status}`);
    assert.match(String(replayHttpJson.error || ""), /Replayed nonce rejected/i);

    // 3b. Replaying the same inner signed envelope with FRESH HTTP headers MUST fail closed with 400
    const freshHeaders = makeHttpHeaders(rawBody1);
    const replayEnvRes = await fetch(`${baseUrl2}/api/a2a/incoming`, {
      method: "POST",
      headers: freshHeaders,
      body: rawBody1,
    });
    const replayEnvJson = await replayEnvRes.json();
    assert.equal(replayEnvRes.status, 400, `Expected 400 on post-restart envelope nonce replay, got ${replayEnvRes.status}`);
    assert.match(String(replayEnvJson.error || ""), /Replay attack detected/i);

    // 3c. Brand-new envelope with brand-new HTTP nonce succeeds cleanly after restart
    const envelope2 = makeSignedEnvelope(`a2a_replay_live_fresh_${Date.now()}`);
    const rawBody2 = JSON.stringify(envelope2);
    const freshRes = await fetch(`${baseUrl2}/api/a2a/incoming`, {
      method: "POST",
      headers: makeHttpHeaders(rawBody2),
      body: rawBody2,
    });
    assert.equal(freshRes.status, 200);

    console.log("  [PASS] Live cold-restart daemon blocked both HTTP ingress nonce replay (401) and inner envelope nonce replay (400).");
  } finally {
    if (server1) await server1.stop().catch(() => {});
    if (server2) await server2.stop().catch(() => {});
    fs.rmSync(runtimeTmp, { recursive: true, force: true });
  }
}

console.log("A2A_REPLAY_WINDOW_STORE_TESTS_OK");
