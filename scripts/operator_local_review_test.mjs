import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer } from "../agent_server.mjs";

console.log("=== Local Review Harness Operator API Test Suite ===");

const TOKEN = "local-review-test-token-0123456789";

function sha256(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function assertStatus(response, expected, label) {
  assert.equal(response.status, expected, `${label} returned ${response.status}; expected ${expected}`);
}

async function jsonPost(base, body, headers = {}) {
  const response = await fetch(`${base}/api/operator/local-review`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  return { response, json };
}

let executorMode = "success";
const executorCalls = [];
const tempRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy-local-review-test-"));
const runtime = await startServer({
  port: 0,
  bindHost: "127.0.0.1",
  dashboardEnabled: true,
  authToken: TOKEN,
  publicSurfaceMode: "closed",
  redisUrl: "",
  auditLedgerPath: path.join(tempRuntimeDir, "unified_audit_ledger.jsonl"),
  hitlLedgerDir: path.join(tempRuntimeDir, "hitl"),
  localReviewExecutor: async (input) => {
    executorCalls.push(input);
    if (executorMode === "skipped") {
      return {
        source: input.reviewer.role_key,
        role_key: input.reviewer.role_key,
        status: "skipped",
        skipped_reason: "local_review_backend_unavailable",
        findings: [],
      };
    }
    if (executorMode === "failed") {
      return {
        source: input.reviewer.role_key,
        role_key: input.reviewer.role_key,
        status: "failed",
        failure_stage: "parse",
        error: "model review response did not contain a JSON object",
        findings: [],
      };
    }
    return {
      source: input.reviewer.role_key,
      role_key: input.reviewer.role_key,
      status: "submitted",
      summary: "Supplied evidence reviewed.",
      findings: [
        {
          severity: "medium",
          category: "test_gap",
          claim: "The supplied change needs a regression test.",
          evidence: ["operator-supplied diff"],
          disposition: "new",
        },
      ],
      target: {
        backend: "openai_compat",
        model: input.reviewer.primary_model,
        base_url_host: "127.0.0.1:11434",
      },
    };
  },
});

try {
  const base = `http://127.0.0.1:${runtime.boundPort}`;

  {
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "unknown", harness_id: "dizzy_json_review" },
      supplied_text: "diff --git a/example b/example",
    });
    assertStatus(response, 400, "unknown local review seat");
    assert.equal(json.code, "LOCAL_REVIEW_SELECTION_REJECTED");
    assert.equal(json.reason, "unknown_review_seat");
  }

  {
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "native_chat" },
      supplied_text: "diff --git a/example b/example",
    });
    assertStatus(response, 400, "native chat harness rejected for review");
    assert.equal(json.reason, "harness_not_supported_for_local_review");
  }

  {
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "dizzy_json_review" },
      supplied_text: "",
    });
    assertStatus(response, 400, "empty supplied evidence");
    assert.equal(json.code, "LOCAL_REVIEW_TEXT_REQUIRED");
  }

  {
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "dizzy_json_review" },
      supplied_text: "x".repeat(64_001),
    });
    assertStatus(response, 413, "oversized supplied evidence");
    assert.equal(json.code, "LOCAL_REVIEW_TEXT_TOO_LARGE");
  }

  {
    const before = executorCalls.length;
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "dizzy_json_review" },
      file: "C:/Users/Josh/clawd/README.md",
      supplied_text: "review this file path please",
    });
    assertStatus(response, 400, "file path input rejected");
    assert.equal(json.code, "LOCAL_REVIEW_FILE_PATH_INPUT_REJECTED");
    assert.equal(executorCalls.length, before, "file path rejection must happen before model execution");
  }

  {
    executorMode = "success";
    const suppliedText = "diff --git a/dashboard.js b/dashboard.js\n+const ok = true;";
    const { response, json } = await jsonPost(base, {
      selection: {
        seat_id: "qwen_local",
        model_id: "qwen2.5-coder:7b",
        harness_id: "dizzy_json_review",
      },
      subject: "review harness smoke",
      review_goal: "Find concrete issues only.",
      supplied_text: suppliedText,
    });
    assertStatus(response, 200, "successful mocked local review");
    assert.equal(json.ok, true);
    assert.equal(json.status, "submitted");
    assert.equal(json.authority, "ADVISORY_SUPPLIED_EVIDENCE_REVIEW_ONLY");
    assert.equal(json.findings.length, 1);
    assert.equal(json.receipt.input_sha256, sha256(suppliedText));
    assert.match(json.receipt.output_sha256, /^[a-f0-9]{64}$/);
    assert.equal(json.receipt.seat_id, "qwen_local");
    assert.equal(json.receipt.model_id, "qwen2.5-coder:7b");
    assert.equal(json.receipt.harness_id, "dizzy_json_review");
    assert.equal(json.receipt.input_chars, suppliedText.length);
    assert.equal(json.receipt.reviewed_chars, suppliedText.length);
    assert.equal(json.receipt.omitted_chars, 0);
    assert.equal(json.receipt.input_truncated, false);
    assert.equal(json.receipt.file_reads_observed, false);
    assert.equal(json.receipt.edits_observed, false);
    assert.equal(json.receipt.tests_observed, false);
    assert.equal(json.receipt.promotion_authority, false);
    assert.equal(executorCalls.at(-1).diffText, suppliedText);
    assert.equal(executorCalls.at(-1).allowCloud, false);
    assert.equal(executorCalls.at(-1).trustZone, "private_self");
    assert.equal(executorCalls.at(-1).maxDiffChars, suppliedText.length);
    assert.equal(executorCalls.at(-1).reviewer.execution_target.model, "qwen2.5-coder:7b");
    assert.equal(executorCalls.at(-1).reviewer.execution_target.baseUrl, "http://127.0.0.1:11434/v1");
  }

  {
    executorMode = "success";
    const suppliedText = 'token="abc"suffix';
    const reviewedText = "token=[REDACTED]suffix";
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "dizzy_json_review" },
      supplied_text: suppliedText,
    });
    assertStatus(response, 200, "redacted supplied text remains packet-accounted");
    assert.equal(json.status, "submitted");
    assert.equal(executorCalls.at(-1).diffText, reviewedText);
    assert.equal(executorCalls.at(-1).maxDiffChars, reviewedText.length);
    assert.equal(json.receipt.input_chars, suppliedText.length);
    assert.equal(json.receipt.submitted_chars, suppliedText.length);
    assert.equal(json.receipt.redacted_chars, reviewedText.length);
    assert.equal(json.receipt.reviewed_chars, reviewedText.length);
    assert.equal(json.receipt.omitted_chars, 0);
    assert.equal(json.receipt.input_truncated, false);
    assert.equal(json.receipt.omitted_reason, "none");
  }

  {
    const before = executorCalls.length;
    const expandingSecretInput = "sk-12345678 ".repeat(3800);
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "dizzy_json_review" },
      supplied_text: expandingSecretInput,
    });
    assertStatus(response, 413, "redacted local review input rejected when it exceeds the review bound");
    assert.equal(json.code, "LOCAL_REVIEW_REDACTED_TEXT_TOO_LARGE");
    assert.equal(executorCalls.length, before, "redacted oversize rejection must happen before model execution");
  }

  {
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "mistral_local", model_id: "qwen2.5-coder:7b", harness_id: "dizzy_json_review" },
      supplied_text: "small diff",
    });
    assertStatus(response, 400, "conflicting review seat/model rejected");
    assert.equal(json.reason, "seat_model_mismatch");
  }

  {
    executorMode = "skipped";
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "dizzy_json_review" },
      supplied_text: "small diff",
    });
    assertStatus(response, 200, "offline local review skipped");
    assert.equal(json.ok, false);
    assert.equal(json.status, "skipped");
    assert.equal(json.skipped_reason, "local_review_backend_unavailable");
    assert.equal(json.receipt.cloud_fallback_allowed, false);
    assert.equal(json.receipt.file_reads_observed, false);
    assert.equal(json.receipt.reviewed_chars, 0);
    assert.equal(json.receipt.omitted_chars, "small diff".length);
    assert.equal(json.receipt.input_truncated, false);
    assert.equal(json.receipt.omitted_reason, "not_reviewed_backend_skipped");
  }

  {
    executorMode = "failed";
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "dizzy_json_review" },
      supplied_text: "small diff",
    });
    assertStatus(response, 502, "failed local review parse");
    assert.equal(json.ok, false);
    assert.equal(json.status, "failed");
    assert.equal(json.receipt.model_output_authority, "claims_only");
    assert.equal(json.receipt.promotion_authority, false);
    assert.equal(json.receipt.reviewed_chars, 0);
    assert.equal(json.receipt.omitted_chars, "small diff".length);
    assert.equal(json.receipt.omitted_reason, "not_reviewed_backend_failed");
  }

  {
    executorMode = "success";
    const linkedCorrelationId = "a2a_corr_local_review_linkage_001";
    const suppliedText = "diff --git a/docs/walkthrough.md b/docs/walkthrough.md\n-chain_valid\n+chain_verified";
    const { response, json } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "dizzy_json_review" },
      correlation_id: linkedCorrelationId,
      subject: "linked advisory review",
      supplied_text: suppliedText,
    });
    assertStatus(response, 200, "correlated local review submitted");
    assert.equal(json.correlation_id, linkedCorrelationId);
    assert.match(json.audit_entry_hash, /^[a-f0-9]{64}$/);
    assert.equal(executorCalls.at(-1).timeoutMs, 180000, "default cold-load timeout should provide 180s headroom");

    const replayRes = await fetch(
      `${base}/api/operator/audit-replay?correlation_id=${encodeURIComponent(linkedCorrelationId)}`,
      { headers: { authorization: `Bearer ${TOKEN}` } }
    );
    assertStatus(replayRes, 200, "audit replay for linked local review");
    const replayJson = await replayRes.json();
    assert.equal(replayJson.replay.chain_verified, true);
    assert.equal(replayJson.replay.step_count, 1);
    const step = replayJson.replay.steps[0];
    assert.equal(step.event_type, "LOCAL_REVIEW_SUBMITTED");
    assert.equal(step.linked_receipt_sha256, json.receipt.output_sha256);
    assert.equal(step.metadata.input_sha256, json.receipt.input_sha256);
    assert.equal(step.metadata.seat_id, "qwen_local");
    assert.equal(step.metadata.latency_tier, "slow_cpu_7b");
    assert.equal(JSON.stringify(step).includes("diff --git"), false, "audit ledger must not store raw diff text");
  }

  // Item 2: Seat latency-tier calibrated timeout & diff-budget clamp
  {
    executorMode = "success";
    const bigDiff = `diff --git a/large.js b/large.js\n+${"a".repeat(5200)}`;
    const { response: qwenRes, json: qwenJson } = await jsonPost(base, {
      selection: { seat_id: "qwen_local", harness_id: "dizzy_json_review" },
      subject: "large diff clamp",
      supplied_text: bigDiff,
    });
    assertStatus(qwenRes, 200, "slow_cpu_7b large diff clamped honestly");
    assert.equal(executorCalls.at(-1).timeoutMs, 180000);
    assert.equal(executorCalls.at(-1).maxDiffChars, 4000, "slow_cpu_7b should clamp diff budget to 4000 chars");
    assert.equal(qwenJson.receipt.input_truncated, true);
    assert.equal(qwenJson.receipt.reviewed_chars, 4000);
    assert.equal(qwenJson.receipt.omitted_chars, bigDiff.length - 4000);
    assert.equal(qwenJson.receipt.omitted_reason, "seat_latency_tier_diff_clamp");

    const { response: lfmRes, json: lfmJson } = await jsonPost(base, {
      selection: { seat_id: "lfm3_local", harness_id: "dizzy_json_review" },
      subject: "fast edge budget",
      supplied_text: bigDiff,
    });
    assertStatus(lfmRes, 200, "fast_edge accepts 5.2KB diff without truncation");
    assert.equal(executorCalls.at(-1).timeoutMs, 90000, "fast_edge should use 90s calibrated timeout");
    assert.equal(executorCalls.at(-1).maxDiffChars, bigDiff.length, "fast_edge 6000-char ceiling fits 5.2KB diff");
    assert.equal(lfmJson.receipt.input_truncated, false);
    assert.equal(typeof lfmJson.receipt.elapsed_ms, "number");
    assert.ok(lfmJson.receipt.elapsed_ms >= 0, "receipt must include observed elapsed_ms");

    // Empirical seat latency telemetry surfaced via /api/operator/router-divisions
    const divRes = await fetch(`${base}/api/operator/router-divisions`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assertStatus(divRes, 200, "router divisions empirical seat latency telemetry");
    assert.equal(divRes.headers.get("cache-control"), "no-store", "router-divisions must send Cache-Control: no-store");
    const divJson = await divRes.json();
    const qwenCombo = divJson.review_combinations.find((c) => c.seat_id === "qwen_local");
    const lfmCombo = divJson.review_combinations.find((c) => c.seat_id === "lfm3_local");
    assert.ok(qwenCombo?.observed_latency?.sample_count >= 2, "qwen_local should record empirical latency samples");
    assert.ok(qwenCombo.observed_latency.timeout_or_fail_count >= 1, "qwen_local should reflect skipped/failed runs");
    assert.equal(qwenCombo.observed_latency.cold_start_risk, true, "timeout/fail runs should flag cold_start_risk");
    assert.ok(lfmCombo?.observed_latency?.submitted_count >= 1, "lfm3_local should record submitted latency sample");
    assert.equal(typeof lfmCombo.observed_latency.last_elapsed_ms, "number");
    assert.equal(lfmCombo.observed_latency.last_elapsed_ms, lfmJson.receipt.elapsed_ms, "last_elapsed_ms must reflect the newest run, not oldest");
    assert.equal(lfmJson.receipt.omitted_reason, "none");
  }
} finally {
  await runtime.stop();
  fs.rmSync(tempRuntimeDir, { recursive: true, force: true });
}

console.log("OPERATOR_LOCAL_REVIEW_TESTS_OK");
