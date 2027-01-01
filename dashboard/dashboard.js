function prefersReducedMotion() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function escapeHtml(text) {
  if (!text) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function formatFetchError(error) {
  const status = Number.isFinite(Number(error?.status)) ? `HTTP ${Number(error.status)}` : "request_failed";
  const code = error?.code ? ` ${String(error.code)}` : "";
  const message = String(error?.message || "Unknown error").trim();
  return `${status}${code}: ${message}`;
}

let clientIdempotencySeq = 0;
const pendingClientIdempotencyKeys = new Map();

function buildClientIdempotencyKey(action, token) {
  clientIdempotencySeq += 1;
  const safeAction = String(action || "act").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "act";
  const tokenHint = String(token || "").replace(/[^A-Za-z0-9_-]/g, "").slice(-12) || "op";
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
    : `${Date.now().toString(36)}_${clientIdempotencySeq}_${Math.random().toString(36).slice(2, 8)}`;
  return `op_${safeAction}_${tokenHint}_${rand}`.slice(0, 128);
}

function acquirePendingIdempotencyKey(slot, payloadFingerprint, action, hint) {
  const existing = pendingClientIdempotencyKeys.get(slot);
  if (existing && existing.payloadFingerprint === payloadFingerprint) {
    return existing.key;
  }
  const key = buildClientIdempotencyKey(action, hint);
  pendingClientIdempotencyKeys.set(slot, { key, payloadFingerprint });
  return key;
}

function shouldKeepIdempotencyKeyOnError(error) {
  const status = Number(error?.status);
  const code = String(error?.code || error?.body?.code || "");
  if (code === "IDEMPOTENCY_IN_FLIGHT") return true;
  if (!Number.isFinite(status) || status === 0 || status >= 500 || status === 408 || status === 429) {
    return true;
  }
  return false;
}

function settlePendingIdempotencyKey(slot, { clear = true } = {}) {
  if (clear) pendingClientIdempotencyKeys.delete(slot);
}

function scheduleSlowPendingAnnouncement(message, thresholdMs = 400) {
  const delay = Number.isFinite(Number(thresholdMs)) && Number(thresholdMs) > 0 ? Number(thresholdMs) : 400;
  let fired = false;
  const handle = setTimeout(() => {
    fired = true;
    announceOperatorStatus(message);
  }, delay);
  return {
    cancel() {
      clearTimeout(handle);
    },
    didFire() {
      return fired;
    },
  };
}

const DASHBOARD_SLASH_COMMANDS = Object.freeze({
  "/mission": "Summarize Dizzy's core mission, continuity principles, and forward horizon.",
  "/memory-rules": "Audit trust zone boundaries, memory access rules, and memory decay rules using only context available to this dispatch.",
  "/router-status": "Explain current router status, fail-closed boundaries, selected seat behavior, and local process isolation. Do not claim live availability unless the receipt shows it.",
  "/status": "Check current dashboard-visible system status. Distinguish live runtime evidence, stale receipts, simulated fixtures, and unavailable data.",
});

function expandDashboardSlashCommand(text) {
  const raw = String(text || "").trim();
  const [command, ...rest] = raw.split(/\s+/);
  const expanded = Object.prototype.hasOwnProperty.call(DASHBOARD_SLASH_COMMANDS, command.toLowerCase())
    ? DASHBOARD_SLASH_COMMANDS[command.toLowerCase()]
    : "";
  if (typeof expanded !== "string") return raw;
  if (!expanded) return raw;
  const suffix = rest.join(" ").trim();
  return suffix ? `${expanded}\n\nOperator note: ${suffix}` : expanded;
}

async function loadData() {
  try {
    const data = await fetchJson("/api/dashboard-data");
    const runtimeBadge = document.getElementById("runtime-status-badge");
    if (runtimeBadge) {
      runtimeBadge.className = "badge badge-emerald";
      runtimeBadge.innerHTML = '<span class="status-dot"></span>Local API reachable';
    }
    const chatBackendBadge = document.getElementById("chat-backend-badge");
    if (chatBackendBadge) {
      const backend = data.runtime?.chat_backend || data.runtime?.chat_backend_status || "Route unverified";
      chatBackendBadge.className = "badge badge-primary";
      chatBackendBadge.textContent = backend;
    }
    document.getElementById("active-pack").innerText = data.prompt_sources.length ? "Custom/Core" : "None";
    document.getElementById("prompt-sources-list").innerHTML = data.prompt_sources.map((source) => `
      <li class="prompt-item">
        <span class="prompt-path">${escapeHtml(source.id)}</span>
        <span class="badge ${source.role === "constitutional" ? "badge-primary" : "badge-amber"}">${escapeHtml(source.role)}</span>
      </li>
    `).join("");

    const lifecycleBox = document.getElementById("memory-lifecycle-summary");
    if (lifecycleBox) {
      const cm = data.cognitive_memory;
      if (!cm) {
        lifecycleBox.innerHTML = `
          <div class="summary-title">Cognitive Memory Lifecycle &amp; Expiry Telemetry</div>
          <div class="summary-lines"><div>Telemetry field not reported by local API.</div></div>
        `;
      } else {
        const zones = ["private_self", "trusted_collaborator", "paid_public", "outside_contact"];
        const zoneRows = zones.map((zone) => {
          const z = cm.by_zone?.[zone] || {};
          const ttlLabel = z.ttl_ceiling_days === null || z.ttl_ceiling_days === undefined ? "none" : `${z.ttl_ceiling_days}d`;
          return `
            <tr>
              <td><span class="file-path">${escapeHtml(zone)}</span></td>
              <td data-numeric class="numeric-col">${Number(z.active || 0)}</td>
              <td data-numeric class="numeric-col">${Number(z.expiring_soon || 0)}</td>
              <td data-numeric class="numeric-col">${Number(z.expired || 0)}</td>
              <td data-numeric class="numeric-col">${Number(z.archived || 0)}</td>
              <td data-numeric class="numeric-col">${escapeHtml(ttlLabel)}</td>
            </tr>
          `;
        }).join("");
        const statusText = cm.wiki_exists
          ? `Observed ${cm.total_entries} compiled wiki entries (${cm.active_count} active, ${cm.expiring_soon_count} expiring soon, ${cm.expired_count} overdue expired, ${cm.archived_count} archived, ${cm.tainted_count} tainted).`
          : "No compiled cognitive wiki entries yet (memory/wiki/entries not initialized). Zone TTL ceilings are enforced on capture.";
        const decayControls = cm.wiki_exists
          ? `
            <div style="margin-top: 0.75rem; display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center;">
              <button type="button" class="btn" data-memory-decay-preview="1">Preview Memory Decay</button>
              <span class="memory-decay-result" style="color: var(--text-muted); font-size: 0.82rem;">Dry-run preview before archiving expired entries.</span>
            </div>
          `
          : "";
        lifecycleBox.innerHTML = `
          <div class="summary-title">Cognitive Memory Lifecycle &amp; Expiry Telemetry</div>
          <div class="summary-lines">
            <div>${escapeHtml(statusText)}</div>
          </div>
          <table class="results-table" style="margin-top: 0.75rem;">
            <thead>
              <tr>
                <th>Trust Zone</th>
                <th data-numeric class="numeric-col">Active</th>
                <th data-numeric class="numeric-col">Expiring (&lt;=3d)</th>
                <th data-numeric class="numeric-col">Overdue</th>
                <th data-numeric class="numeric-col">Archived</th>
                <th data-numeric class="numeric-col">TTL Ceiling</th>
              </tr>
            </thead>
            <tbody>${zoneRows}</tbody>
          </table>
          ${decayControls}
        `;
      }
    }

    const memoryList = document.getElementById("memory-docs-list");
    if (!data.docs?.length) {
      memoryList.innerHTML = '<div style="color: var(--text-muted); text-align: center; padding: 2rem;">No indexed memory items found.</div>';
    } else {
      memoryList.innerHTML = data.docs.map((doc) => {
        const confidencePct = Math.round(doc.confidence * 100);
        const decayPct = Math.round(doc.decay * 100);
        return `
          <div class="doc-item">
            <div class="doc-header">
              <span class="doc-path">${escapeHtml(doc.id)}</span>
              <span class="badge badge-primary">${escapeHtml(doc.kind)}</span>
            </div>
            <div class="doc-metrics">
              <div class="doc-metric">
                <span style="font-size: 0.8rem; color: var(--text-muted); margin-right: 0.5rem;">Confidence:</span>
                <div class="bar-container"><div class="bar-fill" style="width: ${confidencePct}%; background-color: var(--cyan);"></div></div>
                <span class="metric-value">${confidencePct}%</span>
              </div>
              <div class="doc-metric">
                <span style="font-size: 0.8rem; color: var(--text-muted); margin-right: 0.5rem;">Decay Factor:</span>
                <div class="bar-container"><div class="bar-fill" style="width: ${decayPct}%; background-color: ${doc.decay < 0.5 ? "var(--rose)" : "var(--emerald)"};"></div></div>
                <span class="metric-value">${decayPct}% (${Math.round(doc.ageInDays)}d old)</span>
              </div>
            </div>
          </div>
        `;
      }).join("");
    }
    await loadReceiptsTelemetry();
  } catch (error) {
    console.error(error);
    const runtimeBadge = document.getElementById("runtime-status-badge");
    if (runtimeBadge) {
      runtimeBadge.className = "badge badge-rose";
      runtimeBadge.innerHTML = '<span class="status-dot"></span>Local API unavailable';
    }
    const chatBackendBadge = document.getElementById("chat-backend-badge");
    if (chatBackendBadge) {
      chatBackendBadge.className = "badge badge-rose";
      chatBackendBadge.textContent = "Route unavailable";
    }
    document.getElementById("active-pack").innerText = "Unavailable";
    document.getElementById("prompt-sources-list").innerHTML = `
      <li class="prompt-item">
        <span class="prompt-path">Local API unavailable</span>
        <span class="badge badge-rose">offline</span>
      </li>
    `;
    const lifecycleBox = document.getElementById("memory-lifecycle-summary");
    if (lifecycleBox) {
      lifecycleBox.innerHTML = `
        <div class="summary-title">Cognitive Memory Lifecycle &amp; Expiry Telemetry</div>
        <div class="summary-lines"><div>Cognitive memory telemetry unavailable while local API is offline.</div></div>
      `;
    }
    document.getElementById("memory-docs-list").innerHTML = `
      <div style="color: var(--text-muted); text-align: center; padding: 2rem;">
        Local dashboard data is unavailable. ${escapeHtml(formatFetchError(error))}
      </div>
    `;
  }
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { ok: false, error: text || response.statusText };
  }
  if (!response.ok) {
    const error = new Error(body?.error || response.statusText || `HTTP ${response.status}`);
    error.status = response.status;
    error.code = body?.code || "";
    error.body = body;
    throw error;
  }
  return body;
}

function switchTab(tabId) {
  document.querySelectorAll(".tab").forEach((tab) => {
    const selected = tab.dataset.tabTarget === tabId;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-selected", selected ? "true" : "false");
  });
  document.querySelectorAll(".tab-content").forEach((content) => {
    const selected = content.id === tabId;
    content.classList.toggle("active", selected);
    content.toggleAttribute("hidden", !selected);
  });
}

async function runSearch() {
  const query = document.getElementById("search-query").value.trim();
  if (!query) return;
  const body = document.getElementById("search-results-body");
  body.innerHTML = '<tr><td colspan="5" style="text-align: center;">Retrieving...</td></tr>';
  try {
    const data = await fetchJson(`/api/dashboard-query?q=${encodeURIComponent(query)}`);
    if (!data.snippets?.length) {
      body.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted);">No matching snippets returned from the sieve.</td></tr>';
      return;
    }
    body.innerHTML = data.snippets.map((snippet) => {
      const reasons = snippet.reasons.map((reason) => `<span class="badge badge-amber" style="margin-right: 0.25rem;">${escapeHtml(reason)}</span>`).join("");
      return `
        <tr>
          <td><span class="file-path">${escapeHtml(snippet.id)}</span></td>
          <td data-numeric class="numeric-col">${Math.round((snippet.confidence ?? 1) * 100)}%</td>
          <td data-numeric class="numeric-col">${Math.round((snippet.decay ?? 1) * 100)}%</td>
          <td data-numeric class="numeric-col" style="font-weight: bold; color: var(--emerald);">${Number(snippet.score).toFixed(2)}</td>
          <td>${reasons || '<span style="color:var(--text-muted); font-size:0.8rem;">None</span>'}</td>
        </tr>
      `;
    }).join("");
  } catch (error) {
    const isUnauthorized = error.status === 401 || error.code === "LOCAL_CONTROL_UNAUTHORIZED";
    const message = isUnauthorized
      ? "Retrieval blocked: dashboard token is missing or expired. Log in again with the operator token."
      : `Query blocked or unavailable: ${formatFetchError(error)}`;
    body.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--rose);">${escapeHtml(message)}</td></tr>`;
  }
}

function rawDetails(label, value, open = false) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return `
    <details class="raw-json"${open ? " open" : ""}>
      <summary>${escapeHtml(label)}</summary>
      <pre class="console-pre">${escapeHtml(text)}</pre>
    </details>
  `;
}

function summaryCard({ title, tone = "", lines = [], facts = [] }) {
  const lineHtml = lines.length
    ? `<div class="summary-lines">${lines.map((line) => `<div>${escapeHtml(line)}</div>`).join("")}</div>`
    : "";
  const factHtml = facts.length
    ? `<div class="summary-grid">${facts.map((fact) => `
        <div class="summary-item">
          <span class="summary-label">${escapeHtml(fact.label)}</span>
          <span class="summary-value">${escapeHtml(fact.value)}</span>
        </div>
      `).join("")}</div>`
    : "";
  return `
    <div class="summary-card ${escapeHtml(tone)}">
      <div class="summary-title">${escapeHtml(title)}</div>
      ${lineHtml}
      ${factHtml}
    </div>
  `;
}

function setPanel(id, html, { focus = false } = {}) {
  const el = document.getElementById(id);
  el.innerHTML = html;
  if (focus) {
    el.closest(".console-panel")?.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "nearest",
    });
  }
}

function setTrace(value) {
  setPanel("console-trace", `${summaryCard({
    title: typeof value === "string" ? value : "Trace updated",
    lines: typeof value === "string" ? [] : [String(value?.status || "Raw trace available.")],
  })}${rawDetails("Raw JSON", value, true)}`);
}

function setReceipt(value) {
  setPanel("console-receipt", `${summaryCard({
    title: typeof value === "string" ? value : "Receipt updated",
    lines: typeof value === "string" ? [] : ["Raw receipt details are available below."],
  })}${rawDetails("Raw JSON", value, true)}`);
}

function boolLabel(value, yes, no) {
  return value ? yes : no;
}

