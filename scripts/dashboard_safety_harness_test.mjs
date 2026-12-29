import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parse as parseHtml } from "node-html-parser";

const ROOT = process.cwd();

function read(relPath) {
  return fs.readFileSync(path.resolve(ROOT, relPath), "utf8");
}

function attrIssues(root) {
  const issues = [];
  for (const el of root.querySelectorAll("*")) {
    const attribs = el.attributes || {};
    const tagName = String(el.rawTagName || el.tagName || "unknown").toLowerCase();
    for (const [name, value] of Object.entries(attribs)) {
      const attr = String(name || "").toLowerCase();
      const raw = String(value || "").trim();
      if (attr.startsWith("on")) issues.push(`${tagName}[${name}]`);
      if ((attr === "href" || attr === "src") && /^javascript:/i.test(raw)) {
        issues.push(`${tagName}[${name}] uses javascript:`);
      }
    }
  }
  return issues;
}

function staticDomIds(jsText) {
  return Array.from(jsText.matchAll(/document\.getElementById\(\s*["']([^"']+)["']\s*\)/g), (match) => match[1]);
}

function svgUpdateIds(jsText) {
  const ids = [];
  for (const match of jsText.matchAll(/updateSvg(?:Node|Line)\(\s*["']([^"']+)["'](?:\s*,\s*["']([^"']+)["'])?/g)) {
    ids.push(match[1]);
    if (match[2]) ids.push(match[2]);
  }
  return ids;
}

function literalFetchPaths(jsText) {
  const paths = [];
  const fetchPattern = /\bfetch(?:Json)?\(\s*([`"'])(\/[^`"']+)/g;
  for (const match of jsText.matchAll(fetchPattern)) {
    const raw = match[2].split("${", 1)[0].split("?", 1)[0];
    if (raw) paths.push(raw);
  }
  return paths;
}

function unique(values) {
  return Array.from(new Set(values)).sort();
}

console.log("=== W-0064 Dashboard Safety Harness Test Suite ===");

const html = read("dashboard/index.html");
const dashboardJs = read("dashboard/dashboard.js");
const loginJs = read("dashboard/dashboard-login.js");
const dashboardModule = read("lib/dashboard.mjs");
const server = read("agent_server.mjs");
const packageJson = JSON.parse(read("package.json"));

const root = parseHtml(html);
const htmlIds = new Set(root.querySelectorAll("[id]").map((el) => el.getAttribute("id")).filter(Boolean));
const optionalFutureDomIds = new Map([
  ["btn-resolve-containment", "btnResolveContainment"],
]);

const scripts = root.querySelectorAll("script").map((el) => ({
  src: el.getAttribute("src") || "",
  defer: el.hasAttribute("defer"),
  inline: Boolean(el.innerHTML?.trim()),
}));

assert.deepEqual(scripts, [{ src: "/assets/dashboard.js", defer: true, inline: false }]);
assert.equal(html.includes("<script>"), false);
assert.equal(html.includes("</script>"), true);
assert.equal(attrIssues(root).length, 0, `Unsafe dashboard attributes: ${attrIssues(root).join(", ")}`);

const tabTargets = root.querySelectorAll("[data-tab-target]").map((el) => el.getAttribute("data-tab-target")).filter(Boolean);
for (const target of tabTargets) {
  assert.equal(htmlIds.has(target), true, `Tab target is missing content panel: ${target}`);
  const targetEl = root.querySelector(`#${target}`);
  assert.ok(targetEl, `Tab target element not found: #${target}`);
  assert.equal(targetEl.classList.contains("tab-content"), true, `Tab target panel must have class 'tab-content': ${target}`);
  let nestedTabPanels = 0;
  let cursor = targetEl.parentNode;
  while (cursor) {
    if (cursor.classList?.contains?.("tab-content")) nestedTabPanels += 1;
    cursor = cursor.parentNode;
  }
  assert.equal(
    nestedTabPanels,
    0,
    `Tab content panel #${target} must be top-level and not nested inside another .tab-content panel`
  );
}

const jsIds = unique([...staticDomIds(dashboardJs), ...svgUpdateIds(dashboardJs)]);
const missingIds = jsIds.filter((id) => !htmlIds.has(id) && !optionalFutureDomIds.has(id));
assert.deepEqual(missingIds, [], `dashboard.js references missing DOM ids: ${missingIds.join(", ")}`);
for (const [, variableName] of optionalFutureDomIds) {
  assert.match(dashboardJs, new RegExp(`if \\(${variableName}\\)`));
}

assert.equal(dashboardJs.includes("document.write"), false);
assert.equal(loginJs.includes("document.write"), false);
assert.equal(/eval\s*\(/.test(dashboardJs + loginJs), false);
assert.equal(/new Function\s*\(/.test(dashboardJs + loginJs), false);

const dashboardCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const loginCsp = "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
assert.equal(dashboardModule.includes(`"${dashboardCsp}"`), true);
assert.equal(dashboardModule.includes(`"${loginCsp}"`), true);
assert.doesNotMatch(dashboardCsp, /script-src[^;]*'unsafe-inline'/);
assert.doesNotMatch(loginCsp, /script-src[^;]*'unsafe-inline'/);

const dashboardRoutes = unique([
  ...literalFetchPaths(dashboardJs),
  ...literalFetchPaths(loginJs),
  "/dashboard",
  "/dashboard/login",
  "/dashboard/session",
  "/assets/dashboard.js",
  "/assets/dashboard-login.js",
]);
for (const route of dashboardRoutes) {
  assert.equal(
    server.includes(`"${route}"`),
    true,
    `Dashboard route used by HTML/JS is missing from agent_server.mjs allowlist/fallbacks: ${route}`,
  );
}

assert.equal(packageJson.scripts["test:dashboard-safety"], "node ./scripts/dashboard_safety_harness_test.mjs");

// Mechanical UI craft & accessibility guards (Wave 4 + Dashboard Craft):
// 1. prefers-reduced-motion disables button press transform in CSS AND controls scrollIntoView in JS
assert.match(html, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
assert.match(html, /\.btn:active:not\(:disabled\)\s*\{\s*transform:\s*none\s*!important;/);
assert.equal(dashboardJs.includes("function prefersReducedMotion()"), true, "dashboard.js must expose prefersReducedMotion()");
assert.doesNotMatch(
  dashboardJs,
  /scrollIntoView\(\s*\{\s*behavior:\s*["']smooth["']/,
  "dashboard.js must never hardcode behavior:'smooth' without checking prefersReducedMotion()"
);

// 2. Numeric table columns must carry data-numeric / numeric-col for right-aligned tabular figures
const numericHeaders = root.querySelectorAll("th[data-numeric]");
assert.ok(numericHeaders.length >= 4, `Expected >= 4 numeric <th> headers with data-numeric, found ${numericHeaders.length}`);
assert.equal(
  dashboardJs.includes('<td data-numeric class="numeric-col"'),
  true,
  "dashboard.js must mark rendered numeric table cells with data-numeric class='numeric-col'"
);

// 3. Primary mutate handlers must attach Idempotency-Key and disable buttons while in flight
assert.equal(
  dashboardJs.includes("acquirePendingIdempotencyKey"),
  true,
  "dashboard.js must manage retry-safe pending idempotency keys across primary mutates"
);
assert.equal(
  (dashboardJs.match(/"Idempotency-Key":\s*idempotencyKey/g) || []).length >= 4,
  true,
  "All 4 primary dashboard mutates (inbox resolve, execute, local review, budget reset) must send Idempotency-Key"
);
assert.match(dashboardJs, /async function runOperatorExecute\(\)[\s\S]*?setButtonBusy\(/);

console.log(`DASHBOARD_SAFETY_HARNESS_TESTS_OK ids=${jsIds.length} routes=${dashboardRoutes.length}`);
