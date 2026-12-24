import assert from "assert";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { startServer } from "../agent_server.mjs";

const RECEIPT_PATH = path.resolve("reviews/dashboard_proof_latest.json");
const SNAPSHOT_PATH = path.resolve("docs/evidence/w0106_dashboard_mechanical_proof.json");
const TOKEN = "dashboard-proof-token-" + crypto.randomBytes(16).toString("hex");

function sha256Hex(content) {
  return crypto.createHash("sha256").update(String(content), "utf8").digest("hex").toUpperCase();
}

function parseCookies(setCookieHeaders) {
  const cookies = {};
  if (!setCookieHeaders) return cookies;
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
  for (const item of list) {
    const parts = item.split(";")[0].split("=");
    if (parts.length >= 2) {
      cookies[parts[0].trim()] = parts.slice(1).join("=").trim();
    }
  }
  return cookies;
}

export async function captureDashboardProof({
  port = 3000,
  writeSnapshot = false,
  verifySnapshot = true,
} = {}) {
  const previousToken = process.env.DIZZY_AUTH_TOKEN;
  const previousDashboard = process.env.DIZZY_DASHBOARD_ENABLED;
  process.env.DIZZY_AUTH_TOKEN = TOKEN;
  process.env.DIZZY_DASHBOARD_ENABLED = "1";

  let serverInstance = null;
  try {
    serverInstance = await startServer({
      port: 0,
      bindHost: "127.0.0.1",
      dashboardEnabled: true,
      authToken: TOKEN,
      publicSurfaceMode: "closed",
      redisUrl: "",
    });
    const boundPort = serverInstance.boundPort || port;
    const baseUrl = `http://127.0.0.1:${boundPort}`;

    // 1. Unauthenticated isolation probes: every operator surface must refuse cookieless, tokenless requests
    const isolationRoutes = [
      "/dashboard",
      "/api/operator/receipts-telemetry",
      "/api/operator/inbox",
      "/api/operator/budget-status",
    ];
    const isolationProbes = {};
    for (const route of isolationRoutes) {
      const probe = await fetch(`${baseUrl}${route}`, { redirect: "manual" });
      isolationProbes[route] = probe.status;
      await probe.arrayBuffer();
      assert.strictEqual(probe.status, 401, `Unauthenticated request to ${route} must return 401 (got ${probe.status})`);
    }

    // 2. Authenticate via POST /dashboard/session
    const loginRes = await fetch(`${baseUrl}/dashboard/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: baseUrl,
      },
      body: `token=${encodeURIComponent(TOKEN)}`,
      redirect: "manual",
    });

    assert(
      loginRes.status === 303 || loginRes.status === 200,
      `Expected 303 redirect or 200 from session login, got ${loginRes.status}`,
    );

    const setCookie = loginRes.headers.get("set-cookie");
    assert(setCookie, "Dashboard login should return a Set-Cookie header");
    assert(/HttpOnly/i.test(setCookie), "Dashboard session cookie must set HttpOnly");
    const cookies = parseCookies(setCookie);
    const sessionCookie = cookies["dizzy_dashboard_session"];
    assert(sessionCookie, "Session cookie dizzy_dashboard_session must be present");

    const cookieHeader = `dizzy_dashboard_session=${sessionCookie}`;

    // 3. Fetch Dashboard HTML & JS assets
    const dashRes = await fetch(`${baseUrl}/dashboard`, {
      headers: { Cookie: cookieHeader },
    });
    assert.strictEqual(dashRes.status, 200, "Authenticated dashboard should return 200");
    const dashHtml = await dashRes.text();

    const jsRes = await fetch(`${baseUrl}/assets/dashboard.js`, {
      headers: { Cookie: cookieHeader },
    });
    assert.strictEqual(jsRes.status, 200, "Dashboard JS asset should return 200");
    const dashJs = await jsRes.text();

    // 4. Fetch Operator Telemetry, Operator Inbox, and Budget Status via session cookie
    const telemetryRes = await fetch(`${baseUrl}/api/operator/receipts-telemetry`, {
      headers: {
        Cookie: cookieHeader,
        Authorization: `Bearer ${TOKEN}`,
      },
    });
    assert.strictEqual(telemetryRes.status, 200, "Telemetry route should return 200");
    const telemetryJson = await telemetryRes.json();

    const inboxRes = await fetch(`${baseUrl}/api/operator/inbox`, {
      headers: { Cookie: cookieHeader },
    });
    assert.strictEqual(inboxRes.status, 200, "Operator Inbox route should return 200 with a session");
    assert.match(String(inboxRes.headers.get("cache-control") || ""), /no-store/, "Operator Inbox must set Cache-Control: no-store");
    const inboxJson = await inboxRes.json();
    assert.strictEqual(inboxJson.ok, true, "Operator Inbox must report ok: true");
    assert(inboxJson.inbox && typeof inboxJson.inbox === "object", "Operator Inbox must include an inbox snapshot object");

    const budgetRes = await fetch(`${baseUrl}/api/operator/budget-status`, {
      headers: { Cookie: cookieHeader },
    });
    assert.strictEqual(budgetRes.status, 200, "Budget status route should return 200 with a session");
    assert.match(String(budgetRes.headers.get("cache-control") || ""), /no-store/, "Budget status must set Cache-Control: no-store");
    const budgetJson = await budgetRes.json();
    assert.strictEqual(budgetJson.ok, true, "Budget status must report ok: true");
    assert(budgetJson.budget && typeof budgetJson.budget === "object", "Budget status must include a budget telemetry object");

    // 5. Anti-Slop Mechanical Inspection
    const bannedVisualSlop = [
      "linear-gradient",
      "radial-gradient",
      "box-shadow",
      "text-shadow",
      "backdrop-filter",
      "@keyframes",
      "animation:",
      "pulse",
      "glow",
      "neon",
      "Glassmorphic",
    ];

    const visualViolations = [];
    for (const term of bannedVisualSlop) {
      if (dashHtml.includes(term) || dashJs.includes(term)) {
        visualViolations.push(term);
      }
    }
    assert.strictEqual(
      visualViolations.length,
      0,
      `Anti-slop violation: found decorative terms [${visualViolations.join(", ")}]`,
    );

    // 6. Surface Truth & Operator Inbox / Budget DOM Verification
    assert(dashHtml.includes("Checking Local Runtime"), "Must show neutral initial runtime state");
    assert(dashHtml.includes("Route unverified"), "Must not claim verified route prior to telemetry");
    assert(dashHtml.includes("Record Simulated Sign-Off"), "Action buttons must specify simulated status");
    assert(dashHtml.includes('id="tab-inbox"'), "Dashboard must include the Inbox and Budgets tab panel");
    assert(dashHtml.includes('id="operator-inbox-list"'), "Dashboard must include the live Operator Inbox list");
    assert(dashHtml.includes('id="budget-status-badge"'), "Dashboard must include the budget status badge");
    assert(dashHtml.includes('aria-live="polite"'), "Dashboard must announce status updates via aria-live");
    assert(dashHtml.includes("@media (prefers-reduced-motion: reduce)"), "Dashboard CSS must honor prefers-reduced-motion");
    assert(dashHtml.includes("font-variant-numeric: tabular-nums"), "Dashboard CSS must enforce tabular numeric alignment");
    assert(dashJs.includes('fetchJson("/api/operator/inbox")'), "Dashboard JS must wire /api/operator/inbox");
    assert(dashJs.includes('fetchJson("/api/operator/budget-status")'), "Dashboard JS must wire /api/operator/budget-status");
    assert(dashJs.includes("Idempotency-Key"), "Dashboard JS must attach Idempotency-Key on inbox mutations");
    assert(dashJs.includes("inspect_correlation_id"), "Dashboard JS must read inspect_correlation_id for Inbox replay links");
    assert(dashJs.includes("replay.steps") && dashJs.includes("replay.chain_verified"), "Dashboard JS must read replay.steps and replay.chain_verified");

    // 7. Structural Topology Hashing & Deterministic Snapshot
    const htmlHash = sha256Hex(dashHtml);
    const jsHash = sha256Hex(dashJs);
    const combinedDigest = sha256Hex(`${htmlHash}:${jsHash}`);

    const canonicalSnapshot = {
      schema_version: "dizzy.dashboard_proof.v1",
      work_item: "W-0106",
      status: "VERIFIED_MECHANICAL_PROOF",
      evidence_scope: "Deterministic local HTTP, session-cookie, DOM-structure, anti-slop, and Operator Inbox/Budget API contract proof (zero headless-browser dependencies; visual pixel screenshots remain offline operator-captured evidence).",
      assets: {
        html_sha256: htmlHash,
        js_sha256: jsHash,
        combined_surface_digest: combinedDigest,
      },
      anti_slop: {
        banned_terms_checked: bannedVisualSlop.length,
        violations_detected: 0,
        compliant: true,
      },
      truthfulness: {
        neutral_defaults_verified: true,
        simulation_action_labels_verified: true,
        aria_live_verified: true,
        reduced_motion_verified: true,
        idempotency_key_wired: true,
        audit_replay_wired: true,
        unauthenticated_isolation_verified: true,
        unauthenticated_probe_status: isolationProbes,
      },
      operator_surfaces: {
        inbox_dom_verified: true,
        inbox_api_verified: true,
        inbox_envelope_keys: Object.keys(inboxJson).sort(),
        inbox_snapshot_keys: Object.keys(inboxJson.inbox).sort(),
        budget_dom_verified: true,
        budget_api_verified: true,
        budget_telemetry_keys: Object.keys(budgetJson.budget).sort(),
      },
    };

    if (writeSnapshot) {
      fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
      fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(canonicalSnapshot, null, 2) + "\n", "utf8");
      console.log(`[dashboard-proof] Deterministic W-0106 snapshot written: ${SNAPSHOT_PATH}`);
    } else if (verifySnapshot && fs.existsSync(SNAPSHOT_PATH)) {
      const committedSnapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, "utf8"));
      assert.deepStrictEqual(
        committedSnapshot,
        canonicalSnapshot,
        "docs/evidence/w0106_dashboard_mechanical_proof.json drifted from live dashboard surface; run `node scripts/dashboard_proof_capture.mjs --write-snapshot` to refresh.",
      );
    }

    const proofReceipt = {
      ...canonicalSnapshot,
      timestamp: new Date().toISOString(),
      port: boundPort,
      telemetry: {
        chat_runtime_active: Boolean(telemetryJson.ok),
        selected_backend: telemetryJson.selected_backend || "unknown",
      },
    };

    fs.mkdirSync(path.dirname(RECEIPT_PATH), { recursive: true });
    fs.writeFileSync(RECEIPT_PATH, JSON.stringify(proofReceipt, null, 2) + "\n", "utf8");
    console.log(`[dashboard-proof] Dashboard mechanical proof captured and sealed: ${RECEIPT_PATH}`);
    return proofReceipt;
  } finally {
    if (serverInstance?.stop) {
      await serverInstance.stop();
    } else if (serverInstance?.server) {
      await new Promise((resolve) => serverInstance.server.close(resolve));
    }
    if (previousToken === undefined) delete process.env.DIZZY_AUTH_TOKEN;
    else process.env.DIZZY_AUTH_TOKEN = previousToken;
    if (previousDashboard === undefined) delete process.env.DIZZY_DASHBOARD_ENABLED;
    else process.env.DIZZY_DASHBOARD_ENABLED = previousDashboard;
  }
}

// Direct execution
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve("scripts/dashboard_proof_capture.mjs")) {
  const writeSnapshot = process.argv.includes("--write-snapshot");
  captureDashboardProof({ port: 3105, writeSnapshot })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("[dashboard-proof] Error capturing proof:", err);
      process.exit(1);
    });
}