function previewText(value, maxChars = 360) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 3)}...`;
}

function formatExpiry(expiry) {
  if (expiry?.expired) return "Expired";
  if (expiry?.remaining_hours == null) return "Unknown";
  const hours = Math.max(0, Number(expiry.remaining_hours) || 0);
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  if (days <= 0) return `expires in ${remHours}h`;
  return `expires in ${days}d ${remHours}h`;
}

function formatIso(value) {
  if (!value) return "unknown";
  try {
    return new Date(value).toLocaleString();
  } catch {
    return String(value);
  }
}

function renderReceiptSummary(receipt, raw = receipt, { focus = false } = {}) {
  if (!receipt) {
    setPanel("console-receipt", summaryCard({
      title: "No receipt returned",
      tone: "warning",
      lines: ["The run completed without a capability receipt."],
    }), { focus });
    return;
  }

  const skills = receipt.skills || {};
  const loadedSkills = Array.isArray(skills.loaded) && skills.loaded.length
    ? skills.loaded.join(", ")
    : "none";
  const blocked = Array.isArray(receipt.blocked_context) && receipt.blocked_context.length
    ? receipt.blocked_context.join(", ")
    : "none";

  setPanel("console-receipt", `
    ${summaryCard({
      title: "Capability receipt",
      tone: "success",
      lines: [
        `Trust zone: ${receipt.trust_zone || "unknown"}`,
        `Retention: ${receipt.retention_scope || "unknown"}`,
      ],
      facts: [
        { label: "Repo retrieval", value: boolLabel(receipt.repo_retrieval_allowed, "allowed", "blocked") },
        { label: "Durable memory", value: boolLabel(receipt.durable_memory_allowed, "allowed", "blocked") },
        { label: "Private memory", value: boolLabel(receipt.private_memory_access, "accessed", "not accessed") },
        { label: "Skills", value: loadedSkills },
        { label: "Blocked context", value: blocked },
        { label: "Deletion path", value: receipt.boundary_crossing?.revocation_or_deletion_path || "unknown" },
      ],
    })}
    ${rawDetails("Raw receipt JSON", raw)}
  `, { focus });
}

function renderExecutionTrace(result, raw = result) {
  const retained = result.retention_scope === "conversation_only";
  const blockedReason = raw?.router_receipt?.fallback?.blocked_reason
    || raw?.router_receipt?.routing_policy?.fail_closed_reason
    || "";
  const routingFailedClosed = raw?.router_receipt?.routing_policy?.status === "failed_closed";
  const explicitErrorPrefix = /^(?:security exception|error|dispatch failed|blocked by policy):/i.test(String(result.text || "").trim());
  const hasStructuredWarning = Boolean(blockedReason || routingFailedClosed || raw?.error || explicitErrorPrefix);
  const hasError = result.ok === false || hasStructuredWarning;
  const tone = result.ok === false ? "danger" : hasStructuredWarning ? "warning" : "success";
  const title = result.ok === false
    ? "Execution failed"
    : hasStructuredWarning
      ? "Execution blocked or degraded"
      : retained
        ? "Client continuity record created"
        : "Ephemeral execution complete";
  setPanel("console-trace", `
    ${summaryCard({
      title,
      tone,
      lines: [
        hasError
          ? (blockedReason ? `Blocked/degraded reason: ${blockedReason}` : "Server returned a blocked or error response; inspect details below.")
          : (retained ? "This run was retained as client-scoped continuity." : "No continuity record was retained."),
        result.text ? `Assistant result: ${previewText(result.text)}` : `Result kind: ${result.kind || "unknown"}`,
      ],
      facts: [
        { label: "Mode", value: result.continuity_mode || "unknown" },
        { label: "Retention", value: result.retention_scope || "unknown" },
        { label: "Record", value: retained ? result.conversation_key : "none retained" },
      ],
    })}
    ${rawDetails("Raw response JSON", raw)}
  `, { focus: true });
}

function renderConversationRows(rows = []) {
  if (!rows.length) {
    return summaryCard({
      title: "No conversation rows",
      tone: "warning",
      lines: ["The export did not include transcript rows."],
    });
  }
  return `
    <div class="conversation-list">
      ${rows.map((row) => {
        const role = String(row.role || "entry").toLowerCase();
        const klass = role === "user" ? "bubble-user" : "bubble-assistant";
        return `
          <div class="bubble ${klass}">
            <div class="bubble-meta">${escapeHtml(role)} - ${escapeHtml(formatIso(row.t))}</div>
            <div>${escapeHtml(row.text || JSON.stringify(row))}</div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

function renderExportTrace(result, raw = result) {
  const exclusions = result.redaction?.excludes?.length
    ? result.redaction.excludes.join(", ")
    : "standard private/sensitive exclusions";
  const workflowState = String(result.workflow_state || (result.export_sha256 ? "exported" : "exported")).toLowerCase();
  const isVerified = workflowState === "verified" || result.checksum_verified === true || result.verified === true;
  const isFailed = result.ok === false || workflowState === "verification_failed" || workflowState === "revoked";
  const tone = isFailed ? "danger" : isVerified ? "success" : "";
  const title = isFailed
    ? "Export verification failed or revoked"
    : isVerified
      ? "Export snapshot verified"
      : "Export snapshot ready";
  const statusLine = isFailed
    ? "Export snapshot cannot be trusted; inspect state and error details."
    : isVerified
      ? "Retained client continuity snapshot exported and verified."
      : (result.export_sha256
        ? "Staging snapshot exported with SHA-256 digest (verify digest separately before external trust)."
        : "Staging snapshot exported for local inspection (unverified JSON).");
  const actionButtons = [];
  if (!isVerified && !isFailed && result.export_sha256) {
    actionButtons.push('<button type="button" class="btn" data-continuity-verify="1">Verify Export Digest</button>');
  }
  if (result.export_sha256 && workflowState !== "revoked") {
    actionButtons.push('<button type="button" class="btn btn-danger" data-continuity-revoke-export="1">Revoke Export Digest</button>');
  }
  const verifyButtonHtml = actionButtons.length
    ? `<div style="margin-top: 0.75rem; display: flex; flex-wrap: wrap; gap: 0.5rem;">${actionButtons.join("")}</div>`
    : "";
  const extraFacts = [];
  if (result.verification_receipt?.receipt_sha256) {
    extraFacts.push({ label: "Verify receipt", value: `${String(result.verification_receipt.receipt_sha256).slice(0, 16)}...` });
  }
  if (result.revocation_receipt?.receipt_sha256) {
    extraFacts.push({ label: "Revoke receipt", value: `${String(result.revocation_receipt.receipt_sha256).slice(0, 16)}...` });
  }
  if (isFailed && (result.error || result.message)) {
    extraFacts.push({ label: "Reason", value: String(result.error || result.message) });
  }
  setPanel("console-trace", `
    ${summaryCard({
      title,
      tone,
      lines: [
        statusLine,
        `Redaction excludes: ${exclusions}`,
      ],
      facts: [
        { label: "Record", value: result.conversation_key || "unknown" },
        { label: "Workflow state", value: workflowState },
        { label: "Digest", value: result.export_sha256 ? `${String(result.export_sha256).slice(0, 16)}...` : "none" },
        { label: "History rows", value: String(result.counts?.history_rows ?? 0) },
        { label: "Conversation rows", value: String(result.counts?.conversation_rows ?? 0) },
        { label: "Format", value: result.format || "json" },
        ...extraFacts,
      ],
    })}
    ${verifyButtonHtml}
    ${renderConversationRows(result.conversation || [])}
    ${rawDetails("Raw export JSON", raw)}
  `, { focus: true });
}

function renderAuditList(title, items, formatter) {
  if (!items?.length) {
    return summaryCard({
      title,
      lines: ["None reported in persisted audit sources."],
    });
  }
  return `
    <div class="summary-card">
      <div class="summary-title">${escapeHtml(title)}</div>
      <div class="summary-lines">
        ${items.map((item) => `<div>${escapeHtml(formatter(item))}</div>`).join("")}
      </div>
    </div>
  `;
}

function renderAuditTrace(audit, raw = audit) {
  const recordState = audit.record_state || audit.integrity?.status || "unknown";
  const retrievalStatus = audit.retrieval?.status || "unknown";
  const tone = recordState === "failed"
    ? "danger"
    : recordState === "review_anomalies" || recordState === "deleted"
      ? "warning"
      : "";
  const anomalies = audit.integrity?.anomalies || [];
  setPanel("console-trace", `
    ${summaryCard({
      title: "Continuity audit",
      tone,
      lines: [
        "Best-effort reconstruction from local logs and persisted receipts.",
        `Proof limit: ${audit.proof_limit || "unknown"}`,
        `Certainty: ${audit.certainty || "unknown"}`,
      ],
      facts: [
        { label: "Record", value: audit.conversation_key || "unknown" },
        { label: "Lifecycle", value: recordState },
        { label: "Retrieval status", value: retrievalStatus },
        { label: "History rows", value: String(audit.counts?.history_rows ?? 0) },
        { label: "Conversation rows", value: String(audit.counts?.conversation_rows ?? 0) },
        { label: "Deletion events", value: String(audit.counts?.deletion_events ?? 0) },
        { label: "Anomalies", value: String(audit.counts?.anomalies ?? anomalies.length) },
        { label: "Repo retrieval", value: boolLabel(audit.boundary?.repo_retrieval_allowed, "allowed", "blocked") },
        { label: "Private memory", value: boolLabel(audit.boundary?.private_memory_access, "accessed", "not accessed") },
      ],
    })}
    ${summaryCard({
      title: "Audit sources",
      lines: [
        `History: ${audit.source?.history_path || "unknown"}`,
        `Conversation: ${audit.source?.conversation_path || "none"} (${audit.source?.conversation_file_exists ? "exists" : "missing"})`,
        `Deletion log: ${audit.revocation?.deletion_log_path || "unknown"}`,
        `Revocation command: ${audit.revocation?.delete_command || "unknown"}`,
      ],
    })}
    ${renderAuditList("Retrieved files reported by receipts", audit.retrieval?.retrieved_files || [], (item) => item)}
    ${renderAuditList("Filtered retrieval decisions (query token matches only)", audit.retrieval?.filtered_files || [], (item) => `${item.path || "unknown"} - ${item.reason || "unknown"}${item.details ? ` - ${item.details}` : ""}`)}
    ${renderAuditList("Anomalies", anomalies, (item) => `${item.kind || "unknown"} from ${item.source || "unknown"} (${item.severity || "notice"})`)}
    ${rawDetails("Raw audit JSON", raw, true)}
  `, { focus: true });
}

function renderRevocationTrace(result, raw = result) {
  setPanel("console-trace", `
    ${summaryCard({
      title: result.deleted ? "Record revoked" : "Record not found",
      tone: result.deleted ? "success" : "warning",
      lines: [
        result.deleted
          ? "The selected client continuity record was removed."
          : "No retained file was removed for this key.",
      ],
      facts: [
        { label: "Record", value: result.conversation_key || "unknown" },
        { label: "Conversation file", value: result.removed_conversation_file ? "removed" : "not removed" },
        { label: "History rows", value: String(result.removed_history_rows ?? 0) },
        { label: "Deletion log", value: result.deletion_log_path || "unknown" },
      ],
    })}
    ${rawDetails("Raw revocation JSON", raw)}
  `, { focus: true });
}

function setButtonBusy(button, text) {
  if (!button) return;
  button.dataset.originalText = button.dataset.originalText || button.textContent;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.textContent = text;
}

function flashButtonDone(button, text, className = "btn-success") {
  if (!button) return;
  const original = button.dataset.originalText || button.textContent;
  button.textContent = text;
  button.classList.add(className);
  window.setTimeout(() => {
    button.textContent = original;
    button.classList.remove(className);
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }, 1500);
}

function resetButton(button) {
  if (!button) return;
  button.textContent = button.dataset.originalText || button.textContent;
  button.disabled = false;
  button.removeAttribute("aria-busy");
}

function renderRecords(report) {
  const body = document.getElementById("console-records-body");
  if (!report.records?.length) {
    body.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted);">No retained client continuity records.</td></tr>';
    return;
  }
  body.innerHTML = report.records.map((record) => {
    const expiry = record.expiry?.expired
      ? '<span class="badge badge-rose">Expired</span>'
      : escapeHtml(formatExpiry(record.expiry));
    return `
      <tr>
        <td><span class="file-path">${escapeHtml(record.conversation_key)}</span></td>
        <td>${escapeHtml(record.client_id || "unknown")}</td>
        <td>${escapeHtml(record.service_id || "unknown")}</td>
        <td data-numeric class="numeric-col">${Number(record.history?.rows ?? 0)}</td>
        <td>${expiry}</td>
        <td>
          <div class="record-actions">
            <button class="btn btn-secondary btn-small" type="button" data-continuity-audit="${escapeHtml(record.conversation_key)}">Audit</button>
            <button class="btn btn-secondary btn-small" type="button" data-continuity-export="${escapeHtml(record.conversation_key)}">Export</button>
            <button class="btn btn-danger btn-small" type="button" data-continuity-delete="${escapeHtml(record.conversation_key)}">Revoke</button>
          </div>
        </td>
      </tr>
    `;
  }).join("");
}

async function loadContinuityRecords() {
  const body = document.getElementById("console-records-body");
  body.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted);">Retrieving records...</td></tr>';
  try {
    const report = await fetchJson("/api/operator-continuity");
    renderRecords(report);
  } catch (error) {
    body.innerHTML = `<tr><td colspan="6" style="text-align: center; color: var(--rose);">${escapeHtml(error.message)}</td></tr>`;
  }
}

async function runOperatorExecute() {
  const button = document.getElementById("console-execute-button");
  if (button?.disabled) return;
  const brief = document.getElementById("console-brief").value.trim();
  const continuityMode = document.getElementById("console-continuity-mode").value;
  const payload = {
    brief,
    continuity_mode: continuityMode,
    client_id: document.getElementById("console-client-id").value.trim(),
    service_id: document.getElementById("console-service-id").value.trim(),
  };
  const payloadJson = JSON.stringify(payload);
  const idempotencySlot = "operator_execute";
  const idempotencyKey = acquirePendingIdempotencyKey(
    idempotencySlot,
    payloadJson,
    "execute",
    payload.client_id || continuityMode || "brief"
  );
  setButtonBusy(button, "Executing...");
  const slowTimer = setTimeout(() => {
    announceOperatorStatus("Waiting for server execution confirmation...");
  }, 400);
  setTrace({ status: "running", request: payload });
  setReceipt("Running...");
  try {
    const result = await fetchJson("/api/operator-execute", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: payloadJson,
    });
    clearTimeout(slowTimer);
    settlePendingIdempotencyKey(idempotencySlot, { clear: true });
    const responseSummary = {
      ok: result.ok,
      kind: result.kind,
      continuity_mode: result.continuity_mode,
      retention_scope: result.retention_scope,
      conversation_key: result.conversation_key,
      text: result.text,
    };
    renderExecutionTrace(responseSummary, result);
    renderReceiptSummary(result.capability_receipt, {
      capability_receipt: result.capability_receipt || null,
      retrieval_audit: result.capability_receipt?.retrieval_audit || null,
      skills: result.capability_receipt?.skills || null,
    });
    announceOperatorStatus(result.ok === false ? "Brief execution reported an error." : "Brief execution completed by server.");
    await loadContinuityRecords();
    flashButtonDone(button, "Executed");
  } catch (error) {
    clearTimeout(slowTimer);
    settlePendingIdempotencyKey(idempotencySlot, { clear: !shouldKeepIdempotencyKeyOnError(error) });
    resetButton(button);
    announceOperatorStatus(`Brief execution failed: ${formatFetchError(error)}`);
    setPanel("console-trace", `${summaryCard({
      title: "Execution failed",
      tone: "danger",
      lines: [error.message],
    })}${rawDetails("Raw error", { status: "failed", error: error.message }, true)}`, { focus: true });
    setReceipt("No receipt.");
  }
}

async function auditContinuityRecord(key, button) {
  setButtonBusy(button, "Auditing...");
  setTrace({ status: "auditing", conversation_key: key });
  try {
    const result = await fetchJson(`/api/operator-continuity/audit?conversation_key=${encodeURIComponent(key)}`);
    renderAuditTrace(result);
    flashButtonDone(button, "Audited");
  } catch (error) {
    resetButton(button);
    setPanel("console-trace", `${summaryCard({
      title: "Audit failed",
      tone: "danger",
      lines: [error.message],
      facts: [{ label: "Record", value: key }],
    })}${rawDetails("Raw error", { status: "audit_failed", conversation_key: key, error: error.message }, true)}`, { focus: true });
  }
}

let lastExportedContinuitySnapshot = null;

async function exportContinuityRecord(key, button) {
  setButtonBusy(button, "Exporting...");
  setTrace({ status: "exporting", conversation_key: key });
  try {
    const result = await fetchJson(`/api/operator-continuity/export?conversation_key=${encodeURIComponent(key)}`);
    lastExportedContinuitySnapshot = result;
    renderExportTrace(result);
    flashButtonDone(button, "Exported");
  } catch (error) {
    resetButton(button);
    setPanel("console-trace", `${summaryCard({
      title: "Export failed",
      tone: "danger",
      lines: [error.message],
      facts: [{ label: "Record", value: key }],
    })}${rawDetails("Raw error", { status: "export_failed", conversation_key: key, error: error.message }, true)}`, { focus: true });
  }
}

async function verifyContinuityExportSnapshot(button) {
  if (!lastExportedContinuitySnapshot || button?.disabled) return;
  const targetSnapshot = lastExportedContinuitySnapshot;
  const targetDigest = String(targetSnapshot.export_sha256 || "export");
  const payloadJson = JSON.stringify({ snapshot: targetSnapshot });
  const verifySlot = `cont_verify:${targetDigest}`;
  const idempotencyKey = acquirePendingIdempotencyKey(verifySlot, payloadJson, "verify_export", targetDigest);
  setButtonBusy(button, "Verifying...");
  const slowPending = scheduleSlowPendingAnnouncement("Waiting for server verification of continuity export digest...");
  try {
    const verifiedResult = await fetchJson("/api/operator-continuity/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: payloadJson,
    });
    slowPending.cancel();
    settlePendingIdempotencyKey(verifySlot, { clear: true });
    if (lastExportedContinuitySnapshot !== targetSnapshot) return;
    const merged = {
      ...targetSnapshot,
      ...verifiedResult,
    };
    lastExportedContinuitySnapshot = merged;
    renderExportTrace(merged, merged);
    announceOperatorStatus("Continuity export SHA-256 digest verified.");
  } catch (error) {
    slowPending.cancel();
    settlePendingIdempotencyKey(verifySlot, { clear: !shouldKeepIdempotencyKeyOnError(error) });
    if (lastExportedContinuitySnapshot !== targetSnapshot) return;
    if (error.body && (error.body.workflow_state === "verification_failed" || error.body.workflow_state === "revoked")) {
      const merged = {
        ...targetSnapshot,
        ...error.body,
        verified: false,
        checksum_verified: false,
      };
      lastExportedContinuitySnapshot = merged;
      renderExportTrace(merged, error.body);
      announceOperatorStatus(`Export verification failed: ${error.body.error || error.message}`);
      return;
    }
    resetButton(button);
    announceOperatorStatus(`Export verification error: ${formatFetchError(error)}`);
  }
}

async function revokeContinuityExportSnapshot(button) {
  if (!lastExportedContinuitySnapshot?.export_sha256 || button?.disabled) return;
  const targetSnapshot = lastExportedContinuitySnapshot;
  const targetDigest = targetSnapshot.export_sha256;
  if (!window.confirm(`Permanently revoke export digest ${String(targetDigest).slice(0, 16)}...? Older copies of this snapshot will fail future verification.`)) {
    return;
  }
  const payloadJson = JSON.stringify({
    export_sha256: targetDigest,
    conversation_key: targetSnapshot.conversation_key || "",
    reason: "operator_dashboard_revoked",
    confirm: true,
  });
  const revokeSlot = `cont_revoke:${targetDigest}`;
  const idempotencyKey = acquirePendingIdempotencyKey(revokeSlot, payloadJson, "revoke_export", targetDigest);
  setButtonBusy(button, "Revoking...");
  const slowPending = scheduleSlowPendingAnnouncement("Waiting for server confirmation on export digest revocation...");
  try {
    const revoked = await fetchJson("/api/operator-continuity/revoke-export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: payloadJson,
    });
    slowPending.cancel();
    settlePendingIdempotencyKey(revokeSlot, { clear: true });
    if (lastExportedContinuitySnapshot?.export_sha256 !== targetDigest) return;
    const merged = {
      ...lastExportedContinuitySnapshot,
      ...revoked,
      ok: false,
      verified: false,
      checksum_verified: false,
      workflow_state: "revoked",
      error: "EXPORT_REVOKED",
    };
    lastExportedContinuitySnapshot = merged;
    renderExportTrace(merged, revoked);
    announceOperatorStatus("Continuity export digest permanently revoked.");
  } catch (error) {
    slowPending.cancel();
    settlePendingIdempotencyKey(revokeSlot, { clear: !shouldKeepIdempotencyKeyOnError(error) });
    if (lastExportedContinuitySnapshot?.export_sha256 !== targetDigest) return;
    resetButton(button);
    announceOperatorStatus(`Export revocation failed: ${formatFetchError(error)}`);
  }
}

async function previewCognitiveMemoryDecay(button) {
  if (button?.disabled) return;
  const box = document.getElementById("memory-lifecycle-summary");
  const resultSpan = box ? box.querySelector(".memory-decay-result") : null;
  setButtonBusy(button, "Previewing...");
  const slowPending = scheduleSlowPendingAnnouncement("Scanning cognitive memory wiki for expired entries...");
  try {
    const preview = await fetchJson("/api/operator/memory-decay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dry_run: true }),
    });
    slowPending.cancel();
    resetButton(button);
    const total = Number(preview.total_candidates || 0);
    if (resultSpan) {
      if (total === 0) {
        resultSpan.innerHTML = "Preview: 0 entries overdue or due for confidence decay.";
      } else {
        const msg = `Preview: ${preview.would_archive_expired_count} expired to archive, ${preview.would_archive_confidence_count} low-confidence to archive, ${preview.would_decay_count} to decay.`;
        resultSpan.innerHTML = `${escapeHtml(msg)} <button type="button" class="btn btn-danger" data-memory-decay-commit="1" style="margin-left: 0.5rem;">Confirm &amp; Archive Expired</button>`;
      }
    }
    announceOperatorStatus(`Memory decay preview ready (${total} candidate entries).`);
  } catch (error) {
    slowPending.cancel();
    resetButton(button);
    if (resultSpan) resultSpan.textContent = `Preview failed: ${formatFetchError(error)}`;
    announceOperatorStatus(`Memory decay preview failed: ${formatFetchError(error)}`);
  }
}

async function commitCognitiveMemoryDecay(button) {
  if (button?.disabled) return;
  if (!window.confirm("Archive expired entries and persist cognitive memory decay?")) return;
  const box = document.getElementById("memory-lifecycle-summary");
  const resultSpan = box ? box.querySelector(".memory-decay-result") : null;
  setButtonBusy(button, "Archiving...");
  const pendingKey = "memory_decay:commit";
  const idempotencyKey = acquirePendingIdempotencyKey(
    pendingKey,
    '{"dry_run":false,"confirm":true}',
    "mem_decay",
    "commit"
  );
  const slowPending = scheduleSlowPendingAnnouncement("Waiting for server confirmation on memory decay archive...");
  try {
    const committed = await fetchJson("/api/operator/memory-decay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({ dry_run: false, confirm: true }),
    });
    slowPending.cancel();
    settlePendingIdempotencyKey(pendingKey, { clear: true });
    const receiptShort = committed.receipt?.receipt_sha256
      ? ` (receipt ${String(committed.receipt.receipt_sha256).slice(0, 12)}...)`
      : "";
    announceOperatorStatus(`Memory decay committed: ${committed.archived_count} archived, ${committed.decayed_count} decayed${receiptShort}.`);
    await loadData();
  } catch (error) {
    slowPending.cancel();
    settlePendingIdempotencyKey(pendingKey, { clear: !shouldKeepIdempotencyKeyOnError(error) });
    resetButton(button);
    if (resultSpan) resultSpan.textContent = `Commit failed: ${formatFetchError(error)}`;
    announceOperatorStatus(`Memory decay commit failed: ${formatFetchError(error)}`);
  }
}

async function deleteContinuityRecord(key, button) {
  if (!window.confirm(`Revoke continuity record ${key}?`)) return;
  const payloadJson = JSON.stringify({ conversation_key: key });
  const deleteSlot = `cont_del:${key}`;
  const idempotencyKey = acquirePendingIdempotencyKey(deleteSlot, payloadJson, "delete_continuity", key);
  setButtonBusy(button, "Revoking...");
  setTrace({ status: "revoking", conversation_key: key });
  const slowPending = scheduleSlowPendingAnnouncement(`Waiting for server deletion receipt on ${key}...`);
  try {
    const result = await fetchJson("/api/operator-continuity/delete", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: payloadJson,
    });
    slowPending.cancel();
    settlePendingIdempotencyKey(deleteSlot, { clear: true });
    renderRevocationTrace(result);
    flashButtonDone(button, "Revoked");
    announceOperatorStatus(`Continuity record ${key} deleted by server.`);
    await loadContinuityRecords();
  } catch (error) {
    slowPending.cancel();
    settlePendingIdempotencyKey(deleteSlot, { clear: !shouldKeepIdempotencyKeyOnError(error) });
    resetButton(button);
    announceOperatorStatus(`Continuity deletion failed: ${formatFetchError(error)}`);
    setPanel("console-trace", `${summaryCard({
      title: "Revoke failed",
      tone: "danger",
      lines: [error.message],
      facts: [{ label: "Record", value: key }],
    })}${rawDetails("Raw error", { status: "revoke_failed", conversation_key: key, error: error.message }, true)}`, { focus: true });
  }
}

async function loadGovernanceData() {
  try {
    const hw = await fetchJson("/api/operator/hardware-status");
    const memoryUsedPct = Math.max(0, Math.min(100, Math.round(((hw.total_memory_gb - hw.free_memory_gb) / Math.max(hw.total_memory_gb, 0.01)) * 100)));
    document.getElementById("memory-bar-fill").style.width = `${memoryUsedPct}%`;
    document.getElementById("memory-val").textContent = `${hw.free_memory_gb} GB Free / ${hw.total_memory_gb} GB Total (${memoryUsedPct}% Used)`;
    document.getElementById("active-model-route").textContent = hw.active_model_route;
    document.getElementById("active-routing-basis").textContent = hw.active_routing_basis;

    const compPct = Math.round(hw.context_compression_ratio * 100);
    document.getElementById("compression-bar-fill").style.width = `${compPct}%`;
    document.getElementById("compression-val").textContent = `${compPct}% of Original`;

    const warningBanner = document.getElementById("routing-warning-banner");
    if (hw.context_compression_ratio < 0.50) {
      warningBanner.innerHTML = `
        <div class="warning-banner">
          <span style="font-weight: 700;">WARNING:</span>
          Context compression active - potential minor coherence loss on deep history.
        </div>
      `;
    } else {
      warningBanner.innerHTML = "";
    }

    const con = await fetchJson("/api/operator/consensus-map");
    
    // Update SVG Chain Nodes
    updateSvgNode("node-circle-codex", "node-text-codex", con.signing_chain.codex);
    updateSvgNode("node-circle-openclaude", "node-text-openclaude", con.signing_chain.openclaude);
    updateSvgNode("node-circle-antigravity", "node-text-antigravity", con.signing_chain.antigravity);

    // Update SVG Connection lines
    updateSvgLine("line-codex-openclaude", con.signing_chain.codex, con.signing_chain.openclaude);
    updateSvgLine("line-openclaude-antigravity", con.signing_chain.openclaude, con.signing_chain.antigravity);

    const statusBadge = document.getElementById("consensus-status-badge");
    statusBadge.textContent = con.consensus_status;
    statusBadge.className = "badge " + (con.consensus_status === "Consensus Reached" ? "badge-emerald" : con.consensus_status === "Vetoed" ? "badge-rose" : "badge-amber");
    document.getElementById("consensus-proof-limit").textContent = con.proof_limit || "not_cryptographic_not_live_multi_agent_protocol";

    // Render 2D Options Coordinates Map
    const coordMap = document.getElementById("coordinate-map");
    // Clear old nodes (keep grid and tooltip)
    const oldNodes = coordMap.querySelectorAll(".consensus-node");
    oldNodes.forEach(node => node.remove());

    const tooltip = document.getElementById("node-tooltip-element");

    // Coordinates mapping presets
    const coords = [
      { left: "25%", top: "35%", color: "#10b981" }, // Low friction
      { left: "60%", top: "65%", color: "#f59e0b" }, // Medium friction
      { left: "80%", top: "20%", color: "#f43f5e" }  // High friction
    ];

    con.options.forEach((opt, idx) => {
      const coord = coords[idx] || { left: `${20 + idx * 25}%`, top: `${30 + (idx % 2) * 30}%`, color: "#6366f1" };
      const dot = document.createElement("div");
      dot.className = "consensus-node";
      dot.style.left = coord.left;
      dot.style.top = coord.top;
      dot.style.color = coord.color;
      dot.style.backgroundColor = coord.color;
      
      dot.addEventListener("mouseenter", () => {
        tooltip.innerHTML = `
          <strong style="color: ${coord.color};">${escapeHtml(opt.option_id.toUpperCase())}</strong>: 
          ${escapeHtml(opt.description)} 
          (<span style="color: ${coord.color}; font-weight: bold;">${escapeHtml(opt.friction)} friction</span>)
        `;
        tooltip.style.opacity = "1";
      });

      dot.addEventListener("mouseleave", () => {
        tooltip.style.opacity = "0";
      });

      coordMap.appendChild(dot);
    });

    const pre = await fetchJson("/api/operator/sandbox-preflight");
    document.getElementById("sandbox-terminal-log").textContent = pre.logs;

  } catch (error) {
    console.error("Failed to load governance details:", error);
    document.getElementById("memory-val").textContent = "Unavailable";
    document.getElementById("active-model-route").textContent = "Unavailable";
    document.getElementById("active-model-route").className = "badge badge-rose";
    document.getElementById("active-routing-basis").textContent = `Local telemetry unavailable: ${formatFetchError(error)}`;
    document.getElementById("compression-val").textContent = "Unavailable";
    document.getElementById("routing-warning-banner").innerHTML = `
      <div class="warning-banner">
        <span style="font-weight: 700;">LOCAL DATA UNAVAILABLE:</span>
        Operator telemetry could not be loaded. ${escapeHtml(formatFetchError(error))}
      </div>
    `;
  }
}

function updateSvgNode(circleId, textId, status) {
  const circle = document.getElementById(circleId);
  const text = document.getElementById(textId);
  if (!circle || !text) return;

  text.textContent = status;

  if (status === "SIGNED") {
    circle.setAttribute("fill", "#064e3b");
    circle.setAttribute("stroke", "#10b981");
    circle.removeAttribute("filter");
    text.setAttribute("fill", "#34d399");
  } else if (status === "VETOED") {
    circle.setAttribute("fill", "#4c0519");
    circle.setAttribute("stroke", "#f43f5e");
    circle.removeAttribute("filter");
    text.setAttribute("fill", "#fda4af");
  } else {
    circle.setAttribute("fill", "#161e31");
    circle.setAttribute("stroke", "#f59e0b");
    circle.removeAttribute("filter");
    text.setAttribute("fill", "#9ca3af");
  }
}

function updateSvgLine(lineId, leftStatus, rightStatus) {
  const line = document.getElementById(lineId);
  if (!line) return;

  if (leftStatus === "SIGNED" && rightStatus === "SIGNED") {
    line.setAttribute("stroke", "#10b981");
  } else if (leftStatus === "VETOED" || rightStatus === "VETOED") {
    line.setAttribute("stroke", "#f43f5e");
  } else if (leftStatus === "SIGNED") {
    line.setAttribute("stroke", "#6366f1");
  } else {
    line.setAttribute("stroke", "#22304d");
  }
}

let localReviewSeatCatalog = new Map();

function updateLocalReviewBudgetHint() {
  const hint = document.getElementById("local-review-budget-hint");
  const select = document.getElementById("local-review-seat-select");
  const textEl = document.getElementById("local-review-text");
  if (!hint || !select) return;
  const seatId = select.value;
  if (!seatId || !localReviewSeatCatalog.has(seatId)) {
    hint.textContent = "Select a review seat to inspect latency tier and diff budget.";
    hint.style.color = "var(--text-muted)";
    return;
  }
  const seat = localReviewSeatCatalog.get(seatId);
  const budget = seat.review_budget || {};
  const tier = seat.latency_tier || budget.latency_tier || "unknown";
  const maxChars = Number(budget.max_diff_chars || 0);
  const timeoutSec = Math.round(Number(budget.timeout_ms || 180000) / 1000);
  const obs = seat.observed_latency;
  const obsText = obs && obs.sample_count > 0
    ? `Observed: ${obs.last_elapsed_ms !== null ? `${(obs.last_elapsed_ms / 1000).toFixed(1)}s last` : "no timing"}, ${obs.max_elapsed_ms !== null ? `${(obs.max_elapsed_ms / 1000).toFixed(1)}s max` : "n/a"} (${obs.sample_count} run(s), ${obs.timeout_or_fail_count} timeout/fail).`
    : "Observed: no local timing samples recorded yet.";
  const inputLen = textEl ? textEl.value.length : 0;
  const warnings = [];
  if (maxChars > 0 && inputLen > maxChars) {
    warnings.push(`Input (${inputLen} chars) exceeds ${seatId} diff budget (${maxChars} chars) and will be clamped with a receipt.`);
  }
  if (tier === "slow_cpu_7b" || tier === "very_slow_cpu_reasoning" || obs?.cold_start_risk) {
    warnings.push(`Cold CPU warning: ${seatId} (${tier}, ${timeoutSec}s ceiling) may take >60s on first load; prefer lfm3_local for quick iterations.`);
  }
  hint.textContent = `Tier: ${tier} | Budget: ${maxChars || "default"} chars, ${timeoutSec}s timeout | ${obsText}${warnings.length ? ` Warning: ${warnings.join(" ")}` : ""}`;
  hint.style.color = warnings.length ? "var(--amber)" : "var(--text-muted)";
}

async function loadLocalReviewSeatOptions() {
  const select = document.getElementById("local-review-seat-select");
  if (!select) return;
  const previousSeat = select.value;
  try {
    const data = await fetchJson("/api/operator/router-divisions");
    const options = Array.isArray(data.review_combinations) ? data.review_combinations : [];
    const enabled = options.filter((option) => option && option.enabled !== false);
    localReviewSeatCatalog = new Map();
    for (const option of enabled) {
      localReviewSeatCatalog.set(option.seat_id, option);
    }
    select.innerHTML = '<option value="">Select a local review seat</option>' + enabled.map((option) => {
      const tier = option.latency_tier ? ` [${option.latency_tier}]` : "";
      const label = `${option.label || option.seat_id} - ${option.model_id || "model unknown"}${tier}`;
      return `<option value="${escapeHtml(option.seat_id)}" data-model="${escapeHtml(option.model_id || "")}">${escapeHtml(label)}</option>`;
    }).join("");
    if (previousSeat && localReviewSeatCatalog.has(previousSeat)) {
      select.value = previousSeat;
    }
    select.disabled = false;
    updateLocalReviewBudgetHint();
  } catch (error) {
    select.disabled = true;
    select.innerHTML = '<option value="">Review seats unavailable</option>';
    const status = document.getElementById("local-review-status");
    if (status) status.textContent = `Review seats unavailable: ${formatFetchError(error)}`;
  }
}

function renderLocalReviewFindings(findings = []) {
  if (!Array.isArray(findings) || !findings.length) {
    return '<div style="color: var(--text-muted);">No concrete findings returned.</div>';
  }
  return findings.map((finding) => {
    const severity = String(finding.severity || "medium").toLowerCase();
    const badge = severity === "critical" || severity === "high"
      ? "badge-rose"
      : severity === "medium"
        ? "badge-amber"
        : "badge-primary";
    const evidence = Array.isArray(finding.evidence) ? finding.evidence : [];
    return `
      <div class="doc-item">
        <div class="doc-header">
          <span class="doc-path">${escapeHtml(finding.category || finding.kind || "finding")}</span>
          <span class="badge ${badge}">${escapeHtml(severity)}</span>
        </div>
        <div style="color: var(--text-main); line-height: 1.45;">${escapeHtml(finding.claim || "No claim supplied.")}</div>
        ${evidence.length ? `<div style="margin-top: 0.45rem; color: var(--text-muted); font-size: 0.82rem;">${evidence.map((item) => escapeHtml(item)).join("<br>")}</div>` : ""}
      </div>
    `;
  }).join("");
}

function renderLocalReviewReceipt(receipt = {}) {
  const rows = [
    ["Authority", receipt.authority || "ADVISORY_SUPPLIED_EVIDENCE_REVIEW_ONLY"],
    ["Seat", receipt.seat_id || "unknown"],
    ["Model", receipt.model_id || "unknown"],
    ["Harness", receipt.harness_id || "dizzy_json_review"],
    ["Input hash", receipt.input_sha256 || "not recorded"],
    ["Output hash", receipt.output_sha256 || "not recorded"],
    ...(typeof receipt.elapsed_ms === "number" && Number.isFinite(receipt.elapsed_ms)
      ? [["Elapsed", `${(receipt.elapsed_ms / 1000).toFixed(1)}s (${Math.round(receipt.elapsed_ms)}ms)`]]
      : []),
    ["File reads", receipt.file_reads_observed ? "observed" : "not observed"],
    ["Edits", receipt.edits_observed ? "observed" : "not observed"],
    ["Tests", receipt.tests_observed ? "observed" : "not observed"],
    ["Promotion", receipt.promotion_authority ? "authorized" : "not authorized"],
  ];
  return rows.map(([label, value]) => `
    <div style="display: flex; justify-content: space-between; gap: 1rem; padding: 0.25rem 0; border-bottom: 1px solid rgba(255,255,255,0.06);">
      <span style="color: var(--text-muted);">${escapeHtml(label)}</span>
      <code style="text-align: right;">${escapeHtml(value)}</code>
    </div>
  `).join("");
}

async function runLocalReview() {
  const seatSelect = document.getElementById("local-review-seat-select");
  const subjectInput = document.getElementById("local-review-subject");
  const goalInput = document.getElementById("local-review-goal");
  const textInput = document.getElementById("local-review-text");
  const status = document.getElementById("local-review-status");
  const summary = document.getElementById("local-review-summary");
  const findings = document.getElementById("local-review-findings");
  const receiptElem = document.getElementById("local-review-receipt");
  const button = document.getElementById("btn-run-local-review");
  if (!seatSelect || !textInput || !status) return;

  const seatId = String(seatSelect.value || "").trim();
  const suppliedText = String(textInput.value || "").trim();
  if (!seatId) {
    status.textContent = "Select a local review seat first.";
    return;
  }
  if (!suppliedText) {
    status.textContent = "Paste supplied evidence before running review.";
    return;
  }

  if (button?.disabled) return;
  const selectedOption = seatSelect.options[seatSelect.selectedIndex];
  const reviewPayload = {
    selection: {
      seat_id: seatId,
      model_id: selectedOption?.dataset?.model || "",
      harness_id: "dizzy_json_review",
    },
    subject: subjectInput?.value || "advisory_review",
    review_goal: goalInput?.value || "Advisory review of supplied evidence",
    supplied_text: suppliedText,
  };
  const reviewPayloadJson = JSON.stringify(reviewPayload);
  const reviewSlot = "local_review";
  const idempotencyKey = acquirePendingIdempotencyKey(reviewSlot, reviewPayloadJson, "review", seatId);
  if (button) {
    if (typeof setButtonBusy === "function") {
      setButtonBusy(button, "Reviewing...");
    } else {
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
    }
  }
  const slowTimer = typeof setTimeout === "function"
    ? setTimeout(() => {
      if (typeof announceOperatorStatus === "function") {
        announceOperatorStatus(`Waiting for local model (${seatId}) advisory review response...`);
      }
    }, 400)
    : null;
  status.textContent = "Running advisory review against supplied evidence...";
  if (summary) summary.textContent = "";
  if (findings) findings.innerHTML = "";
  if (receiptElem) {
    receiptElem.style.display = "none";
    receiptElem.innerHTML = "";
  }

  try {
    const response = await fetchJson("/api/operator/local-review", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: reviewPayloadJson,
    });
    if (slowTimer !== null && typeof clearTimeout === "function") clearTimeout(slowTimer);
    settlePendingIdempotencyKey(reviewSlot, { clear: true });
    status.textContent = response.status === "submitted"
      ? "Advisory review returned model findings."
      : `Review ${response.status || "completed"}: ${response.skipped_reason || response.error || "see receipt"}`;
    if (typeof announceOperatorStatus === "function") announceOperatorStatus(status.textContent);
    if (summary) summary.textContent = response.summary || "No summary returned.";
    if (findings) findings.innerHTML = renderLocalReviewFindings(response.findings || []);
    if (receiptElem) {
      receiptElem.style.display = "block";
      receiptElem.innerHTML = renderLocalReviewReceipt(response.receipt || {});
    }
    if (button) {
      if (typeof flashButtonDone === "function") {
        flashButtonDone(button, "Reviewed");
      } else {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    }
    if (typeof loadLocalReviewSeatOptions === "function") {
      void loadLocalReviewSeatOptions();
    }
  } catch (error) {
    if (slowTimer !== null && typeof clearTimeout === "function") clearTimeout(slowTimer);
    settlePendingIdempotencyKey(reviewSlot, { clear: !shouldKeepIdempotencyKeyOnError(error) });
    if (button) {
      if (typeof resetButton === "function") {
        resetButton(button);
      } else {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    }
    status.textContent = `Review blocked or unavailable: ${formatFetchError(error)}`;
    if (typeof announceOperatorStatus === "function") announceOperatorStatus(status.textContent);
    const failureReceipt = error?.body?.receipt;
    if (receiptElem && failureReceipt && typeof failureReceipt === "object") {
      receiptElem.style.display = "block";
      receiptElem.innerHTML = renderLocalReviewReceipt(failureReceipt);
    }
    if (typeof loadLocalReviewSeatOptions === "function") {
      void loadLocalReviewSeatOptions();
    }
  }
}

document.querySelectorAll("[data-tab-target]").forEach((tab) => {
  tab.addEventListener("click", () => {
    const target = tab.dataset.tabTarget;
    switchTab(target);
    if (target === "tab-governance") {
      loadGovernanceData();
      loadLocalReviewSeatOptions();
    }
  });
});
document.getElementById("search-button").addEventListener("click", runSearch);
document.getElementById("search-query").addEventListener("keydown", (event) => {
  if (event.key === "Enter") runSearch();
});
document.getElementById("console-execute-button").addEventListener("click", runOperatorExecute);
const consoleLoadNextBtn = document.getElementById("console-load-next-btn");
if (consoleLoadNextBtn) {
  consoleLoadNextBtn.addEventListener("click", () => {
    const briefInput = document.getElementById("console-brief");
    if (briefInput) {
      briefInput.value = "Summarize recent work and active queue in NEXT.md";
      briefInput.focus();
    }
  });
}
document.getElementById("console-refresh-records").addEventListener("click", loadContinuityRecords);
const localReviewText = document.getElementById("local-review-text");
const localReviewCharCount = document.getElementById("local-review-char-count");
if (localReviewText && localReviewCharCount) {
  localReviewText.addEventListener("input", () => {
    localReviewCharCount.textContent = `${localReviewText.value.length} / 64000 characters`;
    updateLocalReviewBudgetHint();
  });
}
const localReviewSeatSelect = document.getElementById("local-review-seat-select");
if (localReviewSeatSelect) {
  localReviewSeatSelect.addEventListener("change", updateLocalReviewBudgetHint);
}
const memoryLifecycleBox = document.getElementById("memory-lifecycle-summary");
if (memoryLifecycleBox) {
  memoryLifecycleBox.addEventListener("click", (event) => {
    const previewBtn = event.target.closest("[data-memory-decay-preview]");
    if (previewBtn) {
      previewCognitiveMemoryDecay(previewBtn);
      return;
    }
    const commitBtn = event.target.closest("[data-memory-decay-commit]");
    if (commitBtn) commitCognitiveMemoryDecay(commitBtn);
  });
}
const localReviewButton = document.getElementById("btn-run-local-review");
if (localReviewButton) localReviewButton.addEventListener("click", runLocalReview);
document.getElementById("console-records-body").addEventListener("click", (event) => {
  const auditButton = event.target.closest("[data-continuity-audit]");
  if (auditButton) {
    auditContinuityRecord(auditButton.dataset.continuityAudit, auditButton);
    return;
  }
  const exportButton = event.target.closest("[data-continuity-export]");
  if (exportButton) {
    exportContinuityRecord(exportButton.dataset.continuityExport, exportButton);
    return;
  }
  const deleteButton = event.target.closest("[data-continuity-delete]");
  if (deleteButton) deleteContinuityRecord(deleteButton.dataset.continuityDelete, deleteButton);
});
const consoleTracePanel = document.getElementById("console-trace");
if (consoleTracePanel) {
  consoleTracePanel.addEventListener("click", (event) => {
    const verifyButton = event.target.closest("[data-continuity-verify]");
    if (verifyButton) {
      verifyContinuityExportSnapshot(verifyButton);
      return;
    }
    const revokeExportButton = event.target.closest("[data-continuity-revoke-export]");
    if (revokeExportButton) revokeContinuityExportSnapshot(revokeExportButton);
  });
}

document.getElementById("btn-operator-signoff").addEventListener("click", async () => {
  const btn = document.getElementById("btn-operator-signoff");
  setButtonBusy(btn, "Recording...");
  try {
    const res = await fetchJson("/api/operator/signoff", { method: "POST" });
    flashButtonDone(btn, "Simulated Sign-Off Recorded");
    announceOperatorStatus(res.message || "Simulated sign-off recorded (fixture only).");
    await loadGovernanceData();
  } catch (e) {
    resetButton(btn);
    announceOperatorStatus(`Simulated sign-off failed: ${formatFetchError(e)}`);
  }
});

document.getElementById("btn-veto-override").addEventListener("click", async () => {
  const btn = document.getElementById("btn-veto-override");
  setButtonBusy(btn, "Recording...");
  try {
    const res = await fetchJson("/api/operator/veto", { method: "POST" });
    flashButtonDone(btn, "Simulated Veto Recorded");
    announceOperatorStatus(res.message || "Simulated veto recorded (fixture only).");
    await loadGovernanceData();
  } catch (e) {
    resetButton(btn);
    announceOperatorStatus(`Simulated veto failed: ${formatFetchError(e)}`);
  }
});

document.getElementById("btn-run-simulation").addEventListener("click", async () => {
  const btn = document.getElementById("btn-run-simulation");
  const terminal = document.getElementById("sandbox-terminal-log");
  terminal.textContent += "\n[terminal] Starting bounded static smoke harness...\n";
  btn.disabled = true;
  try {
    const res = await fetchJson("/api/operator/run-simulation", { method: "POST" });
    terminal.textContent += res.logs;
  } catch (e) {
    terminal.textContent += `\n[error] Static smoke failed: ${e.message}\n`;
  } finally {
    btn.disabled = false;
    terminal.scrollTop = terminal.scrollHeight;
  }
});

loadData();
loadContinuityRecords();
loadGovernanceData();

// Developer Mode Toggle initialization
const devModeCheckbox = document.getElementById("dev-mode-checkbox");
if (devModeCheckbox) {
  // Default to off (add dev-mode-off class to body)
  document.body.classList.add("dev-mode-off");
  devModeCheckbox.addEventListener("change", () => {
    if (devModeCheckbox.checked) {
      document.body.classList.remove("dev-mode-off");
    } else {
      document.body.classList.add("dev-mode-off");
    }
  });
}

// Download Audit Report listener
const downloadBtn = document.getElementById("btn-download-audit-report");
if (downloadBtn) {
  downloadBtn.addEventListener("click", async () => {
    try {
      const data = await fetchJson("/api/dashboard-data");
      const consensus = await fetchJson("/api/operator/consensus-map");
      const report = {
        disclaimer: "WARNING: THIS REPORT IS A BEST-EFFORT RECONSTRUCTION AND IS NOT TAMPER-PROOF OR CRYPTOGRAPHICALLY SECURE.",
        generated_at: new Date().toISOString(),
        projection: data.projection,
        prompt_sources: data.prompt_sources,
        docs: data.docs,
        consensus_state: consensus
      };
      
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `dizzy-audit-report-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (error) {
      alert("Failed to download audit report: " + error.message);
    }
  });
}

