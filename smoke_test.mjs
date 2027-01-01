import { startServer } from "./agent_server.mjs";
import fs from "fs";
import vm from "node:vm";

async function must(ok, msg) {
  if (!ok) throw new Error(msg);
}

const SMOKE_AUTH_TOKEN = "test-smoke-auth-token-123456789012345";
const AUTH_HEADERS = { authorization: `Bearer ${SMOKE_AUTH_TOKEN}` };

process.env.DIZZY_TOOL_ALLOW_LOCALHOST = "1";
delete process.env.DIZZY_CHAT_BACKEND;
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_MODEL;
delete process.env.DIZZY_CHAT_FALLBACK_BACKEND;
delete process.env.OPENAI_COMPAT_BASE_URL;
delete process.env.OPENAI_COMPAT_API_KEY;
delete process.env.OPENAI_COMPAT_MODEL;
process.env.DIZZY_TRAJECTORY_PATH = "runtime/test-smoke-trajectories.jsonl";
process.env.DIZZY_FRICTION_PATH = "runtime/test-smoke-friction.jsonl";

const started = await startServer({
  port: 0,
  redisUrl: "",
  memoryGraphEnabled: true,
  authToken: SMOKE_AUTH_TOKEN,
});

try {
  const port = started.boundPort;

  const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
  await must(health.ok === true, "health not ok");

  const prompt = await fetch(`http://127.0.0.1:${port}/prompt`, { headers: AUTH_HEADERS }).then((r) => r.json());
  await must(prompt.ok === true, "prompt not ok");
  await must(prompt.prompt_budget?.constitutional_files >= 1, "prompt budget missing constitutional count");

  const profile = await fetch(`http://127.0.0.1:${port}/agent/profile`, { headers: AUTH_HEADERS }).then((r) => r.json());
  await must(typeof profile.avatar_url === "string" && profile.avatar_url.includes("/assets/logo"), "profile avatar missing");

  const gov = await fetch(`http://127.0.0.1:${port}/governance`, { headers: AUTH_HEADERS }).then((r) => r.text());
  await must(gov.includes("INTERACTION_NORMS.md"), "governance doc missing");

  const disabledDashboard = await fetch(`http://127.0.0.1:${port}/api/dashboard-data`, { headers: AUTH_HEADERS });
  await must(disabledDashboard.status === 404, `expected disabled dashboard, got ${disabledDashboard.status}`);

  const memoryGraph = await fetch(`http://127.0.0.1:${port}/memory/graph`, { headers: AUTH_HEADERS }).then((r) => r.json());
  await must(memoryGraph.ok === true && memoryGraph.mode === "summary", "memory graph summary missing");

  const memoryQuery = await fetch(`http://127.0.0.1:${port}/memory/graph?q=wikimedia`, { headers: AUTH_HEADERS }).then((r) => r.json());
  await must(memoryQuery.ok === true && memoryQuery.mode === "query", "memory graph query missing");

  const r1 = await fetch(`http://127.0.0.1:${port}/dispatch/incoming`, {
    method: "POST",
    headers: { ...AUTH_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ channel: "smoke", text: "hello" }),
  }).then((r) => r.json());

  await must(r1.ok === true && r1.kind === "reply", `unexpected reply: ${JSON.stringify(r1)}`);
  await must(
    typeof r1.text === "string" && r1.text.includes("Chat backend is not configured"),
    `unexpected degraded-mode text: ${JSON.stringify(r1)}`,
  );
  await must(
    r1.text.includes("runtime/conversations/smoke.jsonl"),
    `degraded-mode reply missing conversation path: ${JSON.stringify(r1)}`,
  );

  const r2 = await fetch(`http://127.0.0.1:${port}/dispatch/incoming`, {
    method: "POST",
    headers: { ...AUTH_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ channel: "smoke", text: `tool:http_get http://127.0.0.1:${port}/health` }),
  }).then((r) => r.json());

  // With redisUrl unset, tool requests run inline by default.
  await must(r2.ok === true && (r2.kind === "reply" || r2.kind === "ack"), `unexpected tool result: ${JSON.stringify(r2)}`);

  const trajectory = await fetch(`http://127.0.0.1:${port}/dispatch/incoming`, {
    method: "POST",
    headers: { ...AUTH_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({
      channel: "local",
      text: '/trajectory add {"goal":"Smoke test manual trajectory capture","success_criteria":"Runtime accepts sparse known-good pattern","actions_taken":["sent command"],"outcome":"success","reusable_pattern":"Keep manual learning capture explicit before automating it","reuse_tags":["smoke","trajectory"],"strength":7}',
    }),
  }).then((r) => r.json());

  await must(trajectory.ok === true && trajectory.text.includes("Saved trajectory"), `unexpected trajectory result: ${JSON.stringify(trajectory)}`);

  const friction = await fetch(`http://127.0.0.1:${port}/dispatch/incoming`, {
    method: "POST",
    headers: { ...AUTH_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({
      channel: "local",
      text: '/friction add {"friction_type":"disruption","description":"Smoke test logged a recoverable disruption","task_context":"runtime smoke","severity":3,"frequency":"first"}',
    }),
  }).then((r) => r.json());

  await must(friction.ok === true && friction.text.includes("Saved friction"), `unexpected friction result: ${JSON.stringify(friction)}`);

  console.log("SMOKE_OK");
} finally {
  await started.stop();
  await fs.promises.rm("runtime/test-smoke-trajectories.jsonl", { force: true });
  await fs.promises.rm("runtime/test-smoke-friction.jsonl", { force: true });
}

const authed = await startServer({
  port: 0,
  redisUrl: "",
  authToken: SMOKE_AUTH_TOKEN,
  dashboardEnabled: true,
});

try {
  const port = authed.boundPort;

  const unauthPrompt = await fetch(`http://127.0.0.1:${port}/prompt`);
  await must(unauthPrompt.status === 401, `expected unauthorized prompt, got ${unauthPrompt.status}`);

  const authedPrompt = await fetch(`http://127.0.0.1:${port}/prompt`, {
    headers: AUTH_HEADERS,
  }).then((r) => r.json());
  await must(authedPrompt.ok === true, "authorized prompt not ok");

  const unauthDashboard = await fetch(`http://127.0.0.1:${port}/api/dashboard-data`);
  await must(unauthDashboard.status === 401, `expected unauthorized dashboard, got ${unauthDashboard.status}`);

  const loginResp = await fetch(`http://127.0.0.1:${port}/dashboard/session`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...AUTH_HEADERS },
    body: `token=${SMOKE_AUTH_TOKEN}`,
    redirect: "manual"
  });
  const cookieHeader = loginResp.headers.get("set-cookie") || "";
  const sessionCookie = cookieHeader.split(";")[0];

  const dashHtml = await fetch(`http://127.0.0.1:${port}/dashboard`, {
    headers: { ...AUTH_HEADERS, "Cookie": sessionCookie },
  }).then((r) => r.text());
  await must(dashHtml.includes("Dizzy Local Operator Dashboard"), "dashboard html missing title");

  const dashData = await fetch(`http://127.0.0.1:${port}/api/dashboard-data`, {
    headers: { ...AUTH_HEADERS, "Cookie": sessionCookie },
  }).then((r) => r.json());
  await must(dashData.ok === true && Array.isArray(dashData.prompt_sources) && Array.isArray(dashData.docs), "dashboard data invalid");
  await must(dashData.projection === "minimal-v1", "dashboard data projection missing");
  await must(dashData.docs.every((doc) => /^doc-[a-f0-9]{12}$/.test(doc.id) && !("path" in doc) && !("relPath" in doc)), "dashboard data leaked document paths");

  const dashQuery = await fetch(`http://127.0.0.1:${port}/api/dashboard-query?q=apples`, {
    headers: { ...AUTH_HEADERS, "Cookie": sessionCookie },
  }).then((r) => r.json());
  await must(dashQuery.ok === true && Array.isArray(dashQuery.snippets), "dashboard query invalid");
  await must(dashQuery.snippets.length > 0, "dashboard query returned no matches");
  await must(dashQuery.snippets.every((snippet) => /^doc-[a-f0-9]{12}$/.test(snippet.id) && !("path" in snippet)), "dashboard query leaked document paths");

  const authHealth = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
  await must(authHealth.ok === true, "health should stay open on loopback binding");

  // Behavioral OS reduced-motion & >400ms honest-pending smoke verification
  const dashJs = await fetch(`http://127.0.0.1:${port}/assets/dashboard.js`, {
    headers: { ...AUTH_HEADERS, "Cookie": sessionCookie },
  }).then((r) => r.text());
  await must(dashHtml.includes("@media (prefers-reduced-motion: reduce)"), "dashboard HTML missing prefers-reduced-motion media query");
  await must(dashHtml.includes("scroll-behavior: auto !important"), "dashboard HTML reduced-motion rule missing instant scroll-behavior");

  let smokeReduceMotion = false;
  let smokeNowMs = 0;
  let smokeTimerSeq = 1;
  const smokeTimers = new Map();
  const smokeScrolls = [];
  const smokeAnnouncer = { textContent: "" };
  const smokeReplayResults = {
    innerHTML: "",
    dataset: {},
    closest: () => ({ scrollIntoView: (opts) => smokeScrolls.push(opts) }),
  };
  const smokeCtx = {
    window: {
      matchMedia: (q) => ({ media: q, matches: q.includes("prefers-reduced-motion") ? smokeReduceMotion : false }),
      setTimeout: (fn, ms = 0) => {
        const id = smokeTimerSeq++;
        smokeTimers.set(id, { fn, dueAt: smokeNowMs + Number(ms || 0) });
        return id;
      },
    },
    document: {
      getElementById: (id) => (
        id === "operator-live-announcer" ? smokeAnnouncer
          : id === "audit-replay-results" ? smokeReplayResults
            : id === "audit-replay-input" ? { value: "", focus: () => {} }
              : id === "btn-run-audit-replay" ? { disabled: false, dataset: {}, textContent: "Inspect Chain" }
                : null
      ),
    },
    fetchJson: async () => ({
      ok: true,
      replay: { chain_verified: true, steps: [{ seq: 1, surface: "system", event_type: "SMOKE", summary: "ok", status: "ok" }] },
    }),
    setTimeout: (fn, ms = 0) => {
      const id = smokeTimerSeq++;
      smokeTimers.set(id, { fn, dueAt: smokeNowMs + Number(ms || 0) });
      return id;
    },
    clearTimeout: (id) => smokeTimers.delete(id),
    summaryCard: ({ title }) => `<div>${title}</div>`,
    rawDetails: () => `<details></details>`,
    setButtonBusy: () => {},
    resetButton: () => {},
    flashButtonDone: () => {},
    encodeURIComponent,
    console,
  };
  vm.createContext(smokeCtx);
  const utilPart = dashJs.slice(0, dashJs.indexOf("const DASHBOARD_SLASH_COMMANDS"));
  const annStart = dashJs.indexOf("function announceOperatorStatus(");
  const annEnd = dashJs.indexOf("function readUiPrefs(", annStart);
  const repStart = dashJs.indexOf("let auditReplayRequestSeq = 0;");
  const repEnd = dashJs.indexOf("async function runTrajectoryCompare(", repStart);
  vm.runInContext(`${utilPart}\n${dashJs.slice(annStart, annEnd)}\n${dashJs.slice(repStart, repEnd)}\nglobalThis.runAuditReplay = runAuditReplay;\nglobalThis.scheduleSlowPendingAnnouncement = scheduleSlowPendingAnnouncement;`, smokeCtx);

  const advanceSmokeClock = (ms) => {
    smokeNowMs = ms;
    for (const [id, item] of [...smokeTimers.entries()]) {
      if (item.dueAt <= smokeNowMs) {
        smokeTimers.delete(id);
        item.fn();
      }
    }
  };
  const pendingProbe = smokeCtx.scheduleSlowPendingAnnouncement("Pending >400ms...");
  advanceSmokeClock(399);
  await must(pendingProbe.didFire() === false && smokeAnnouncer.textContent === "", "pending must not fire at 399ms");
  advanceSmokeClock(401);
  await must(pendingProbe.didFire() === true && smokeAnnouncer.textContent === "Pending >400ms...", "pending must fire at 401ms");

  smokeReduceMotion = false;
  await smokeCtx.runAuditReplay("smoke_corr", null, { scroll: true });
  await must(smokeScrolls[0]?.behavior === "smooth", "expected smooth scroll when reduced-motion is off");
  smokeReduceMotion = true;
  smokeReplayResults.dataset.auditLoaded = "0";
  await smokeCtx.runAuditReplay("smoke_corr", null, { scroll: true });
  await must(smokeScrolls[1]?.behavior === "auto", "expected auto instant swap when OS prefers-reduced-motion is on");
  await must(smokeReplayResults.dataset.auditLoaded === "1", "expected instant state swap under reduced motion");

  console.log("SMOKE_REDUCED_MOTION_OK");
  console.log("SMOKE_AUTH_OK");
} finally {
  await authed.stop();
}