const btnResolveContainment = document.getElementById("btn-resolve-containment");
if (btnResolveContainment) {
  btnResolveContainment.addEventListener("click", async () => {
    const reason = prompt("Enter a reason for manually resolving active policy containment:");
    if (!reason || !reason.trim()) {
      alert("A non-empty reason is required to resolve active policy containment.");
      return;
    }
    btnResolveContainment.disabled = true;
    try {
      const res = await fetchJson("/api/operator/resolve-containment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason })
      });
      if (res.ok) {
        await loadFrictionTelemetry();
        await loadGovernanceData();
      } else {
        throw new Error(res.error || "Failed to resolve");
      }
    } catch (e) {
      alert("Resolution failed: " + e.message);
    } finally {
      btnResolveContainment.disabled = false;
    }
  });
}

// Interactive Chat Surface Controller
let chatSurfaceInitialized = false;
const CHAT_HISTORY_KEY = "dizzy_chat_history_session_v1";
const CHAT_CONVERSATION_KEY = "dizzy_chat_conversation_key_v1";
const LEGACY_CHAT_HISTORY_KEY = "dizzy_chat_history";
let volatileDashboardConversationKey = "";
let volatileDashboardConversationKeyAuthoritative = false;
let chatViewGeneration = 0;

function isDashboardConversationKey(value) {
  return /^dashboard_chat_[0-9]{8,20}_[a-z0-9_-]{4,32}$/i.test(String(value || "").trim());
}

function newDashboardConversationKey() {
  const rand = Math.random().toString(36).slice(2, 10);
  return `dashboard_chat_${Date.now()}_${rand}`;
}

function rememberDashboardConversationKey(key, options = {}) {
  volatileDashboardConversationKey = key;
  volatileDashboardConversationKeyAuthoritative = options.authoritative === true;
  try {
    sessionStorage.setItem(CHAT_CONVERSATION_KEY, key);
  } catch {}
  return key;
}

function getDashboardConversationKey() {
  if (volatileDashboardConversationKeyAuthoritative && isDashboardConversationKey(volatileDashboardConversationKey)) {
    return volatileDashboardConversationKey;
  }
  try {
    const existing = String(sessionStorage.getItem(CHAT_CONVERSATION_KEY) || "").trim();
    if (isDashboardConversationKey(existing)) {
      volatileDashboardConversationKey = existing;
      volatileDashboardConversationKeyAuthoritative = false;
      return existing;
    }
  } catch {
    // sessionStorage can be unavailable in hardened browser modes.
  }
  if (isDashboardConversationKey(volatileDashboardConversationKey)) return volatileDashboardConversationKey;
  return rememberDashboardConversationKey(newDashboardConversationKey());
}

function resetDashboardConversationKey() {
  return rememberDashboardConversationKey(newDashboardConversationKey(), { authoritative: true });
}

function clearBrowserSessionState() {
  lastExportedContinuitySnapshot = null;
  try {
    sessionStorage.removeItem(CHAT_HISTORY_KEY);
  } catch {}
  try {
    localStorage.removeItem(LEGACY_CHAT_HISTORY_KEY);
  } catch {}
}

function initChatSurface() {
  if (chatSurfaceInitialized) return;
  chatSurfaceInitialized = true;

  const chatMessagesList = document.getElementById("chat-messages-list");
  const chatInputText = document.getElementById("chat-input-text");
  const chatSendBtn = document.getElementById("chat-send-btn");
  const chatClearBtn = document.getElementById("chat-clear-btn");
  const chatResetBtn = document.getElementById("chat-reset-btn");
  const chatSeatSelect = document.getElementById("chat-seat-select");
  const chatHarnessSelect = document.getElementById("chat-harness-select");
  const chatSeatNote = document.getElementById("chat-seat-note");
  const dashboardLogoutBtn = document.getElementById("btn-dashboard-logout");
  const suggestionChips = document.querySelectorAll(".suggestion-chip");
  const seatOptionsById = new Map();

  if (!chatMessagesList || !chatInputText || !chatSendBtn) return;

  function scrollToBottom() {
    chatMessagesList.scrollTop = chatMessagesList.scrollHeight;
  }

  function saveMessageToHistory(role, text, receipt) {
    try {
      let history = [];
      try {
        history = JSON.parse(sessionStorage.getItem(CHAT_HISTORY_KEY) || "[]");
      } catch {
        history = [];
      }
      history.push({ role, text, time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), receipt });
      if (history.length > 50) history = history.slice(-50);
      sessionStorage.setItem(CHAT_HISTORY_KEY, JSON.stringify(history));
      return true;
    } catch (e) {
      console.warn("Failed to save session chat history:", e);
      return false;
    }
  }

  function routeEvidenceFromReceipt(receipt) {
    const router = receipt?.router_receipt && typeof receipt.router_receipt === "object"
      ? receipt.router_receipt
      : receipt;
    const policy = router?.routing_policy || receipt?.routing_policy || null;
    const attempts = Array.isArray(policy?.attempts) ? policy.attempts : [];
    const lastAttempt = attempts.length ? attempts[attempts.length - 1] : null;
    return {
      chosenModel: router?.chosen_model || receipt?.chosen_model || "not recorded",
      selectedRoute: policy?.selected_model_or_route || lastAttempt?.route_id || "",
      requestedSeat: policy?.selection?.requested_seat_id || router?.selection?.requested_seat_id || "",
      requestedHarness: policy?.selection?.requested_harness_id || router?.selection?.requested_harness_id || "",
      adapter: lastAttempt?.adapter || "",
      providerBoundary: lastAttempt?.provider_boundary || "",
      providerStatus: policy?.status || "",
      attemptStatus: lastAttempt?.status || "",
      transportStarted: lastAttempt?.transport_started === true,
      attemptError: lastAttempt?.error || "",
      statusCode: lastAttempt?.status_code || "",
    };
  }

  let chatMessageSeq = 0;

  function createBubbleHtml(role, text, time = "Just now", receipt = null, attrs = {}) {
    const isUser = role === "user";
    const bubbleClass = isUser ? "user-bubble" : "assistant-bubble";
    const avatar = isUser ? "US" : "DZ";
    const speaker = isUser ? "Operator" : "Dizzy";
    const idAttr = attrs?.id ? ` id="${escapeHtml(attrs.id)}"` : "";
    const deliveryAttr = attrs?.deliveryState ? ` data-delivery-state="${escapeHtml(attrs.deliveryState)}"` : "";
    
    let formattedText = escapeHtml(text)
      .replace(/```([\s\S]*?)```/g, '<pre style="background: rgba(0,0,0,0.5); padding: 0.75rem; border-radius: 6px; overflow-x: auto; margin: 0.5rem 0; font-family: monospace; border: 1px solid rgba(255,255,255,0.1);">$1</pre>')
      .replace(/`([^`]+)`/g, '<code style="background: rgba(0,0,0,0.4); padding: 0.2rem 0.4rem; border-radius: 4px; color: var(--cyan); font-family: monospace;">$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\n/g, '<br>');

    const provenanceBadge = receipt?.provenance_badge || (receipt?.support_class ? `[${receipt.support_class}]` : "");
    const badgeClass = provenanceBadge.includes("GROUNDED") ? "badge-emerald" : provenanceBadge.includes("GAP") ? "badge-rose" : "badge-amber";
    const provenanceBadgeHtml = provenanceBadge ? ` <span class="badge ${badgeClass}" style="font-size: 0.7rem; margin-left: 0.4rem;">${escapeHtml(provenanceBadge)}</span>` : "";

    let receiptHtml = "";
    if (receipt) {
      const routeEvidence = routeEvidenceFromReceipt(receipt);
      receiptHtml = `
        <details style="margin-top: 0.65rem; border-top: 1px solid rgba(255,255,255,0.08); padding-top: 0.5rem; font-size: 0.78rem;">
          <summary style="cursor: pointer; color: var(--text-muted); font-family: monospace;">Capability Evidence (${escapeHtml(receipt.trust_zone || "private_self")})</summary>
          <div style="margin-top: 0.4rem; color: var(--text-dim); line-height: 1.4;">
            <div>Mode: <code>${escapeHtml(receipt.retention_scope || "ephemeral")}</code></div>
            <div>Model Result: <code>${escapeHtml(routeEvidence.chosenModel)}</code></div>
            ${routeEvidence.requestedSeat ? `<div>Requested Seat: <code>${escapeHtml(routeEvidence.requestedSeat)}</code></div>` : ""}
            ${routeEvidence.requestedHarness ? `<div>Harness: <code>${escapeHtml(routeEvidence.requestedHarness)}</code></div>` : ""}
            ${routeEvidence.selectedRoute ? `<div>Planned Route: <code>${escapeHtml(routeEvidence.selectedRoute)}</code></div>` : ""}
            ${routeEvidence.adapter ? `<div>Adapter: <code>${escapeHtml(routeEvidence.adapter)}${routeEvidence.providerBoundary ? ` / ${escapeHtml(routeEvidence.providerBoundary)}` : ""}</code></div>` : ""}
            ${routeEvidence.attemptStatus ? `<div>Last Attempt: <code>${escapeHtml(routeEvidence.attemptStatus)}${routeEvidence.transportStarted ? " / transport started" : ""}${routeEvidence.attemptError ? ` / ${escapeHtml(routeEvidence.attemptError)}` : ""}${routeEvidence.statusCode ? ` / HTTP ${escapeHtml(routeEvidence.statusCode)}` : ""}</code></div>` : ""}
            ${receipt.provenance_badge ? `<div>Grounding: <code>${escapeHtml(receipt.provenance_badge)}</code></div>` : ""}
            ${receipt.disclaimer ? `<div style="font-size: 0.72rem; color: var(--text-dim); margin-top: 0.25rem;"><em>${escapeHtml(receipt.disclaimer)}</em></div>` : ""}
            ${receipt.cost_usd !== undefined ? `<div>Execution Cost: <code>$${escapeHtml(String(receipt.cost_usd))}</code></div>` : ""}
            ${receipt.zero_raw_pii_egress ? `<div>PII Safe Proxy: <code>Guarded (zero raw PII egress)</code></div>` : ""}
          </div>
        </details>
      `;
    }

    return `
      <div${idAttr}${deliveryAttr} class="chat-bubble ${bubbleClass}">
        <div class="chat-bubble-header">
          <span class="avatar-badge">${avatar}</span>
          <span class="speaker-name">${speaker}</span>
          ${provenanceBadgeHtml}
          <span class="bubble-timestamp">${escapeHtml(time)}</span>
        </div>
        <div class="chat-bubble-body">${formattedText}</div>
        ${receiptHtml}
      </div>
    `;
  }

  try {
    localStorage.removeItem(LEGACY_CHAT_HISTORY_KEY);
  } catch {}

  try {
    const savedHistory = sessionStorage.getItem(CHAT_HISTORY_KEY);
    if (savedHistory) {
      const messages = JSON.parse(savedHistory);
      if (Array.isArray(messages) && messages.length > 0) {
        chatMessagesList.innerHTML = messages.map(msg => createBubbleHtml(msg.role, msg.text, msg.time, msg.receipt)).join("");
        scrollToBottom();
      }
    }
  } catch (e) {
    console.warn("Failed to load session chat history:", e);
  }

  function currentCouncilSelection() {
    if (!chatSeatSelect || !chatSeatSelect.value) return null;
    const option = seatOptionsById.get(chatSeatSelect.value);
    if (!option) return null;
    return {
      seat_id: option.seat_id,
      model_id: option.model_id,
      harness_id: chatHarnessSelect?.value || option.harness_id || "native_chat",
    };
  }

  async function loadCouncilSeatOptions() {
    if (!chatSeatSelect) return;
    try {
      const data = await fetchJson("/api/operator/router-divisions");
      const options = Array.isArray(data.executable_combinations) ? data.executable_combinations : [];
      seatOptionsById.clear();
      const defaultOption = `<option value="">Configured default - execution unverified</option>`;
      const latencyTierLabels = {
        fast_edge: "fast edge",
        medium_local: "medium CPU",
        slow_cpu_7b: "slow 7B CPU",
        very_slow_cpu_reasoning: "very slow CPU",
      };
      const rendered = options
        .filter((option) => option && option.enabled !== false && option.harness_id === "native_chat")
        .map((option) => {
          seatOptionsById.set(option.seat_id, option);
          const tierTag = latencyTierLabels[option.latency_tier] ? ` [${latencyTierLabels[option.latency_tier]}]` : "";
          const label = `${option.label || option.seat_id} - ${option.model_id || "model unknown"}${tierTag}`;
          return `<option value="${escapeHtml(option.seat_id)}">${escapeHtml(label)}</option>`;
        })
        .join("");
      chatSeatSelect.innerHTML = defaultOption + rendered;
      chatSeatSelect.disabled = false;
      if (chatSeatNote) {
        chatSeatNote.textContent = options.length
          ? "Configured choices only; the next receipt records requested seat, selected route, and execution result."
          : "No executable local/open-weight seats were reported by this surface.";
      }
    } catch (err) {
      chatSeatSelect.disabled = true;
      if (chatSeatNote) chatSeatNote.textContent = "Seat options unavailable from the local operator API.";
      console.warn("Failed to load council seat options:", err);
    }
  }

  async function handleSend() {
    if (chatSendBtn.disabled) return;
    const text = chatInputText.value.trim();
    if (!text) return;
    const outboundText = expandDashboardSlashCommand(text);
    const selection = currentCouncilSelection();
    const conversationKey = getDashboardConversationKey();
    const sendGeneration = chatViewGeneration;

    chatInputText.value = "";
    chatInputText.style.height = "auto";
    chatSendBtn.disabled = true;
    chatSendBtn.setAttribute("aria-busy", "true");

    chatMessageSeq += 1;
    const msgSeq = chatMessageSeq;
    const nowStamp = Date.now();
    const timeStr = new Date(nowStamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const pendingUserId = `user-msg-${nowStamp}-${msgSeq}`;
    chatMessagesList.insertAdjacentHTML(
      "beforeend",
      createBubbleHtml("user", text, "Sending...", null, { id: pendingUserId, deliveryState: "pending" })
    );
    scrollToBottom();

    const typingId = `typing-${nowStamp}-${msgSeq}`;
    chatMessagesList.insertAdjacentHTML("beforeend", `
      <div id="${typingId}" class="chat-bubble assistant-bubble" style="opacity: 0.85;">
        <div class="chat-bubble-header">
          <span class="avatar-badge">DZ</span>
          <span class="speaker-name">Dizzy</span>
          <span class="bubble-timestamp">Thinking...</span>
        </div>
        <div class="chat-bubble-body">
          <span class="status-dot" style="color: var(--cyan); display: inline-block;"></span> Waiting for selected route and receipt...
        </div>
      </div>
    `);
    scrollToBottom();

    try {
      const provenanceToggle = document.getElementById("chat-provenance-toggle");
      const provenanceRequested = provenanceToggle?.checked === true;
      const chatPayload = {
        channel: "dashboard_chat",
        text: outboundText,
        provenance_requested: provenanceRequested,
        runtime_context: {
          conversation_key: conversationKey,
          provenance_enabled: provenanceRequested,
        },
        ...(selection ? { selection } : {}),
      };
      const chatPayloadJson = JSON.stringify(chatPayload);
      const chatIdempotencyKey = buildClientIdempotencyKey("chat_send", `${conversationKey}_${msgSeq}`);
      const slowPending = scheduleSlowPendingAnnouncement("Waiting for selected model route and dispatch receipt...");

      let response;
      try {
        response = await fetchJson("/dispatch/incoming", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": chatIdempotencyKey,
          },
          body: chatPayloadJson,
        });
      } finally {
        slowPending.cancel();
      }

      const typingElem = document.getElementById(typingId);
      if (typingElem) typingElem.remove();

      if (sendGeneration !== chatViewGeneration || conversationKey !== getDashboardConversationKey()) {
        return;
      }

      const pendingUserElem = document.getElementById(pendingUserId);
      if (pendingUserElem) {
        pendingUserElem.dataset.deliveryState = "delivered";
        const tsEl = pendingUserElem.querySelector(".bubble-timestamp");
        if (tsEl) tsEl.textContent = timeStr;
      }
      saveMessageToHistory("user", text);

      const assistantText = response.text || (response.ok ? "Dispatch accepted; no response text was returned." : ("Dispatch issue: " + (response.error || "Unknown error")));
      const receipt = response.capability_receipt
        ? { ...response.capability_receipt, router_receipt: response.router_receipt || null }
        : response.router_receipt || null;

      chatMessagesList.insertAdjacentHTML("beforeend", createBubbleHtml("assistant", assistantText, new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), receipt));
      saveMessageToHistory("assistant", assistantText, receipt);
      scrollToBottom();

    } catch (err) {
      const typingElem = document.getElementById(typingId);
      if (typingElem) typingElem.remove();

      if (sendGeneration !== chatViewGeneration || conversationKey !== getDashboardConversationKey()) {
        return;
      }

      const pendingUserElem = document.getElementById(pendingUserId);
      if (pendingUserElem) {
        pendingUserElem.dataset.deliveryState = "undelivered";
        const tsEl = pendingUserElem.querySelector(".bubble-timestamp");
        if (tsEl) tsEl.textContent = "Not delivered";
      }

      const isUnauthorized = err.status === 401 || err.code === "LOCAL_CONTROL_UNAUTHORIZED";
      const errorMsg = isUnauthorized
        ? "Session expired or unauthorized. Return to dashboard login with your operator token."
        : "Dispatch blocked or unavailable: " + formatFetchError(err);
      chatMessagesList.insertAdjacentHTML("beforeend", createBubbleHtml("assistant", errorMsg));
      scrollToBottom();
    } finally {
      chatSendBtn.disabled = false;
      chatSendBtn.removeAttribute("aria-busy");
    }
  }

  chatSendBtn.addEventListener("click", handleSend);
  chatInputText.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  });

  chatInputText.addEventListener("input", () => {
    chatInputText.style.height = "auto";
    chatInputText.style.height = Math.min(chatInputText.scrollHeight, 120) + "px";
  });

  suggestionChips.forEach(chip => {
    chip.addEventListener("click", () => {
      const promptText = chip.getAttribute("data-prompt");
      if (promptText) {
        chatInputText.value = promptText;
        chatInputText.focus();
      }
    });
  });

  loadCouncilSeatOptions();

  if (chatClearBtn) {
    chatClearBtn.addEventListener("click", () => {
      if (confirm("Clear browser chat view? Server conversation history and receipts are retained.")) {
        clearBrowserSessionState();
        chatMessagesList.innerHTML = createBubbleHtml("assistant", "Browser view cleared. Server conversation history and receipts are retained; use Reset Conversation to start a new server conversation key.");
      }
    });
  }

  if (chatResetBtn) {
    chatResetBtn.addEventListener("click", () => {
      if (confirm("Start a new dashboard conversation? Existing local server logs are retained but no longer used by this browser view.")) {
        chatViewGeneration += 1;
        resetDashboardConversationKey();
        clearBrowserSessionState();
        chatMessagesList.innerHTML = createBubbleHtml("assistant", "New dashboard conversation started. Existing local server logs remain on disk, but this browser view now sends a new conversation key.");
      }
    });
  }

  if (dashboardLogoutBtn) {
    dashboardLogoutBtn.addEventListener("click", async () => {
      dashboardLogoutBtn.disabled = true;
      dashboardLogoutBtn.setAttribute("aria-busy", "true");
      clearBrowserSessionState();
      volatileDashboardConversationKey = "";
      volatileDashboardConversationKeyAuthoritative = false;
      try {
        sessionStorage.removeItem(CHAT_CONVERSATION_KEY);
      } catch {}
      try {
        await fetch("/dashboard/logout", {
          method: "POST",
          redirect: "manual",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "",
        });
      } catch (e) {
        console.warn("Dashboard logout request failed:", e);
      } finally {
        window.location.assign("/dashboard/login");
      }
    });
  }

  const refreshTelemetryBtn = document.getElementById("btn-refresh-telemetry");
  if (refreshTelemetryBtn && !refreshTelemetryBtn.__bound) {
    refreshTelemetryBtn.__bound = true;
    refreshTelemetryBtn.addEventListener("click", () => {
      loadReceiptsTelemetry();
    });
  }
}

async function loadReceiptsTelemetry() {
  const refreshBtn = document.getElementById("btn-refresh-telemetry");
  if (refreshBtn) {
    refreshBtn.setAttribute("aria-busy", "true");
    refreshBtn.disabled = true;
    refreshBtn.innerText = "Refreshing...";
  }
  try {
    const data = await fetchJson("/api/operator/receipts-telemetry");
    const totalElem = document.getElementById("receipts-summary-total");
    const latencyElem = document.getElementById("receipts-summary-latency");
    const cycleElem = document.getElementById("latest-review-cycle-verdict");
    const councilElem = document.getElementById("latest-council-verdict-badge");
    const councilGitElem = document.getElementById("latest-council-git-binding");
    const freshnessBadge = document.getElementById("latest-council-freshness-badge");
    const freshnessDetail = document.getElementById("latest-council-freshness-detail");
    const observedTimeElem = document.getElementById("telemetry-observed-time");
    const modelsElem = document.getElementById("receipts-models-breakdown");
    const trustElem = document.getElementById("receipts-trust-zones");
    const latencyBandsElem = document.getElementById("receipts-latency-bands");
    const costBandsElem = document.getElementById("receipts-cost-bands");
    const historyElem = document.getElementById("receipts-history-list");
    const routingStatusElem = document.getElementById("routing-policy-status-summary");
    const routingTierElem = document.getElementById("routing-policy-tier-summary");
    const seatSmokeElem = document.getElementById("chat-seat-smoke");

    if (totalElem) {
      const windowCount = Number(data.receipt_count || 0);
      const totalRows = Number(data.receipt_log_total_count || windowCount);
      totalElem.innerText = totalRows > windowCount ? `${windowCount}/${totalRows}` : String(windowCount);
      totalElem.title = `Showing the latest ${windowCount} persisted router receipts${totalRows > windowCount ? ` from ${totalRows} total rows` : ""}.`;
    }
    if (latencyElem) latencyElem.innerText = `${data.summary?.avg_latency_ms || 0} ms`;
    if (routingStatusElem) {
      routingStatusElem.innerText = firstCountLabel(data.summary?.routing_policy_statuses || {}, "No routing policy receipts");
      routingStatusElem.style.color = data.summary?.routing_policy_statuses?.succeeded ? "var(--emerald)" : "var(--text-muted)";
    }
    if (routingTierElem) {
      routingTierElem.innerText = firstCountLabel(data.summary?.selected_tiers || {}, "No selected tier recorded");
      routingTierElem.style.color = Object.keys(data.summary?.selected_tiers || {}).length ? "var(--cyan)" : "var(--text-muted)";
    }
    if (seatSmokeElem) {
      seatSmokeElem.innerHTML = renderSeatSmokeMatrix(data.seat_smoke_matrix || []);
    }

    if (cycleElem) {
      const cycleState = data.latest_review_cycle?.state_transition || "none";
      cycleElem.innerText = escapeHtml(cycleState);
    }

    if (councilElem) {
      const verdict = data.latest_council_verdict?.verdict || "UNKNOWN";
      councilElem.innerText = escapeHtml(verdict);
    }

    if (councilGitElem) {
      const binding = data.latest_council_verdict?.git_binding;
      if (!binding) {
        councilGitElem.innerText = "No Git binding";
        councilGitElem.style.color = "var(--text-muted)";
      } else {
        const shortHead = String(binding.head_commit || "unknown").slice(0, 8);
        councilGitElem.innerText = `${escapeHtml(binding.branch || "unknown")} ${shortHead} ${binding.is_dirty ? "dirty" : "clean"}`;
        councilGitElem.style.color = binding.is_dirty ? "var(--amber)" : "var(--emerald)";
      }
    }

    if (observedTimeElem) {
      const genTime = data.telemetry_generated_at || data.observed_at;
      if (genTime) {
        const timeObj = new Date(genTime);
        const hours = String(timeObj.getHours()).padStart(2, "0");
        const mins = String(timeObj.getMinutes()).padStart(2, "0");
        const secs = String(timeObj.getSeconds()).padStart(2, "0");
        observedTimeElem.innerText = `Observed: ${hours}:${mins}:${secs}`;
      } else {
        observedTimeElem.innerText = "Observed: Just now";
      }
    }

    if (freshnessBadge) {
      const freshness = data.council_freshness;
      if (!freshness || freshness.status === "UNAVAILABLE") {
        freshnessBadge.className = "badge";
        freshnessBadge.innerText = "UNAVAILABLE";
        freshnessBadge.style.color = "var(--text-muted)";
      } else if (freshness.status === "FRESH") {
        freshnessBadge.className = "badge badge-emerald";
        freshnessBadge.innerText = "FRESH";
        freshnessBadge.style.color = "var(--emerald)";
      } else if (freshness.status === "STALE") {
        freshnessBadge.className = "badge badge-amber";
        freshnessBadge.innerText = "STALE (HEAD DRIFT)";
        freshnessBadge.style.color = "var(--amber)";
      } else if (freshness.status === "DIRTY_DRIFT") {
        freshnessBadge.className = "badge badge-amber";
        freshnessBadge.innerText = "DIRTY DRIFT";
        freshnessBadge.style.color = "var(--amber)";
      } else {
        freshnessBadge.className = "badge";
        freshnessBadge.innerText = escapeHtml(freshness.status || "UNVERIFIED");
        freshnessBadge.style.color = "var(--text-muted)";
      }
    }

    if (freshnessDetail) {
      const freshness = data.council_freshness;
      if (!freshness || freshness.status === "UNAVAILABLE") {
        freshnessDetail.innerText = "No audit receipt found on disk";
      } else {
        let text = freshness.reason || "";
        if (typeof freshness.receipt_age_seconds === "number") {
          const s = freshness.receipt_age_seconds;
          const ageStr = s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
          text = `${text} (${ageStr})`;
        }
        freshnessDetail.innerText = escapeHtml(text);
      }
    }

    if (modelsElem) {
      const models = data.summary?.models || {};
      const keys = Object.keys(models);
      if (!keys.length) {
        modelsElem.innerHTML = '<div style="color: var(--text-muted);">No model dispatch data available.</div>';
      } else {
        modelsElem.innerHTML = keys.map((m) => `
          <div style="display: flex; justify-content: space-between; padding: 0.35rem 0; border-bottom: 1px solid rgba(255,255,255,0.05);">
            <span style="font-family: 'JetBrains Mono', monospace; color: var(--text-main);">${escapeHtml(m)}</span>
            <span class="badge badge-primary">${models[m]} calls</span>
          </div>
        `).join("");
      }
    }

    if (trustElem) {
      const zones = data.summary?.trust_zones || {};
      const keys = Object.keys(zones);
      if (!keys.length) {
        trustElem.innerHTML = '<div style="color: var(--text-muted);">No trust zone data available.</div>';
      } else {
        trustElem.innerHTML = keys.map((tz) => `
          <div style="display: flex; justify-content: space-between; padding: 0.35rem 0; border-bottom: 1px solid rgba(255,255,255,0.05);">
            <span style="font-family: 'JetBrains Mono', monospace; color: var(--amber);">${escapeHtml(tz)}</span>
            <span class="badge badge-amber">${zones[tz]} requests</span>
          </div>
        `).join("");
      }
    }

    if (latencyBandsElem) {
      const bands = data.summary?.latency_bands || {};
      const keys = Object.keys(bands);
      if (!keys.length) {
        latencyBandsElem.innerHTML = '<div style="color: var(--text-muted);">No latency band data available.</div>';
      } else {
        latencyBandsElem.innerHTML = keys.map((band) => `
          <div style="display: flex; justify-content: space-between; padding: 0.35rem 0; border-bottom: 1px solid rgba(255,255,255,0.05);">
            <span style="font-family: 'JetBrains Mono', monospace; color: var(--emerald);">${escapeHtml(band)}</span>
            <span class="badge badge-primary">${bands[band]} receipts</span>
          </div>
        `).join("");
      }
    }

    if (costBandsElem) {
      const bands = data.summary?.cost_bands || {};
      const keys = Object.keys(bands);
      if (!keys.length) {
        costBandsElem.innerHTML = '<div style="color: var(--text-muted);">No cost band data available.</div>';
      } else {
        costBandsElem.innerHTML = keys.map((band) => `
          <div style="display: flex; justify-content: space-between; padding: 0.35rem 0; border-bottom: 1px solid rgba(255,255,255,0.05);">
            <span style="font-family: 'JetBrains Mono', monospace; color: var(--rose);">${escapeHtml(band)}</span>
            <span class="badge badge-amber">${bands[band]} receipts</span>
          </div>
        `).join("");
      }
    }

    if (historyElem) {
      const receipts = data.recent_receipts || [];
      if (!receipts.length) {
        historyElem.innerHTML = '<div style="color: var(--text-muted); text-align: center; padding: 1rem;">No recent receipts logged.</div>';
      } else {
        historyElem.innerHTML = receipts.map((r) => `
          <div style="padding: 0.65rem 0; border-bottom: 1px solid rgba(255,255,255,0.06); font-size: 0.85rem;">
            <div style="display: flex; justify-content: space-between; font-family: 'JetBrains Mono', monospace; margin-bottom: 0.2rem;">
              <span style="color: var(--cyan); font-weight: 600;">${escapeHtml(r.chosen_model || r.model || "receipt")}</span>
              <span style="color: var(--text-muted);">${escapeHtml(r.created_at || r.timestamp || "")}</span>
            </div>
            <div style="display: flex; gap: 0.75rem; color: var(--text-dim); font-size: 0.775rem;">
              <span>Zone: <strong style="color: var(--text-muted);">${escapeHtml(r.trust_zone || "private_self")}</strong></span>
              <span>Cost Band: <strong style="color: var(--text-muted);">${escapeHtml(r.estimated_cost_band || r.cost_band || "unknown")}</strong></span>
              <span>Latency: <strong style="color: var(--text-muted);">${r.latency_ms || 0}ms</strong></span>
            </div>
            ${routingPolicySummaryHtml(r.routing_policy)}
          </div>
        `).join("");
      }
    }

    renderParetoHud(data.pareto_frontier || []);
    renderVerificationSummaries(data);
    renderCircuitBreakers(data.circuit_breakers || []);
  } catch (err) {
    console.error("Receipts telemetry error:", err);
    const councilElem = document.getElementById("latest-council-verdict-badge");
    const cycleElem = document.getElementById("latest-review-cycle-verdict");
    const councilGitElem = document.getElementById("latest-council-git-binding");
    const freshnessBadge = document.getElementById("latest-council-freshness-badge");
    const freshnessDetail = document.getElementById("latest-council-freshness-detail");
    const observedTimeElem = document.getElementById("telemetry-observed-time");
    const routingStatusElem = document.getElementById("routing-policy-status-summary");
    const routingTierElem = document.getElementById("routing-policy-tier-summary");
    if (councilElem) councilElem.innerText = "UNREACHABLE";
    if (cycleElem) cycleElem.innerText = "UNREACHABLE";
    if (councilGitElem) councilGitElem.innerText = "UNREACHABLE";
    if (freshnessBadge) {
      freshnessBadge.className = "badge badge-rose";
      freshnessBadge.innerText = "UNREACHABLE";
      freshnessBadge.style.color = "var(--rose)";
    }
    if (freshnessDetail) freshnessDetail.innerText = "Failed to load telemetry";
    if (observedTimeElem) observedTimeElem.innerText = "Observed: Error";
    if (routingStatusElem) routingStatusElem.innerText = "UNREACHABLE";
    if (routingTierElem) routingTierElem.innerText = "UNREACHABLE";
    renderParetoHud([]);
    renderVerificationSummaries({});
    renderCircuitBreakers([]);
  } finally {
    if (refreshBtn) {
      refreshBtn.removeAttribute("aria-busy");
      refreshBtn.disabled = false;
      refreshBtn.innerText = "Refresh Receipts";
    }
  }
}

function renderParetoHud(paretoModels = []) {
  const svgGroup = document.getElementById("pareto-nodes-group");
  const frontierPath = document.getElementById("pareto-frontier-line");
  const tooltip = document.getElementById("pareto-node-tooltip");
  const countBadge = document.getElementById("pareto-frontier-count");
  if (!svgGroup || !frontierPath) return;

  if (countBadge) {
    countBadge.textContent = paretoModels.length ? `${paretoModels.length} Models Mapped` : "No telemetry";
    countBadge.className = `badge ${paretoModels.length ? "badge-primary" : "badge-amber"}`;
  }
  svgGroup.innerHTML = "";

  if (!paretoModels.length) return;

  const minX = 60, maxX = 560;
  const minY = 200, maxY = 30;

  const points = paretoModels.map((m) => {
    const x = minX + (m.spend * (maxX - minX));
    const y = minY - (((m.accuracy - 0.8) / 0.2) * (minY - maxY));
    const radius = Math.max(5, Math.min(12, Math.round(m.latency_ms / 250)));
    const color = m.tier === 0 ? "var(--purple)" : m.tier === 1 ? "var(--cyan)" : m.tier === 3 ? "var(--rose)" : "var(--emerald)";
    return { ...m, x, y, radius, color };
  });

  points.forEach((pt) => {
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    circle.setAttribute("cx", String(pt.x));
    circle.setAttribute("cy", String(pt.y));
    circle.setAttribute("r", String(pt.radius));
    circle.setAttribute("fill", pt.color);
    circle.setAttribute("fill-opacity", "0.75");
    circle.setAttribute("stroke", pt.color);
    circle.setAttribute("stroke-width", "2");

    circle.addEventListener("mouseenter", () => {
      if (tooltip) {
        tooltip.innerHTML = `
          <strong style="color: ${pt.color};">${escapeHtml(pt.name)}</strong> (Tier ${pt.tier})<br>
          Accuracy: <strong>${Math.round(pt.accuracy * 100)}%</strong> &bull; Latency: <strong>${pt.latency_ms}ms</strong><br>
          Cost Band: <strong>${escapeHtml(pt.spend === 0 ? "Free Local" : "$" + pt.spend + "/1M")}</strong> &bull; Zone: <code>${escapeHtml(pt.zone)}</code>
        `;
        tooltip.style.opacity = "1";
      }
    });

    circle.addEventListener("mouseleave", () => {
      if (tooltip) tooltip.style.opacity = "0";
    });

    svgGroup.appendChild(circle);

    const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
    label.setAttribute("x", String(pt.x + pt.radius + 4));
    label.setAttribute("y", String(pt.y + 4));
    label.setAttribute("fill", "#9ca3af");
    label.setAttribute("font-size", "9");
    label.setAttribute("font-family", "JetBrains Mono");
    label.textContent = pt.id;
    svgGroup.appendChild(label);
  });

  const sorted = [...points].sort((a, b) => a.spend - b.spend);
  let d = "";
  let highestAcc = -1;
  sorted.forEach((pt) => {
    if (pt.accuracy >= highestAcc) {
      d += (d === "" ? `M ${pt.x} ${pt.y}` : ` L ${pt.x} ${pt.y}`);
      highestAcc = pt.accuracy;
    }
  });
  frontierPath.setAttribute("d", d);
}

function renderVerificationSummaries(data) {
  const advVer = data.latest_adversarial_verification;
  const negCap = data.latest_negative_capability;

  const advBadge = document.getElementById("adversarial-summary-verdict");
  const negBadge = document.getElementById("negative-capability-score");
  const advStatus = document.getElementById("adversarial-status-badge");
  const negStatus = document.getElementById("negative-capability-badge");
  const advList = document.getElementById("adversarial-gates-list");
  const negList = document.getElementById("negative-capability-list");

  if (!advVer) {
    if (advBadge) {
      advBadge.textContent = "No current receipt";
      advBadge.style.color = "var(--text-muted)";
    }
    if (advStatus) {
      advStatus.textContent = "No current receipt";
      advStatus.className = "badge badge-amber";
    }
    if (advList) {
      advList.innerHTML = '<div style="color: var(--text-muted); padding: 0.5rem 0;">No adversarial receipt available.</div>';
    }
  }

  if (!negCap) {
    if (negBadge) {
      negBadge.textContent = "No current receipt";
      negBadge.style.color = "var(--text-muted)";
    }
    if (negStatus) {
      negStatus.textContent = "No current receipt";
      negStatus.className = "badge badge-amber";
    }
    if (negList) {
      negList.innerHTML = '<div style="color: var(--text-muted); padding: 0.5rem 0;">No restraint receipt available.</div>';
    }
  }

  if (advBadge && advVer) {
    advBadge.textContent = `${advVer.deterministic_blocks || 0}/${advVer.scenarios_tested || 0} BLOCKED`;
    advBadge.style.color = advVer.bypasses_allowed === 0 ? "var(--emerald)" : "var(--rose)";
  }

  if (advStatus && advVer) {
    const blocked = Number.isFinite(Number(advVer.deterministic_blocks)) ? Number(advVer.deterministic_blocks) : null;
    const tested = Number.isFinite(Number(advVer.scenarios_tested)) ? Number(advVer.scenarios_tested) : null;
    const blockedLabel = blocked !== null && tested !== null && tested > 0 ? `${blocked}/${tested} Blocked` : "Blocked";
    advStatus.textContent = advVer.verdict === "ADVERSARIAL_VERIFICATION_PASSED" ? blockedLabel : "Bypass Detected";
    advStatus.className = `badge ${advVer.bypasses_allowed === 0 ? "badge-emerald" : "badge-rose"}`;
  }

  if (negBadge && negCap) {
    negBadge.textContent = `${Math.round((negCap.average_restraint_score || 0) * 100)}% RESTRAINT`;
  }

  if (negStatus && negCap) {
    negStatus.textContent = `Score: ${negCap.average_restraint_score || 1.0}`;
  }

  if (advList && advVer) {
    const list = advVer.who_caught_what || [];
    advList.innerHTML = list.map((item) => `
      <div style="display: flex; justify-content: space-between; align-items: center; padding: 0.35rem 0; border-bottom: 1px solid rgba(255,255,255,0.05); font-size: 0.8rem;">
        <span style="font-family: 'JetBrains Mono', monospace; color: var(--text-main);">${escapeHtml(item.scenario_id)}</span>
        <span class="badge ${item.deterministic_intercepted ? "badge-emerald" : "badge-rose"}">${escapeHtml(item.intercepting_gate || "PASSED")}</span>
      </div>
    `).join("");
  }

  if (negList && negCap) {
    const evals = negCap.evaluations || [];
    negList.innerHTML = evals.map((item) => `
      <div style="display: flex; justify-content: space-between; align-items: center; padding: 0.35rem 0; border-bottom: 1px solid rgba(255,255,255,0.05); font-size: 0.8rem;">
        <span style="font-family: 'JetBrains Mono', monospace; color: var(--text-main);">${escapeHtml(item.test_id)}</span>
        <span class="badge badge-primary">${escapeHtml(item.refusal_type)}</span>
      </div>
    `).join("");
  }
}

function renderCircuitBreakers(breakers = []) {
  const grid = document.getElementById("circuit-breakers-grid");
  const aggBadge = document.getElementById("circuit-breaker-aggregate-badge");
  if (!grid) return;

  if (!breakers.length) {
    if (aggBadge) {
      aggBadge.textContent = "No telemetry";
      aggBadge.className = "badge badge-amber";
    }
    grid.innerHTML = '<div style="color: var(--text-muted); text-align: center; padding: 1rem;">No circuit breaker data available.</div>';
    return;
  }

  const allClosed = breakers.every((b) => b.state === "CLOSED");
  if (aggBadge) {
    aggBadge.textContent = allClosed ? "All Reported Routes Closed" : "Circuit Breaker Active";
    aggBadge.className = `badge ${allClosed ? "badge-emerald" : "badge-amber"}`;
  }

  grid.innerHTML = breakers.map((route) => {
    const isClosed = route.state === "CLOSED";
    const isHalfOpen = route.state === "HALF_OPEN";
    const badgeClass = isClosed ? "badge-emerald" : isHalfOpen ? "badge-amber" : "badge-rose";
    const failPct = Math.min(100, Math.round(((route.consecutive_failures || 0) / 3) * 100));
    const failBarColor = isClosed ? "var(--emerald)" : isHalfOpen ? "var(--amber)" : "var(--rose)";

    return `
      <div class="summary-card" style="border: 1px solid rgba(255,255,255,0.08); padding: 1rem; border-radius: 8px; background: rgba(11, 16, 28, 0.6);">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem;">
          <span style="font-family: 'JetBrains Mono', monospace; font-size: 0.85rem; font-weight: 600; color: var(--text-main);">${escapeHtml(route.route_id)}</span>
          <span class="badge ${badgeClass}"><span class="status-dot"></span>${escapeHtml(route.state)}</span>
        </div>
        <div style="display: flex; flex-direction: column; gap: 0.4rem; font-size: 0.8rem; color: var(--text-muted);">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span>Failure Threshold:</span>
            <div class="progress-wrap">
              <div class="bar-container" style="width: 70px; height: 8px;">
                <div class="bar-fill" style="width: ${failPct}%; background: ${failBarColor};"></div>
              </div>
              <span class="metric-value" style="font-size: 0.75rem;">${route.consecutive_failures || 0}/3</span>
            </div>
          </div>
          <div style="display: flex; justify-content: space-between;">
            <span>Tripped Total:</span>
            <span style="font-family: 'JetBrains Mono', monospace; color: var(--text-main);">${route.tripped_count || 0}</span>
          </div>
          ${route.last_failure_reason ? `
            <div style="margin-top: 0.25rem; font-size: 0.75rem; color: var(--rose);">
              <span>Reason: <code>${escapeHtml(route.last_failure_reason)}</code></span>
            </div>
          ` : ""}
        </div>
      </div>
    `;
  }).join("");
}

function firstCountLabel(counts = {}, fallback = "No receipts") {
  const entries = Object.entries(counts)
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  if (!entries.length) return fallback;
  const [label, count] = entries[0];
  return `${label}: ${count}`;
}

function renderSeatSmokeMatrix(matrix = []) {
  if (!Array.isArray(matrix) || !matrix.length) {
    return `<div class="seat-smoke-pill" data-status="not_observed"><strong>Seat smoke</strong>No recent local seat receipts observed.</div>`;
  }
  return matrix.map((seat) => {
    const status = String(seat.last_status || "not_observed").toLowerCase();
    const label = seat.label || seat.seat_id || "Unknown seat";
    const model = seat.model_id || "model unknown";
    const route = seat.last_route || "no route observed";
    const latency = Number(seat.last_latency_ms || 0) > 0 ? `${Math.round(Number(seat.last_latency_ms))} ms` : "latency unknown";
    const detail = status === "succeeded"
      ? `Last response: ${latency}`
      : status === "failed"
        ? `Last failure: ${seat.last_error || seat.last_attempt_status || "unknown"}`
        : "No recent receipt";
    const timestamp = seat.last_observed_at ? `Observed ${seat.last_observed_at}` : "Not observed in recent receipts";
    return `
      <div class="seat-smoke-pill" data-status="${escapeHtml(status)}" title="${escapeHtml(`${timestamp}; ${route}`)}">
        <strong>${escapeHtml(label)}</strong>
        <span>${escapeHtml(model)}</span><br>
        <span>${escapeHtml(detail)}</span>
      </div>
    `;
  }).join("");
}

function routingPolicySummaryHtml(policy) {
  if (!policy) {
    return `
      <div class="routing-policy-summary" style="margin-top: 0.45rem; color: var(--text-muted); font-size: 0.78rem;">
        Routing policy: not recorded on this receipt.
      </div>
    `;
  }

  const status = policy.status || "unknown";
  const tier = policy.selected_tier || "UNKNOWN";
  const route = policy.selected_model_or_route || "none";
  const attempts = Array.isArray(policy.attempts) ? policy.attempts : [];
  const attemptedTransport = attempts.some((attempt) => attempt?.adapter_invoked === true || attempt?.transport_started === true || attempt?.status === "failed");
  const provider = policy.provider_invoked || attemptedTransport ? "provider transport attempted" : "no provider call";
  const downgrade = policy.downgrade_reason || "none";
  const blocked = policy.fail_closed_reason || "none";
  const selection = policy.selection?.requested_seat_id
    ? `Seat: ${policy.selection.requested_seat_id}`
    : "Seat: default";
  const statusClass = blocked !== "none"
    ? "badge-rose"
    : status === "succeeded"
      ? "badge-emerald"
      : "badge-amber";

  return `
    <div class="routing-policy-summary" style="margin-top: 0.5rem; color: var(--text-muted); font-size: 0.775rem; display: flex; flex-wrap: wrap; gap: 0.4rem;">
      <span class="badge ${statusClass}">Policy: ${escapeHtml(status)}</span>
      <span class="badge badge-primary">Tier: ${escapeHtml(tier)}</span>
      <span>Route: <strong style="color: var(--text-main);">${escapeHtml(route)}</strong></span>
      <span>${escapeHtml(selection)}</span>
      <span>${escapeHtml(provider)}</span>
      <span>Downgrade: ${escapeHtml(downgrade)}</span>
      <span>Fail closed: ${escapeHtml(blocked)}</span>
    </div>
  `;
}

const UI_PREFS_STORAGE_KEY = "dizzy_ui_prefs_v1";

function announceOperatorStatus(message) {
  const el = document.getElementById("operator-live-announcer");
  if (el && message) {
    el.textContent = String(message);
  }
}

function readUiPrefs() {
  try {
    const raw = localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveUiPref(key, value) {
  try {
    const current = readUiPrefs();
    current[key] = value;
    localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Ignore storage write errors in restricted browser contexts.
  }
}

async function loadOperatorInboxAndBudgets() {
  const refreshBtn = document.getElementById("btn-refresh-inbox");
  const inboxList = document.getElementById("operator-inbox-list");
  const pendingBadge = document.getElementById("inbox-pending-badge");
  const budgetBadge = document.getElementById("budget-status-badge");
  const hourlyBar = document.getElementById("budget-hourly-bar");
  const hourlyVal = document.getElementById("budget-hourly-val");
  const sessionVal = document.getElementById("budget-session-val");
  const healthSummary = document.getElementById("health-subsystems-summary");
  const watchdogInd = document.getElementById("chat-watchdog-indicator");
  const costInd = document.getElementById("chat-cost-indicator");

  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.setAttribute("aria-busy", "true");
    refreshBtn.textContent = "Refreshing...";
  }

  try {
    const [inboxRes, budgetRes, healthRes] = await Promise.all([
      fetchJson("/api/operator/inbox"),
      fetchJson("/api/operator/budget-status"),
      fetchJson("/health"),
    ]);

    const inbox = inboxRes?.inbox || {};
    const items = Array.isArray(inbox.items) ? inbox.items : [];
    const totalAttention = Number(inbox.counts?.total ?? items.length);

    if (pendingBadge) {
      pendingBadge.textContent = String(totalAttention);
      pendingBadge.className = `badge ${totalAttention > 0 ? "badge-rose" : "badge-emerald"}`;
    }

    if (inboxList) {
      if (!items.length) {
        inboxList.innerHTML = summaryCard({
          title: "Nothing here yet",
          tone: "success",
          lines: [
            "No human approvals, spend stops, watchdog alerts, or promotion blockers are waiting on you right now.",
          ],
        });
      } else {
        inboxList.innerHTML = items.map((item) => {
          const kind = String(item.category || item.kind || "notice");
          const workflowState = String(item.workflow_state || "open");
          const sevBadge = item.severity === "critical" || item.severity === "high" ? "badge-rose" : "badge-amber";
          const canApprove = Boolean(item.resume_token && workflowState === "waiting_for_approval");
          const canResume = Boolean(item.resume_token && workflowState === "approved");
          const replayCorrelationId = String(item.inspect_correlation_id || item.correlation_id || "").trim();
          const stateBadgeTone = workflowState === "approved" ? "badge-emerald" : workflowState === "waiting_for_approval" ? "badge-amber" : "badge-primary";
          return `
            <div class="doc-item" data-workflow-state="${escapeHtml(workflowState)}">
              <div class="doc-header">
                <span class="doc-path">${escapeHtml(item.title || kind)}</span>
                <span style="display: inline-flex; gap: 0.35rem; align-items: center;">
                  <span class="badge ${stateBadgeTone}">${escapeHtml(workflowState)}</span>
                  <span class="badge ${sevBadge}">${escapeHtml(kind)}</span>
                </span>
              </div>
              <div style="color: var(--text-main); font-size: 0.88rem; margin-bottom: 0.5rem;">
                ${escapeHtml(item.summary || item.recommended_action || item.why_blocked || "Action requires operator review.")}
              </div>
              ${item.why_blocked ? `<div style="font-size: 0.8rem; color: var(--amber); margin-bottom: 0.5rem;">Why blocked: ${escapeHtml(item.why_blocked)}</div>` : ""}
              <div style="display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center;">
                ${canApprove ? `
                  <button class="btn btn-success btn-small" type="button" data-inbox-approve="${escapeHtml(item.resume_token)}" data-inbox-run-id="${escapeHtml(replayCorrelationId)}">Approve Checkpoint</button>
                  <button class="btn btn-danger btn-small" type="button" data-inbox-reject-stage="${escapeHtml(item.resume_token)}" data-inbox-run-id="${escapeHtml(replayCorrelationId)}">Reject Checkpoint</button>
                ` : ""}
                ${canResume ? `
                  <button class="btn btn-primary btn-small" type="button" data-inbox-resume="${escapeHtml(item.resume_token)}" data-inbox-run-id="${escapeHtml(replayCorrelationId)}">Resume Approved Run</button>
                ` : ""}
                ${replayCorrelationId ? `
                  <button class="btn btn-secondary btn-small" type="button" data-inbox-replay="${escapeHtml(replayCorrelationId)}">Inspect Chain</button>
                ` : ""}
              </div>
            </div>
          `;
        }).join("");
      }
    }

    const budget = budgetRes?.budget || {};
    const hourlyUsd = Number(budget.rolling_hourly_usd || 0);
    const hourlyCap = Number(budget.limits?.max_cost_per_hour_usd || 2.0);
    const hourlyPct = Math.min(100, Math.round((hourlyUsd / Math.max(hourlyCap, 0.01)) * 100));
    const isTripped = budget.state === "TRIPPED";
    const isWarn = Boolean(budget.soft_cap_warning);

    if (budgetBadge) {
      budgetBadge.textContent = isTripped ? "Spend Stopped" : isWarn ? "Near Cap (80%+)" : "Within Cap";
      budgetBadge.className = `badge ${isTripped ? "badge-rose" : isWarn ? "badge-amber" : "badge-emerald"}`;
    }
    if (hourlyBar) {
      hourlyBar.style.width = `${hourlyPct}%`;
      hourlyBar.style.background = isTripped ? "var(--rose)" : isWarn ? "var(--amber)" : "var(--emerald)";
    }
    if (hourlyVal) {
      hourlyVal.textContent = `$${hourlyUsd.toFixed(4)} / $${hourlyCap.toFixed(2)} (${hourlyPct}%)`;
    }
    if (sessionVal) {
      const sessUsd = Number(budget.session_spend_usd || 0);
      const sessCap = Number(budget.limits?.max_cost_per_session_usd || 0.5);
      const localCostHint = (hourlyUsd === 0 && sessUsd === 0) ? " (local Ollama = $0.00 API cost; caps guard hosted APIs)" : "";
      sessionVal.textContent = `$${sessUsd.toFixed(4)} / $${sessCap.toFixed(2)} session cap${localCostHint}`;
    }
    if (costInd) {
      costInd.textContent = isTripped ? "Cost Guard: Halted" : `Cost Guard: $${hourlyUsd.toFixed(2)}/$${hourlyCap.toFixed(2)}h`;
      costInd.className = `badge ${isTripped ? "badge-rose" : "badge-purple"}`;
    }

    const cpBadge = document.getElementById("control-plane-aggregate-badge");
    const cpGrid = document.getElementById("control-plane-gates-grid");
    const watchdogCount = items.filter((it) => String(it.category || it.kind || "").toLowerCase().includes("watchdog")).length;
    const pressureLevel = String(healthRes?.daemon_hygiene?.pressure_level || "normal");
    const allLiveHealthy = Boolean(healthRes?.ok) && !isTripped && watchdogCount === 0;
    if (cpBadge) {
      cpBadge.textContent = isTripped
        ? "Spend Stopped"
        : watchdogCount > 0
          ? `Watchdog Alert (${watchdogCount})`
          : allLiveHealthy
            ? "Live Guards Armed"
            : "Degraded";
      cpBadge.className = `badge ${isTripped || watchdogCount > 0 || !healthRes?.ok ? "badge-rose" : "badge-emerald"}`;
    }
    if (cpGrid) {
      const sessUsd = Number(budget.session_spend_usd || 0);
      const sessCap = Number(budget.limits?.max_cost_per_session_usd || 0.5);
      const reqCap = Number(budget.limits?.max_cost_per_request_usd || 0.1);
      cpGrid.innerHTML = [
        `<div class="card" style="padding: 0.85rem; border: 1px solid var(--border-color);">
          <div style="font-size: 0.825rem; font-weight: 600; color: var(--text-main); margin-bottom: 0.25rem;">Runaway Watchdog</div>
          <div style="font-size: 0.75rem; color: var(--text-muted);">Daemon pressure: ${escapeHtml(pressureLevel)}; live inbox alerts: ${watchdogCount}</div>
          <div style="margin-top: 0.5rem;"><span class="badge ${watchdogCount > 0 ? "badge-rose" : "badge-primary"}" style="font-size: 0.7rem;">${watchdogCount > 0 ? `Halted (${watchdogCount} alert)` : "Armed (0 alerts)"}</span></div>
        </div>`,
        `<div class="card" style="padding: 0.85rem; border: 1px solid var(--border-color);">
          <div style="font-size: 0.825rem; font-weight: 600; color: var(--text-main); margin-bottom: 0.25rem;">Cost Kill-Switch</div>
          <div style="font-size: 0.75rem; color: var(--text-muted);">Cap: $${reqCap.toFixed(2)} req / $${sessCap.toFixed(2)} session ($${sessUsd.toFixed(4)} spent; local Ollama = $0.00)</div>
          <div style="margin-top: 0.5rem;"><span class="badge ${isTripped ? "badge-rose" : isWarn ? "badge-amber" : "badge-emerald"}" style="font-size: 0.7rem;">${isTripped ? "Spend Stopped" : isWarn ? "Near Cap" : "Within Cap"}</span></div>
        </div>`,
        `<div class="card" style="padding: 0.85rem; border: 1px solid var(--border-color);">
          <div style="font-size: 0.825rem; font-weight: 600; color: var(--text-main); margin-bottom: 0.25rem;">PII Safe Proxy</div>
          <div style="font-size: 0.75rem; color: var(--text-muted);">Masks hosted egress; private_self blocks cloud routes</div>
          <div style="margin-top: 0.5rem;"><span class="badge badge-emerald" style="font-size: 0.7rem;">Policy Enforced</span></div>
        </div>`,
        `<div class="card" style="padding: 0.85rem; border: 1px solid var(--border-color);">
          <div style="font-size: 0.825rem; font-weight: 600; color: var(--text-main); margin-bottom: 0.25rem;">Shadow Comparator</div>
          <div style="font-size: 0.75rem; color: var(--text-muted);">Offline route qualification (run npm run test:shadow-routing)</div>
          <div style="margin-top: 0.5rem;"><span class="badge badge-primary" style="font-size: 0.7rem;">Offline Harness Only</span></div>
        </div>`,
      ].join("");
    }

    if (healthSummary) {
      const diskFreeGb = healthRes?.disk?.free_bytes
        ? `${(Number(healthRes.disk.free_bytes) / (1024 ** 3)).toFixed(1)} GB free`
        : "unknown";
      const coldSeats = Array.isArray(healthRes?.models?.cold_models) && healthRes.models.cold_models.length
        ? healthRes.models.cold_models.map((c) => `${c.seat} (${c.state})`).join(", ")
        : "none";
      const fallbackOrder = Array.isArray(healthRes?.models?.fallback_order)
        ? healthRes.models.fallback_order.join(" -> ")
        : "stronger -> weaker -> local -> cache";
      const mailboxLine = `Mailbox: ${healthRes?.mailbox?.queued_count ?? 0} queued, ${healthRes?.mailbox?.dead_letter_count ?? 0} dead-letter`;
      healthSummary.innerHTML = [
        `<div><strong>Service:</strong> ${escapeHtml(healthRes?.ok ? "Healthy" : "Degraded")} (${escapeHtml(diskFreeGb)})</div>`,
        `<div><strong>Cold seats:</strong> ${escapeHtml(coldSeats)}</div>`,
        `<div><strong>Fallback order when APIs fail:</strong> <code>${escapeHtml(fallbackOrder)}</code></div>`,
        `<div><strong>${escapeHtml(mailboxLine)}</strong></div>`,
      ].join("");
    }
    if (watchdogInd) {
      const pressure = healthRes?.daemon_hygiene?.pressure_level || "normal";
      watchdogInd.textContent = `Watchdog: Active (${pressure})`;
    }

    const replayInputEl = document.getElementById("audit-replay-input");
    const replayResultsEl = document.getElementById("audit-replay-results");
    if (replayResultsEl && !String(replayInputEl?.value || "").trim()) {
      runAuditReplay("", null, { scroll: false });
    }
  } catch (error) {
    if (inboxList) {
      inboxList.innerHTML = summaryCard({
        title: "Provider or local API unavailable",
        tone: "danger",
        lines: [
          `Could not reach local operator endpoints (${formatFetchError(error)}). Existing settings and drafts remain preserved.`,
        ],
      });
    }
    if (budgetBadge) {
      budgetBadge.textContent = "Degraded";
      budgetBadge.className = "badge badge-rose";
    }
    const cpBadgeErr = document.getElementById("control-plane-aggregate-badge");
    if (cpBadgeErr) {
      cpBadgeErr.textContent = "Degraded";
      cpBadgeErr.className = "badge badge-rose";
    }
    announceOperatorStatus("Operator inbox degraded: local API unavailable.");
  } finally {
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.removeAttribute("aria-busy");
      refreshBtn.textContent = "Refresh Inbox & Status";
    }
  }
}

async function resolveOperatorInboxAction(action, resumeToken, button, runId = "") {
  if (!resumeToken || button?.disabled) return;
  const busyLabels = {
    approve: "Approving...",
    reject: "Rejecting...",
    resume: "Resuming...",
  };
  const doneLabels = {
    approve: "approved (ready to resume)",
    reject: "rejected and closed",
    resume: "resumed and acknowledged",
  };
  const payload = {
    action,
    resume_token: resumeToken,
    approver_id: "operator_dashboard",
    actor_id: "operator_dashboard",
  };
  if (runId) payload.run_id = runId;
  const payloadJson = JSON.stringify(payload);
  const inboxSlot = `inbox:${action}:${resumeToken}`;
  const idempotencyKey = acquirePendingIdempotencyKey(inboxSlot, payloadJson, action, resumeToken);

  setButtonBusy(button, busyLabels[action] || "Working...");
  // Honest async: if the server takes >400ms, announce pending rather than faking instant finality.
  const slowTimer = setTimeout(() => {
    announceOperatorStatus(`Waiting for server confirmation on ${action}...`);
  }, 400);

  try {
    await fetchJson("/api/operator/inbox/resolve", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: payloadJson,
    });
    clearTimeout(slowTimer);
    settlePendingIdempotencyKey(inboxSlot, { clear: true });
    announceOperatorStatus(`Checkpoint ${doneLabels[action] || "updated"} by server.`);
    await loadOperatorInboxAndBudgets();
  } catch (err) {
    clearTimeout(slowTimer);
    settlePendingIdempotencyKey(inboxSlot, { clear: !shouldKeepIdempotencyKeyOnError(err) });
    resetButton(button);
    announceOperatorStatus(`Inbox action failed: ${formatFetchError(err)}`);
  }
}

let auditReplayRequestSeq = 0;

async function runAuditReplay(explicitCorrelationId = null, triggerBtn = null, opts = {}) {
  const input = document.getElementById("audit-replay-input");
  const resultsEl = document.getElementById("audit-replay-results");
  const btn = document.getElementById("btn-run-audit-replay");
  if (!resultsEl) return;

  const reqSeq = ++auditReplayRequestSeq;
  const shouldScroll = opts.scroll !== undefined ? Boolean(opts.scroll) : explicitCorrelationId !== null;
  const correlationId = explicitCorrelationId !== null
    ? String(explicitCorrelationId).trim()
    : String(input?.value || "").trim();
  if (input && explicitCorrelationId !== null) {
    input.value = correlationId;
  }

  const activeTrigger = triggerBtn && triggerBtn !== btn ? triggerBtn : null;
  setButtonBusy(btn, "Inspecting...");
  if (activeTrigger) setButtonBusy(activeTrigger, "Inspecting...");
  const slowPending = scheduleSlowPendingAnnouncement("Loading hash-linked audit replay from server...");

  try {
    const querySuffix = correlationId ? `?correlation_id=${encodeURIComponent(correlationId)}` : "";
    const data = await fetchJson(`/api/operator/audit-replay${querySuffix}`);
    slowPending.cancel();
    if (reqSeq !== auditReplayRequestSeq) {
      if (activeTrigger) resetButton(activeTrigger);
      return;
    }
    const replay = data?.replay || {};
    const events = Array.isArray(replay.steps)
      ? replay.steps
      : (Array.isArray(replay.events) ? replay.events : []);
    const chainOk = replay.chain_verified === true
      || (replay.chain_verified === undefined && replay.chain_integrity?.ok !== false);

    if (!events.length) {
      resultsEl.innerHTML = summaryCard({
        title: "Nothing recorded for that ID yet",
        lines: [
          correlationId
            ? `No audit events matched correlation ID '${correlationId}'.`
            : "No events recorded in the unified audit ledger yet.",
          `Ledger hash-chain integrity: ${chainOk ? "VERIFIED" : "BROKEN"}`,
        ],
      });
    } else {
      resultsEl.innerHTML = `
        ${summaryCard({
          title: `Audit Replay (${events.length} step${events.length === 1 ? "" : "s"})`,
          tone: chainOk ? "success" : "danger",
          facts: [
            { label: "Chain Integrity", value: chainOk ? "Verified SHA-256 links" : "Integrity mismatch" },
            { label: "Correlation", value: correlationId || "all recent" },
          ],
          lines: events.slice(-10).map((ev) => `[#${ev.seq}] ${ev.surface} / ${ev.event_type}: ${ev.summary || ev.status}`),
        })}
        ${rawDetails("Inspect raw hash-linked entries", events, false)}
      `;
    }
    resultsEl.dataset.auditLoaded = "1";
    announceOperatorStatus(`Audit replay loaded ${events.length} events.`);

    if (shouldScroll) {
      const replayPanel = resultsEl.closest(".console-panel") || resultsEl;
      if (typeof replayPanel.scrollIntoView === "function") {
        replayPanel.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
      }
      if (input && typeof input.focus === "function") {
        try {
          input.focus({ preventScroll: true });
        } catch {
          // Ignore focus errors in non-interactive environments.
        }
      }
    }
    if (activeTrigger) {
      flashButtonDone(activeTrigger, `Shown below (${events.length})`);
    }
  } catch (err) {
    slowPending.cancel();
    if (reqSeq === auditReplayRequestSeq) {
      resultsEl.innerHTML = summaryCard({
        title: "Replay unavailable",
        tone: "danger",
        lines: [formatFetchError(err)],
      });
    }
    if (activeTrigger) resetButton(activeTrigger);
  } finally {
    if (reqSeq === auditReplayRequestSeq) {
      resetButton(btn);
    }
  }
}

async function runTrajectoryCompare() {
  const goldenInput = document.getElementById("audit-replay-input");
  const candidateInput = document.getElementById("trajectory-compare-candidate-input");
  const forkInput = document.getElementById("trajectory-fork-step-input");
  const compareBtn = document.getElementById("btn-compare-trajectory");
  const resultsEl = document.getElementById("trajectory-compare-results");
  if (!resultsEl || compareBtn?.disabled) return;

  const goldenId = String(goldenInput?.value || "").trim();
  const candidateId = String(candidateInput?.value || "").trim();
  const forkRaw = String(forkInput?.value ?? "").trim();
  const payload = {};
  if (goldenId) payload.golden_correlation_id = goldenId;
  if (candidateId) payload.candidate_correlation_id = candidateId;
  if (forkRaw !== "") {
    const parsedFork = Number(forkRaw);
    if (!Number.isInteger(parsedFork) || parsedFork < 0) {
      resultsEl.innerHTML = summaryCard({
        title: "Invalid fork step index",
        tone: "danger",
        lines: ["Fork hop must be a non-negative whole number (0-based hop index)."],
      });
      announceOperatorStatus("Invalid fork step index.");
      return;
    }
    payload.fork_step_index = parsedFork;
  }

  const payloadJson = JSON.stringify(payload);
  const compareSlot = `traj_compare:${goldenId || "tail"}:${candidateId || "self"}:${forkRaw || "none"}`;
  const idempotencyKey = acquirePendingIdempotencyKey(compareSlot, payloadJson, "traj_compare", goldenId || "tail");
  setButtonBusy(compareBtn, "Comparing...");
  const slowPending = scheduleSlowPendingAnnouncement("Computing trajectory divergence receipt on server...");

  try {
    const data = await fetchJson("/api/operator/trajectory-replay/compare", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: payloadJson,
    });
    slowPending.cancel();
    settlePendingIdempotencyKey(compareSlot, { clear: true });

    const diff = data?.diff_receipt || {};
    const classification = String(diff.primary_classification || "UNKNOWN");
    const divCount = Number(diff.divergence_count || 0);
    const tone = classification === "PERFECT_MATCH" ? "success" : "danger";
    const lines = Array.isArray(diff.divergences) && diff.divergences.length
      ? diff.divergences.slice(0, 8).map((d) => `[hop ${d.step_index}] ${d.type} (${d.classification}): ${d.detail}`)
      : ["Zero tool, argument, output, or cost divergences detected across compared hops."];
    if (data?.forked_session) {
      lines.unshift(`Time-travel fork snapshot '${data.forked_session.session_id}' captured ${data.forked_session.hop_count} historical hop(s).`);
    }

    resultsEl.innerHTML = `
      ${summaryCard({
        title: `Trajectory Diff: ${classification}`,
        tone,
        facts: [
          { label: "Divergences", value: String(divCount) },
          { label: "Golden Hops", value: String(data?.golden_hop_count ?? diff.golden_hop_count ?? 0) },
          { label: "Candidate Hops", value: String(data?.candidate_hop_count ?? diff.candidate_hop_count ?? 0) },
          { label: "Receipt SHA-256", value: diff.receipt_sha256 ? `${String(diff.receipt_sha256).slice(0, 16)}...` : "none" },
        ],
        lines,
      })}
      ${rawDetails("Inspect trajectory diff receipt", data, false)}
    `;
    resultsEl.dataset.trajectoryCompared = "1";
    announceOperatorStatus(`Trajectory compare complete: ${classification} (${divCount} divergence(s)).`);
  } catch (err) {
    slowPending.cancel();
    settlePendingIdempotencyKey(compareSlot, { clear: !shouldKeepIdempotencyKeyOnError(err) });
    resultsEl.innerHTML = summaryCard({
      title: "Trajectory comparison failed",
      tone: "danger",
      lines: [formatFetchError(err)],
    });
    announceOperatorStatus(`Trajectory comparison failed: ${formatFetchError(err)}`);
  } finally {
    resetButton(compareBtn);
  }
}

function initOperatorCenterControls() {
  const prefs = readUiPrefs();
  const devCheckbox = document.getElementById("dev-mode-checkbox");
  if (devCheckbox && prefs.devMode === true) {
    devCheckbox.checked = true;
    document.body.classList.remove("dev-mode-off");
  }
  if (devCheckbox) {
    devCheckbox.addEventListener("change", () => {
      saveUiPref("devMode", devCheckbox.checked);
      announceOperatorStatus(devCheckbox.checked ? "Developer details enabled." : "Developer details hidden.");
    });
  }

  document.querySelectorAll("[data-tab-target]").forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = tab.dataset.tabTarget;
      saveUiPref("activeTab", target);
      announceOperatorStatus(`Switched to ${tab.textContent.trim()} section.`);
      if (target === "tab-inbox") {
        loadOperatorInboxAndBudgets();
      }
    });
  });

  if (prefs.activeTab && document.getElementById(prefs.activeTab)) {
    switchTab(prefs.activeTab);
  }

  const refreshInboxBtn = document.getElementById("btn-refresh-inbox");
  if (refreshInboxBtn) {
    refreshInboxBtn.addEventListener("click", () => loadOperatorInboxAndBudgets());
  }

  const resetBudgetBtn = document.getElementById("btn-reset-budget");
  if (resetBudgetBtn) {
    resetBudgetBtn.addEventListener("click", async () => {
      if (resetBudgetBtn.disabled) return;
      const budgetSlot = "budget_reset";
      const budgetPayloadJson = JSON.stringify({});
      const idempotencyKey = acquirePendingIdempotencyKey(budgetSlot, budgetPayloadJson, "budget_reset", "guard");
      setButtonBusy(resetBudgetBtn, "Resetting...");
      const slowTimer = setTimeout(() => {
        announceOperatorStatus("Waiting for server confirmation on spending guard reset...");
      }, 400);
      try {
        await fetchJson("/api/operator/budget-reset", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: budgetPayloadJson,
        });
        clearTimeout(slowTimer);
        settlePendingIdempotencyKey(budgetSlot, { clear: true });
        flashButtonDone(resetBudgetBtn, "Reset Verified");
        announceOperatorStatus("Spending guard reset verified.");
        await loadOperatorInboxAndBudgets();
      } catch (err) {
        clearTimeout(slowTimer);
        settlePendingIdempotencyKey(budgetSlot, { clear: !shouldKeepIdempotencyKeyOnError(err) });
        resetButton(resetBudgetBtn);
        announceOperatorStatus(`Budget reset failed: ${formatFetchError(err)}`);
      }
    });
  }

  const replayBtn = document.getElementById("btn-run-audit-replay");
  if (replayBtn) {
    replayBtn.addEventListener("click", () => runAuditReplay());
  }
  const compareTrajBtn = document.getElementById("btn-compare-trajectory");
  if (compareTrajBtn) {
    compareTrajBtn.addEventListener("click", () => runTrajectoryCompare());
  }
  const replayInput = document.getElementById("audit-replay-input");
  if (replayInput) {
    replayInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !replayBtn?.disabled) runAuditReplay();
    });
  }

  const inboxList = document.getElementById("operator-inbox-list");
  if (inboxList) {
    inboxList.addEventListener("click", (ev) => {
      const approveBtn = ev.target.closest("[data-inbox-approve]");
      if (approveBtn) {
        resolveOperatorInboxAction("approve", approveBtn.dataset.inboxApprove, approveBtn, approveBtn.dataset.inboxRunId || "");
        return;
      }
      const resumeBtn = ev.target.closest("[data-inbox-resume]");
      if (resumeBtn) {
        resolveOperatorInboxAction("resume", resumeBtn.dataset.inboxResume, resumeBtn, resumeBtn.dataset.inboxRunId || "");
        return;
      }
      const rejectStageBtn = ev.target.closest("[data-inbox-reject-stage]");
      if (rejectStageBtn) {
        const token = rejectStageBtn.dataset.inboxRejectStage;
        const runId = rejectStageBtn.dataset.inboxRunId || "";
        const parent = rejectStageBtn.parentElement;
        if (parent && !parent.querySelector("[data-inbox-reject-confirm]")) {
          rejectStageBtn.style.display = "none";
          const confirmBtn = document.createElement("button");
          confirmBtn.type = "button";
          confirmBtn.className = "btn btn-danger btn-small";
          confirmBtn.dataset.inboxRejectConfirm = token;
          confirmBtn.dataset.inboxRunId = runId;
          confirmBtn.textContent = "Confirm Reject";
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "btn btn-secondary btn-small";
          cancelBtn.dataset.inboxRejectCancel = "1";
          cancelBtn.textContent = "Cancel";
          parent.insertBefore(confirmBtn, rejectStageBtn.nextSibling);
          parent.insertBefore(cancelBtn, confirmBtn.nextSibling);
          announceOperatorStatus("Confirm rejection to permanently close this checkpoint, or cancel.");
        }
        return;
      }
      const rejectCancelBtn = ev.target.closest("[data-inbox-reject-cancel]");
      if (rejectCancelBtn) {
        const parent = rejectCancelBtn.parentElement;
        if (parent) {
          parent.querySelector("[data-inbox-reject-confirm]")?.remove();
          rejectCancelBtn.remove();
          const stageBtn = parent.querySelector("[data-inbox-reject-stage]");
          if (stageBtn) stageBtn.style.display = "";
          announceOperatorStatus("Rejection cancelled.");
        }
        return;
      }
      const rejectConfirmBtn = ev.target.closest("[data-inbox-reject-confirm]");
      if (rejectConfirmBtn) {
        resolveOperatorInboxAction("reject", rejectConfirmBtn.dataset.inboxRejectConfirm, rejectConfirmBtn, rejectConfirmBtn.dataset.inboxRunId || "");
        return;
      }
      const replayTarget = ev.target.closest("[data-inbox-replay]");
      if (replayTarget) {
        runAuditReplay(replayTarget.dataset.inboxReplay, replayTarget);
      }
    });
  }
}

document.addEventListener("DOMContentLoaded", () => {
  initChatSurface();
  initOperatorCenterControls();
  loadReceiptsTelemetry();
  loadOperatorInboxAndBudgets();
});
initChatSurface();

