/**
 * [STATUS: CORE / LIVE]
 * Authority: This is the primary memory orchestration layer. 
 * Do not treat as experimental sidecar. All graph operations must pass Layer 2 Council Gates.
 */
import fs from "node:fs";
import path from "node:path";

import { createA2AMessage, sha256Hex } from "./a2a_mailbox_bridge.mjs";
import { ZONE_MAX_AGE_DAYS, scanStoredMemoryRecord } from "./memory_hygiene_scanner.mjs";

export const COGNITIVE_MEMORY_SCHEMA = "dizzy.cognitive_memory.v1";
export const COGNITIVE_MEMORY_RECEIPT_SCHEMA = "dizzy.cognitive_memory_receipt.v1";
export const COGNITIVE_MEMORY_WIKI_SCHEMA = "dizzy.cognitive_memory_wiki.v1";
export const COGNITIVE_MEMORY_EVICTION_RECEIPT_SCHEMA = "dizzy.cognitive_memory_eviction_receipt.v1";
export const COGNITIVE_MEMORY_PACK_SCHEMA = "dizzy.cognitive_memory_pack.v1";
export const A2A_MEMORY_UPDATE_SCHEMA = "dizzy.memory_update.v1";

export const ZONE_RETENTION_TTL_DAYS = Object.freeze({
  private_self: ZONE_MAX_AGE_DAYS.private_self,
  trusted_collaborator: ZONE_MAX_AGE_DAYS.trusted_collaborator,
  outside_contact: 1,
  paid_public: 7,
});

const VALID_MEMORY_CLASSES = new Set(["durable", "durable_rule", "expiring"]);
const VALID_TRUST_ZONES = new Set(["private_self", "trusted_collaborator", "outside_contact", "paid_public"]);
export const VALID_SENSITIVITY_TIERS = new Set(["public_safe", "normal", "do_not_export"]);
const VALID_UPDATE_TYPES = new Set(["capture", "consolidate", "reconcile", "decay", "retrieve", "evict", "pack_export", "pack_load"]);
const META_START = "<!-- dizzy-memory-metadata";
const META_END = "-->";

const STOPWORDS = new Set([
  "about", "after", "always", "before", "being", "codex", "could", "every", "from",
  "have", "into", "josh", "need", "needs", "never", "only", "please", "prefer",
  "rather", "should", "that", "their", "there", "these", "this", "those", "through",
  "today", "until", "when", "where", "which", "while", "with", "would",
]);

const DURABLE_CUES = [
  "always", "never", "prefer", "preference", "priority", "invariant", "contract",
  "decision", "handoff", "proof", "boundary", "verify", "test", "license", "public",
  "audited", "trusted", "route", "guardrail", "memory", "receipt", "absolute paths",
];

const EXPIRING_CUES = [
  "today", "tomorrow", "this week", "this sprint", "for now", "currently", "temporary",
  "until", "soon", "latest", "next run", "credit", "credits",
];

const NEGATIVE_CUES = [
  "avoid", "block", "forbid", "never", "no ", "not ", "don't", "do not", "without",
  "must not", "cannot", "can't", "disallow", "reject",
];

const POSITIVE_CUES = [
  "allow", "prefer", "use", "include", "enable", "okay", "fine", "should", "must",
  "prioritize", "route", "accept",
];

function isoNow(now) {
  const value = typeof now === "function" ? now() : now;
  return value instanceof Date ? value.toISOString() : new Date(value || Date.now()).toISOString();
}

function clamp01(value, fallback = 0.5) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function normalizeText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[`"']/g, "")
    .replace(/[^a-z0-9_./:-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(text) {
  return normalizeText(text)
    .split(" ")
    .map((x) => x.trim())
    .filter((x) => x.length >= 3 && x.length <= 48 && !STOPWORDS.has(x));
}

function unique(items) {
  return [...new Set(items)];
}

function inferCanonicalKey(text) {
  const tokens = unique(tokenize(text));
  return tokens.slice(0, 6).join(":") || sha256Hex(String(text || "")).slice(0, 16).toLowerCase();
}

function inferPolarity(text) {
  const normalized = ` ${normalizeText(text)} `;
  const hasStrongNegative = [" do not ", " dont ", " never ", " must not ", " cannot ", " cant "]
    .some((cue) => normalized.includes(cue));
  if (hasStrongNegative) return -1;
  const hasNegative = NEGATIVE_CUES.some((cue) => normalized.includes(cue));
  const hasPositive = POSITIVE_CUES.some((cue) => normalized.includes(cue));
  if (hasNegative && !hasPositive) return -1;
  if (hasPositive && !hasNegative) return 1;
  if (hasNegative && hasPositive) return 0;
  return 0;
}

function inferMemoryClass(text) {
  const normalized = normalizeText(text);
  if (EXPIRING_CUES.some((cue) => normalized.includes(cue))) return "expiring";
  if (DURABLE_CUES.some((cue) => normalized.includes(cue))) return "durable";
  return "";
}

export function inferImportance(text, memoryClass = "durable") {
  const normalized = normalizeText(text);
  const HIGH_IMPORTANCE_CUES = [
    "invariant", "contract", "boundary", "license", "fiduciary", "security",
    "never", "must not", "public truth", "governance", "audit", "safety", "fail-closed",
  ];
  const MEDIUM_IMPORTANCE_CUES = [
    "always", "prefer", "route", "guardrail", "rule", "protocol", "architecture", "consensus",
  ];
  const LOW_IMPORTANCE_CUES = [
    "temporary", "today", "tomorrow", "this sprint", "for now", "transient", "debug", "scratch",
  ];

  if (HIGH_IMPORTANCE_CUES.some((cue) => normalized.includes(cue))) return 0.90;
  if (LOW_IMPORTANCE_CUES.some((cue) => normalized.includes(cue))) return 0.30;
  if (MEDIUM_IMPORTANCE_CUES.some((cue) => normalized.includes(cue))) return 0.75;
  return (memoryClass === "durable" || memoryClass === "durable_rule") ? 0.60 : 0.40;
}

function isMemoryImmuneToDecay(memory) {
  if (!memory) return false;
  const cls = String(memory.memory_class || "").toLowerCase();
  const isDurableClass = cls === "durable" || cls === "durable_rule";
  const zone = normalizeTrustZone(memory.trust_zone);
  const importance = Number(memory.importance !== undefined ? memory.importance : 0.5);
  return zone === "private_self" && isDurableClass && importance >= 0.8;
}

function sanitizeFrontmatterScalar(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

function unquoteYamlScalar(raw) {
  const value = String(raw ?? "").trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1).trim();
  }
  return value;
}

function escapeContentForSection(value) {
  return escapeMarkdown(value).replace(/^##\s+Traversal Links\s*$/gim, "\\## Traversal Links");
}

function resolveZoneExpiresAt({
  trustZone,
  memoryClass,
  importance,
  explicitExpiresAt = null,
  timestamp,
}) {
  const baseMs = new Date(timestamp).getTime();
  const zone = normalizeTrustZone(trustZone);
  if (!VALID_TRUST_ZONES.has(zone)) {
    throw new Error(`Invalid trust_zone '${trustZone}' in resolveZoneExpiresAt`);
  }
  const cls = String(memoryClass || "durable").toLowerCase();
  const dayMs = 24 * 60 * 60 * 1000;

  let explicitMs = null;
  if (explicitExpiresAt !== null && explicitExpiresAt !== undefined && String(explicitExpiresAt).trim() !== "") {
    const parsed = new Date(explicitExpiresAt).getTime();
    if (Number.isFinite(parsed)) explicitMs = parsed;
  }

  // Ephemeral / non-private zones always have a finite ceiling (never immortal)
  if (zone === "paid_public" || zone === "outside_contact" || zone === "trusted_collaborator") {
    const maxDays = ZONE_RETENTION_TTL_DAYS[zone] ?? 1;
    const ceilingMs = baseMs + maxDays * dayMs;
    const defaultMs = cls === "expiring" ? Math.min(ceilingMs, baseMs + 14 * dayMs) : ceilingMs;
    const chosenMs = explicitMs !== null ? Math.min(explicitMs, ceilingMs) : defaultMs;
    return new Date(chosenMs).toISOString();
  }

  // private_self zone
  const privateCeilingMs = baseMs + (ZONE_RETENTION_TTL_DAYS.private_self ?? 365) * dayMs;
  if (cls === "expiring") {
    const chosenMs = explicitMs !== null ? Math.min(explicitMs, privateCeilingMs) : baseMs + 14 * dayMs;
    return new Date(chosenMs).toISOString();
  }
  if ((cls === "durable" || cls === "durable_rule") && Number(importance) >= 0.8) {
    return explicitMs !== null ? new Date(explicitMs).toISOString() : null;
  }
  const chosenMs = explicitMs !== null ? Math.min(explicitMs, privateCeilingMs) : privateCeilingMs;
  return new Date(chosenMs).toISOString();
}

function isMemoryExpired(memory, nowMs) {
  if (!memory) return false;
  if (memory.expires_at) {
    const expMs = Date.parse(String(memory.expires_at));
    if (Number.isFinite(expMs) && expMs <= nowMs) return true;
  }
  const zone = normalizeTrustZone(memory.trust_zone);
  if (zone !== "private_self" && !memory.expires_at) {
    const anchorStr = memory.captured_at || memory.last_accessed_at || null;
    const anchorMs = anchorStr ? Date.parse(String(anchorStr)) : NaN;
    const maxDays = ZONE_RETENTION_TTL_DAYS[zone] ?? 1;
    if (Number.isFinite(anchorMs) && anchorMs + maxDays * 24 * 60 * 60 * 1000 <= nowMs) {
      return true;
    }
  }
  return false;
}

function jaccard(a, b) {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection += 1;
  return intersection / new Set([...left, ...right]).size;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function ensureDir(dirPath) {
  if (dirPath) fs.mkdirSync(dirPath, { recursive: true });
}

function slugify(value) {
  const slug = normalizeText(value)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
  return slug || "memory";
}

function escapeMarkdown(value) {
  return String(value || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function resolveWikiRoot(opts = {}) {
  if (opts.wikiRootPath) return path.resolve(process.cwd(), opts.wikiRootPath);
  if (opts.wiki_root_path) return path.resolve(process.cwd(), opts.wiki_root_path);
  if (!opts.storePath && !opts.store_path) return null;
  const legacyStore = path.resolve(process.cwd(), opts.storePath || opts.store_path);
  if (!path.extname(legacyStore)) return legacyStore;
  const baseName = path.basename(legacyStore, path.extname(legacyStore));
  return path.join(path.dirname(legacyStore), `${baseName}_wiki`);
}

function normalizeTrustZone(value) {
  return String(value || "private_self").trim().toLowerCase();
}

function normalizeSensitivityTier(value) {
  return String(value || "normal").trim().toLowerCase();
}

function normalizePagePath(value) {
  const relPath = String(value || "").replace(/\\/g, "/").trim();
  if (!relPath || path.isAbsolute(relPath)) return "";
  const parts = relPath.split("/");
  if (parts.some((part) => part === ".." || part === "")) return "";
  if (!relPath.startsWith("entries/") || !relPath.endsWith(".md")) return "";
  return relPath;
}

function memoryPartitionKeyFromParts(canonicalKey, trustZone, sensitivityTier) {
  return [
    String(canonicalKey || "").trim().toLowerCase(),
    normalizeTrustZone(trustZone),
    normalizeSensitivityTier(sensitivityTier),
  ].join("|");
}

function memoryPartitionKey(memory) {
  return memoryPartitionKeyFromParts(memory.canonical_key, memory.trust_zone, memory.sensitivity_tier);
}

function sameMemoryPartition(memory, { canonicalKey, trustZone, sensitivityTier }) {
  return memoryPartitionKey(memory) === memoryPartitionKeyFromParts(canonicalKey, trustZone, sensitivityTier);
}

function memoryPageRelPath(memory) {
  return normalizePagePath(memory.page_path) || `entries/${slugify(memory.canonical_key)}.md`;
}

function partitionedMemoryPageRelPath(memory) {
  return `entries/${slugify(memory.canonical_key)}--${slugify(memory.trust_zone)}--${slugify(memory.sensitivity_tier)}.md`;
}

function uniqueMemoryPageRelPath(memory, index) {
  const idPart = slugify(memory.memory_id || `memory-${index}`).slice(0, 48) || `memory-${index}`;
  return `entries/${slugify(memory.canonical_key)}--${slugify(memory.trust_zone)}--${slugify(memory.sensitivity_tier)}--${idPart}.md`;
}

function assignMemoryPagePaths(memories = []) {
  const used = new Set();
  for (let i = 0; i < memories.length; i += 1) {
    const memory = memories[i];
    const current = normalizePagePath(memory.page_path);
    const candidates = unique([
      current,
      `entries/${slugify(memory.canonical_key)}.md`,
      partitionedMemoryPageRelPath(memory),
      uniqueMemoryPageRelPath(memory, i),
    ].filter(Boolean));
    let selected = candidates.find((candidate) => !used.has(candidate));
    if (!selected) {
      let suffix = 2;
      do {
        selected = uniqueMemoryPageRelPath({ ...memory, memory_id: `${memory.memory_id || i}-${suffix}` }, i);
        suffix += 1;
      } while (used.has(selected));
    }
    memory.page_path = selected;
    used.add(selected);
  }
  return memories;
}

function chooseMemoryPageRelPath({ canonicalKey, trustZone, sensitivityTier }, memories = []) {
  const basePath = `entries/${slugify(canonicalKey)}.md`;
  const partitionKey = memoryPartitionKeyFromParts(canonicalKey, trustZone, sensitivityTier);
  const basePathOwner = memories.find((memory) => memoryPageRelPath(memory).replace(/\\/g, "/") === basePath);
  if (!basePathOwner || memoryPartitionKey(basePathOwner) === partitionKey) return basePath;
  return `entries/${slugify(canonicalKey)}--${slugify(trustZone)}--${slugify(sensitivityTier)}.md`;
}

function memoryMetadata(memory) {
  const {
    content,
    normalized_content: normalizedContent,
    retrieval_score: retrievalScore,
    retrieval_components: retrievalComponents,
    ...metadata
  } = memory;
  return {
    ...metadata,
    schema_version: COGNITIVE_MEMORY_SCHEMA,
    normalized_content_sha256: sha256Hex(normalizedContent || normalizeText(content)),
  };
}

function memoryToMarkdown(memory) {
  const metadata = memoryMetadata(memory);
  const title = memory.canonical_key || memory.memory_id;
  const links = [
    "- [Wiki Index](../index.md)",
    "- [Wiki Log](../log.md)",
  ];
  if (Array.isArray(memory.links)) {
    for (const link of memory.links) links.push(`- ${escapeMarkdown(link)}`);
  }

  return [
    "---",
    `schema_version: ${COGNITIVE_MEMORY_SCHEMA}`,
    `memory_id: ${sanitizeFrontmatterScalar(memory.memory_id)}`,
    `memory_class: ${sanitizeFrontmatterScalar(memory.memory_class || "durable")}`,
    `canonical_key: ${sanitizeFrontmatterScalar(memory.canonical_key || "")}`,
    `trust_zone: ${sanitizeFrontmatterScalar(memory.trust_zone || "private_self")}`,
    `sensitivity_tier: ${sanitizeFrontmatterScalar(memory.sensitivity_tier || "normal")}`,
    `status: ${sanitizeFrontmatterScalar(memory.status || "active")}`,
    `confidence: ${Number.isFinite(Number(memory.confidence)) ? Number(memory.confidence) : 0}`,
    `importance: ${Number(memory.importance !== undefined ? memory.importance : 0.5).toFixed(6)}`,
    `reinforcement_count: ${Number.isFinite(Number(memory.reinforcement_count)) ? Math.max(1, parseInt(memory.reinforcement_count, 10)) : 1}`,
    `polarity: ${Number.isFinite(Number(memory.polarity)) ? Number(memory.polarity) : 0}`,
    `captured_at: ${sanitizeFrontmatterScalar(memory.captured_at || "")}`,
    `updated_at: ${sanitizeFrontmatterScalar(memory.updated_at || "")}`,
    `last_accessed_at: ${sanitizeFrontmatterScalar(memory.last_accessed_at || new Date().toISOString())}`,
    `expires_at: ${sanitizeFrontmatterScalar(memory.expires_at || "")}`,
    `archive_reason: ${sanitizeFrontmatterScalar(memory.archive_reason || "")}`,
    `source: ${sanitizeFrontmatterScalar(memory.source || "unknown")}`,
    "---",
    "",
    `# ${sanitizeFrontmatterScalar(title)}`,
    "",
    `Status: ${sanitizeFrontmatterScalar(memory.status)}`,
    `Class: ${sanitizeFrontmatterScalar(memory.memory_class)}`,
    `Trust zone: ${sanitizeFrontmatterScalar(memory.trust_zone)}`,
    `Confidence: ${Number(memory.confidence || 0).toFixed(6)}`,
    `Importance: ${Number(memory.importance !== undefined ? memory.importance : 0.5).toFixed(6)}`,
    "",
    "## Content",
    "",
    escapeContentForSection(memory.content),
    "",
    "## Traversal Links",
    "",
    ...links,
    "",
  ].join("\n");
}

function extractMetadata(markdown) {
  const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;
  const match = markdown.match(frontmatterRegex);
  if (!match) return null;
  const lines = match[1].split(/\r?\n/);
  const metadata = {};
  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx > -1) {
      const key = line.slice(0, colonIdx).trim();
      const value = unquoteYamlScalar(line.slice(colonIdx + 1));
      if (key === "confidence" || key === "polarity" || key === "importance") {
        const parsed = parseFloat(value);
        metadata[key] = Number.isFinite(parsed) ? parsed : undefined;
      } else if (key === "reinforcement_count") {
        const parsed = parseInt(value, 10);
        metadata[key] = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
      } else if (key === "expires_at") {
        metadata[key] = (!value || value === "null") ? null : value;
      } else if (key === "archive_reason") {
        metadata[key] = value || undefined;
      } else {
        metadata[key] = value;
      }
    }
  }
  return metadata;
}

function extractSection(markdown, heading) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const marker = `## ${heading}`;
  const start = normalized.indexOf(marker);
  if (start < 0) return "";
  const afterHeading = normalized.indexOf("\n", start);
  if (afterHeading < 0) return "";
  const restStart = afterHeading + 1;
  const rest = normalized.slice(restStart);
  const stopRegex = heading.toLowerCase() === "content" ? /\n##\s+Traversal Links\s*(?:\n|$)/i : /\n##\s+/;
  const nextHeading = rest.search(stopRegex);
  const end = nextHeading < 0 ? normalized.length : restStart + nextHeading;
  return normalized.slice(restStart, end).trim().replace(/^\\##\s+Traversal Links\s*$/gim, "## Traversal Links");
}

function readMemoryPage(filePath) {
  const markdown = fs.readFileSync(filePath, "utf8");
  const metadata = extractMetadata(markdown);
  if (!metadata || metadata.schema_version !== COGNITIVE_MEMORY_SCHEMA) return null;
  const content = extractSection(markdown, "Content");
  const trustZone = normalizeTrustZone(metadata.trust_zone);
  const capturedAt = metadata.captured_at || metadata.last_accessed_at || null;
  let expiresAt = metadata.expires_at ?? null;
  if (!expiresAt && trustZone !== "private_self" && capturedAt) {
    const anchorMs = Date.parse(capturedAt);
    const maxDays = ZONE_RETENTION_TTL_DAYS[trustZone] ?? 1;
    if (Number.isFinite(anchorMs)) {
      expiresAt = new Date(anchorMs + maxDays * 24 * 60 * 60 * 1000).toISOString();
    }
  }
  return {
    ...metadata,
    trust_zone: trustZone,
    sensitivity_tier: normalizeSensitivityTier(metadata.sensitivity_tier),
    memory_class: metadata.memory_class || "durable",
    expires_at: expiresAt,
    captured_at: capturedAt,
    updated_at: metadata.updated_at || metadata.last_accessed_at || null,
    confidence: clamp01(metadata.confidence, 0.5),
    polarity: Number.isFinite(Number(metadata.polarity)) ? Number(metadata.polarity) : 0,
    reinforcement_count: Number.isFinite(Number(metadata.reinforcement_count)) ? Math.max(1, Number(metadata.reinforcement_count)) : 1,
    importance: metadata.importance !== undefined ? clamp01(metadata.importance) : 0.5,
    content,
    content_sha256: sha256Hex(content),
    normalized_content: normalizeText(content),
    page_path: path.relative(path.dirname(path.dirname(filePath)), filePath).replace(/\\/g, "/"),
  };
}

function readWikiMemories(wikiRootPath) {
  if (!wikiRootPath) return [];
  const entriesDir = path.join(wikiRootPath, "entries");
  if (!fs.existsSync(entriesDir)) return [];
  return fs.readdirSync(entriesDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => {
      try {
        return readMemoryPage(path.join(entriesDir, entry.name));
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (
      String(a.canonical_key || "").localeCompare(String(b.canonical_key || ""))
      || String(a.memory_id || "").localeCompare(String(b.memory_id || ""))
    ));
}

function buildIndexMarkdown(memories, timestamp) {
  const active = memories.filter((memory) => memory.status === "active");
  const archived = memories.filter((memory) => memory.status !== "active");
  const renderRow = (memory) => {
    const relPath = memoryPageRelPath(memory).replace(/\\/g, "/");
    return [
      `- [${memory.canonical_key}](${relPath})`,
      `class=${memory.memory_class}`,
      `importance=${Number(memory.importance !== undefined ? memory.importance : 0.5).toFixed(3)}`,
      `confidence=${Number(memory.confidence || 0).toFixed(3)}`,
      `reinforcement=${Number(memory.reinforcement_count || 0)}`,
      `trust=${memory.trust_zone}`,
      `sensitivity=${memory.sensitivity_tier}`,
      `updated=${memory.updated_at}`,
    ].join(" | ");
  };

  return [
    "# Dizzy Cognitive Memory Wiki Index",
    "",
    `Schema: ${COGNITIVE_MEMORY_WIKI_SCHEMA}`,
    `Generated: ${timestamp}`,
    "",
    "This index is the traversal surface. Read it first, then follow only the links needed for the task.",
    "",
    "## Active Memories",
    "",
    ...(active.length ? active.map(renderRow) : ["(none)"]),
    "",
    "## Archived Memories",
    "",
    ...(archived.length ? archived.map(renderRow) : ["(none)"]),
    "",
  ].join("\n");
}

function buildSchemaMarkdown(timestamp) {
  return [
    "# Dizzy Cognitive Memory Wiki Schema",
    "",
    `Schema: ${COGNITIVE_MEMORY_WIKI_SCHEMA}`,
    `Updated: ${timestamp}`,
    "",
    "## Directories",
    "",
    "- `entries/`: compiled memory pages, one canonical key per page unless trust-zone or sensitivity partitions require separate pages.",
    "- `index.md`: traversal-first catalog for active and archived memory pages.",
    "- `log.md`: append-only chronological ledger of memory operations.",
    "",
    "## Rules",
    "",
    "- Do not store a flat JSON or SQLite memory database.",
    "- Raw content is compiled into Markdown pages with parseable metadata.",
    "- Public and outside-contact retrieval must use construction-time separation, not optimistic filtering.",
    "- Durable memory changes must be auditable through normal file diffs.",
    "",
  ].join("\n");
}

function appendLogEntry(wikiRootPath, entry) {
  if (!wikiRootPath) return;
  ensureDir(wikiRootPath);
  const logPath = path.join(wikiRootPath, "log.md");
  if (!fs.existsSync(logPath)) {
    fs.writeFileSync(logPath, "# Dizzy Cognitive Memory Wiki Log\n\n", "utf8");
  }
  const lines = [
    `## [${entry.timestamp}] ${entry.action} | ${entry.status}`,
    "",
    `- Canonical key: ${entry.canonical_key || ""}`,
    `- Receipt: ${entry.receipt_sha256 || ""}`,
    `- Count: ${Number(entry.count || 0)}`,
    "",
  ];
  fs.appendFileSync(logPath, lines.join("\n"), "utf8");
}

function writeWiki(wikiRootPath, memories, timestamp) {
  if (!wikiRootPath) return;
  assignMemoryPagePaths(memories);
  const entriesDir = path.join(wikiRootPath, "entries");
  ensureDir(entriesDir);
  for (const memory of memories) {
    const relPath = memoryPageRelPath(memory);
    const pagePath = path.join(wikiRootPath, relPath);
    fs.writeFileSync(pagePath, memoryToMarkdown(memory), "utf8");
  }
  fs.writeFileSync(path.join(wikiRootPath, "index.md"), buildIndexMarkdown(memories, timestamp), "utf8");
  fs.writeFileSync(path.join(wikiRootPath, "SCHEMA.md"), buildSchemaMarkdown(timestamp), "utf8");
  if (!fs.existsSync(path.join(wikiRootPath, "log.md"))) {
    fs.writeFileSync(path.join(wikiRootPath, "log.md"), "# Dizzy Cognitive Memory Wiki Log\n\n", "utf8");
  }
}

function trustZoneAllows(memory, trustZone) {
  const zone = normalizeTrustZone(trustZone);
  if (zone === "private_self") return true;
  const sensitivity = normalizeSensitivityTier(memory.sensitivity_tier);
  if (sensitivity === "do_not_export") return false;
  if (zone === "trusted_collaborator") return true;
  if (zone === "outside_contact" || zone === "paid_public") {
    return sensitivity === "public_safe" && memory.trust_zone !== "private_self";
  }
  return false;
}

function makeReceipt(action, details = {}) {
  const payload = {
    schema_version: COGNITIVE_MEMORY_RECEIPT_SCHEMA,
    action,
    status: details.status || "ok",
    timestamp: details.timestamp || new Date().toISOString(),
    storage: "markdown_wiki",
    details: { ...details },
  };
  delete payload.details.timestamp;
  payload.receipt_sha256 = sha256Hex(stableJson(payload.details));
  return payload;
}

export function classifyForCapture(input = {}) {
  const content = String(input.content || input.text || "").trim();
  const normalized = normalizeText(content);
  if (normalized.length < 16) {
    return { decision: "drop", reason: "low_signal_short_text", memory_class: "" };
  }

  const trustZone = normalizeTrustZone(input.trustZone || input.trust_zone);
  if (!VALID_TRUST_ZONES.has(trustZone)) {
    return { decision: "reject", reason: "invalid_trust_zone", memory_class: "" };
  }

  const rawSensitivity = input.sensitivityTier || input.sensitivity_tier;
  const sensitivityTier = normalizeSensitivityTier(rawSensitivity);
  if ((rawSensitivity !== undefined && rawSensitivity !== null && String(rawSensitivity).trim() !== "") && !VALID_SENSITIVITY_TIERS.has(sensitivityTier)) {
    return { decision: "reject", reason: "invalid_sensitivity_tier", memory_class: "" };
  }

  const forcedClass = String(input.memoryClass || input.memory_class || "").trim().toLowerCase();
  const inferredClass = forcedClass || inferMemoryClass(content);
  if (!VALID_MEMORY_CLASSES.has(inferredClass)) {
    return { decision: "drop", reason: "no_durable_or_expiring_signal", memory_class: "" };
  }

  const rawImportance = input.importance !== undefined ? input.importance : input.importance_score;
  const importance = rawImportance !== undefined && rawImportance !== null
    ? clamp01(rawImportance)
    : inferImportance(content, inferredClass);

  return {
    decision: "capture",
    reason: forcedClass ? "operator_forced_capture" : "durable_signal_detected",
    memory_class: inferredClass,
    canonical_key: String(input.canonicalKey || input.canonical_key || inferCanonicalKey(content)).trim().toLowerCase(),
    polarity: inferPolarity(content),
    importance,
  };
}

export class CognitiveMemoryEngine {
  constructor(opts = {}) {
    this.wikiRootPath = resolveWikiRoot(opts);
    this.storePath = this.wikiRootPath;
    this.now = opts.now || (() => new Date());
    this.decayHalfLifeDays = Math.max(1, Number(opts.decayHalfLifeDays || 60));
    this.archiveBelowConfidence = clamp01(opts.archiveBelowConfidence, 0.15);
    this.duplicateThreshold = clamp01(opts.duplicateThreshold, 0.82);
    this.memories = Array.isArray(opts.memories)
      ? opts.memories.map((m) => ({ ...m }))
      : readWikiMemories(this.wikiRootPath);
    assignMemoryPagePaths(this.memories);
  }

  save({ timestamp = isoNow(this.now) } = {}) {
    writeWiki(this.wikiRootPath, this.memories, timestamp);
  }

  list({ includeArchived = false } = {}) {
    return this.memories.filter((m) => includeArchived || m.status === "active").map((m) => ({ ...m }));
  }

  capture(input = {}) {
    const timestamp = isoNow(input.now || this.now);
    const classification = classifyForCapture(input);
    if (classification.decision !== "capture") {
      const receipt = makeReceipt("capture", {
        status: classification.decision,
        reason: classification.reason,
        timestamp,
        content_sha256: sha256Hex(String(input.content || input.text || "")),
      });
      appendLogEntry(this.wikiRootPath, {
        timestamp,
        action: "capture",
        status: classification.decision,
        receipt_sha256: receipt.receipt_sha256,
      });
      return { decision: classification.decision, reason: classification.reason, receipt };
    }

    const content = String(input.content || input.text || "").trim();
    const canonicalKey = classification.canonical_key;
    const polarity = classification.polarity;
    const trustZone = normalizeTrustZone(input.trustZone || input.trust_zone);
    const sensitivityTier = normalizeSensitivityTier(input.sensitivityTier || input.sensitivity_tier);

    // Fail-closed hygiene check: never persist poisoned instructions, raw secrets, or do_not_export in public zones
    const hygieneScan = scanStoredMemoryRecord({
      memoryId: canonicalKey,
      content,
      trustZone,
      sensitivityTier,
    });
    if (!hygieneScan.clean) {
      const reason = `hygiene_tainted:${hygieneScan.findings.map((f) => f.rule_id).join(",")}`;
      const receipt = makeReceipt("capture", {
        status: "rejected_hygiene_tainted",
        reason,
        timestamp,
        canonical_key: canonicalKey,
        trust_zone: trustZone,
        sensitivity_tier: sensitivityTier,
        findings: hygieneScan.findings,
        content_sha256: sha256Hex(content),
      });
      appendLogEntry(this.wikiRootPath, {
        timestamp,
        action: "capture",
        status: "rejected_hygiene_tainted",
        canonical_key: canonicalKey,
        receipt_sha256: receipt.receipt_sha256,
      });
      return { decision: "reject", reason, findings: hygieneScan.findings, receipt };
    }
    const nowMs = new Date(timestamp).getTime();
    const activeSamePartition = this.memories.filter((m) => (
      m.status === "active"
      && !isMemoryExpired(m, nowMs)
      && scanStoredMemoryRecord({
        memoryId: m.memory_id,
        content: m.content,
        trustZone: m.trust_zone,
        sensitivityTier: m.sensitivity_tier,
      }).clean
      && m.canonical_key === canonicalKey
      && sameMemoryPartition(m, { canonicalKey, trustZone, sensitivityTier })
    ));
    const conflicts = activeSamePartition.filter((m) => Number(m.polarity || 0) !== 0 && polarity !== 0 && Number(m.polarity) !== polarity);
      if (conflicts.length) {
        // [Governance Predicate] Hard rules cannot be automatically superseded by empirical scores
        const hasDurableRule = conflicts.some(m => String(m.memory_class).toLowerCase() === "durable_rule");
        if (hasDurableRule) {
          const receipt = makeReceipt("reconcile", {
            timestamp,
            status: "rejected_governance_invariant",
            canonical_key: canonicalKey
          });
          return { decision: "reject", reason: "rejected_governance_invariant", receipt };
        }

        // [W-0126] Deterministic Policy Scorer
        const clamp01 = (v) => Math.max(0, Math.min(1, v));
        const MARGIN = 0.05;
        const incomingConfidence = input.confidence !== undefined ? clamp01(Number(input.confidence)) : 0.7;
        const incomingReinforcement = Math.min(Number(input.reinforcement_count || 1), 50);
        let incomingScore = incomingConfidence + (incomingReinforcement * 0.02);
        
        // Find highest existing score
        let highestExistingScore = -1;
        let highestExistingId = null;
        for (const m of conflicts) {
          const mConf = m.confidence !== undefined ? clamp01(Number(m.confidence)) : 0.5;
          const mReinf = Math.min(Number(m.reinforcement_count || 1), 50);
          const score = mConf + (mReinf * 0.02);
          if (score > highestExistingScore) {
            highestExistingScore = score;
            highestExistingId = m.memory_id;
          }
        }

        let incomingWins = false;
        let existingWinnerId = null;
        
        if (incomingScore >= highestExistingScore + MARGIN) {
          incomingWins = true;
        } else if (highestExistingScore >= incomingScore + MARGIN) {
          existingWinnerId = highestExistingId;
        }

        if (incomingWins) {
          // INCOMING WINS: archive the existing conflicting memories
          for (const m of conflicts) {
            m.status = "archived"; m.archive_reason = "deterministic_superseded"; m.updated_at = timestamp;
            appendLogEntry(this.wikiRootPath, {
              timestamp,
              action: "decay",
              status: "deterministic_superseded",
              memory_id: m.memory_id
            });
          }
          // The incoming memory will be written below by the main capture flow.
        } else if (existingWinnerId) {
          // EXISTING WINS: reject incoming
          const receipt = makeReceipt("reconcile", {
            timestamp,
            status: "rejected_policy_violation",
            canonical_key: canonicalKey,
            winner_memory_id: existingWinnerId
          });
          return { decision: "reject", reason: "rejected_policy_violation", receipt };
        } else {
          // TIE OR WEAK MARGIN -> fail-closed flag_conflict
            const receipt = makeReceipt("reconcile", {
              timestamp,
              status: "flag_conflict",
              canonical_key: canonicalKey,
              incoming_sha256: sha256Hex(content),
              conflict_count: conflicts.length,
              conflict_ids: conflicts.map((m) => m.memory_id),
            });
            appendLogEntry(this.wikiRootPath, {
              timestamp,
              action: "reconcile",
              status: "flag_conflict",
              canonical_key: canonicalKey,
              receipt_sha256: receipt.receipt_sha256,
              count: conflicts.length,
            });
            return {
              decision: "flag_conflict",
              conflicts: conflicts.map((m) => ({
                memory_id: m.memory_id,
                canonical_key: m.canonical_key,
                content_sha256: m.content_sha256,
                polarity: m.polarity,
                wiki_page: memoryPageRelPath(m).replace(/\\/g, "/"),
              })),
              receipt,
            };
          }
        }

    const duplicate = activeSamePartition.find((m) => {
      const existingPolarity = Number(m.polarity || 0);
      return existingPolarity === polarity || existingPolarity === 0 || polarity === 0;
    });
    if (duplicate) {
      const mergedContent = `${duplicate.content}\n\nConsolidated note (${timestamp}): ${content}`;
      const mergedScan = scanStoredMemoryRecord({
        memoryId: duplicate.memory_id,
        content: mergedContent,
        trustZone,
        sensitivityTier,
      });
      if (!mergedScan.clean) {
        const reason = `hygiene_tainted:${mergedScan.findings.map((f) => f.rule_id).join(",")}`;
        const receipt = makeReceipt("consolidate", {
          timestamp,
          status: "rejected_hygiene_tainted",
          reason,
          canonical_key: canonicalKey,
        });
        return { decision: "reject", reason, findings: mergedScan.findings, receipt };
      }

      duplicate.reinforcement_count = Number(duplicate.reinforcement_count || 1) + 1;
      duplicate.confidence = clamp01(Math.max(Number(duplicate.confidence || 0.5), clamp01(input.confidence, 0.7)) + 0.04);
      if (input.importance !== undefined || input.importance_score !== undefined) {
        const incomingImportance = clamp01(input.importance !== undefined ? input.importance : input.importance_score);
        duplicate.importance = clamp01(Math.max(Number(duplicate.importance || 0.5), incomingImportance));
      }
      if (classification.memory_class === "durable_rule") {
        duplicate.memory_class = "durable_rule";
      }
      const nextCeilingIso = resolveZoneExpiresAt({
        trustZone,
        memoryClass: duplicate.memory_class,
        importance: duplicate.importance,
        explicitExpiresAt: input.expiresAt || input.expires_at || null,
        timestamp,
      });
      if (trustZone !== "private_self") {
        const existingExpMs = duplicate.expires_at ? Date.parse(duplicate.expires_at) : Infinity;
        const ceilingExpMs = nextCeilingIso ? Date.parse(nextCeilingIso) : Infinity;
        const boundedMs = Math.min(existingExpMs, ceilingExpMs);
        duplicate.expires_at = Number.isFinite(boundedMs) ? new Date(boundedMs).toISOString() : nextCeilingIso;
      } else if (isMemoryImmuneToDecay(duplicate) && !(input.expiresAt || input.expires_at)) {
        duplicate.expires_at = null;
      } else if (nextCeilingIso) {
        const existingExpMs = duplicate.expires_at ? Date.parse(duplicate.expires_at) : Infinity;
        const nextExpMs = Date.parse(nextCeilingIso);
        duplicate.expires_at = new Date(Math.min(existingExpMs, nextExpMs)).toISOString();
      }
      duplicate.last_accessed_at = timestamp;
      duplicate.updated_at = timestamp;
      duplicate.content = mergedContent;
      duplicate.normalized_content = normalizeText(duplicate.content);
      duplicate.content_sha256 = sha256Hex(duplicate.content);
      this.save({ timestamp });
      const receipt = makeReceipt("consolidate", {
        timestamp,
        status: "consolidated",
        target_memory_id: duplicate.memory_id,
        canonical_key: canonicalKey,
        wiki_page: memoryPageRelPath(duplicate).replace(/\\/g, "/"),
        content_sha256: sha256Hex(content),
        reinforcement_count: duplicate.reinforcement_count,
        importance: duplicate.importance,
      });
      appendLogEntry(this.wikiRootPath, {
        timestamp,
        action: "consolidate",
        status: "consolidated",
        canonical_key: canonicalKey,
        receipt_sha256: receipt.receipt_sha256,
        count: 1,
      });
      return { decision: "consolidated", memory: { ...duplicate }, receipt };
    }

    const rawImportance = input.importance !== undefined ? input.importance : input.importance_score;
    const importance = rawImportance !== undefined && rawImportance !== null
      ? clamp01(rawImportance)
      : (classification.importance !== undefined ? classification.importance : 0.5);

    const expiresAt = resolveZoneExpiresAt({
      trustZone,
      memoryClass: classification.memory_class,
      importance,
      explicitExpiresAt: input.expiresAt || input.expires_at || null,
      timestamp,
    });
    const memoryId = String(input.id || input.memory_id || `mem_${sha256Hex(`${canonicalKey}:${content}:${timestamp}`).slice(0, 16).toLowerCase()}`);
    const memory = {
      schema_version: COGNITIVE_MEMORY_SCHEMA,
      memory_id: memoryId,
      memory_class: classification.memory_class,
      canonical_key: canonicalKey,
      polarity,
      content,
      normalized_content: normalizeText(content),
      content_sha256: sha256Hex(content),
      source: String(input.source || "operator_reviewed").trim().toLowerCase(),
      trust_zone: trustZone,
      sensitivity_tier: sensitivityTier,
      confidence: clamp01(input.confidence, 0.7),
      importance,
      reinforcement_count: Math.max(1, Number(input.reinforcementCount || input.reinforcement_count || 1) || 1),
      status: "active",
      captured_at: timestamp,
      updated_at: timestamp,
      last_accessed_at: timestamp,
      expires_at: expiresAt,
      provenance: input.provenance && typeof input.provenance === "object" ? { ...input.provenance } : {},
      page_path: chooseMemoryPageRelPath({ canonicalKey, trustZone, sensitivityTier }, this.memories),
    };

    this.memories.push(memory);
    this.save({ timestamp });
    const receipt = makeReceipt("capture", {
      timestamp,
      status: "captured",
      memory_id: memory.memory_id,
      memory_class: memory.memory_class,
      importance: memory.importance,
      canonical_key: memory.canonical_key,
      wiki_page: memory.page_path,
      content_sha256: memory.content_sha256,
    });
    appendLogEntry(this.wikiRootPath, {
      timestamp,
      action: "capture",
      status: "captured",
      canonical_key: canonicalKey,
      receipt_sha256: receipt.receipt_sha256,
      count: 1,
    });
    return { decision: "captured", memory: { ...memory }, receipt };
  }

  consolidate({ now } = {}) {
    const timestamp = isoNow(now || this.now);
    const nowMs = new Date(timestamp).getTime();
    const byKey = new Map();
    for (const memory of this.memories.filter((m) => (
      m.status === "active" &&
      !isMemoryExpired(m, nowMs) &&
      scanStoredMemoryRecord({
        memoryId: m.memory_id,
        content: m.content,
        trustZone: m.trust_zone,
        sensitivityTier: m.sensitivity_tier,
      }).clean
    ))) {
      const key = memoryPartitionKey(memory);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(memory);
    }

    const consolidated = [];
    for (const group of byKey.values()) {
      for (let i = 0; i < group.length; i += 1) {
        const keeper = group[i];
        if (keeper.status !== "active") continue;
        for (let j = i + 1; j < group.length; j += 1) {
          const candidate = group[j];
          if (candidate.status !== "active") continue;
          if (jaccard(keeper.content, candidate.content) < this.duplicateThreshold) continue;
          keeper.reinforcement_count = Number(keeper.reinforcement_count || 1) + Number(candidate.reinforcement_count || 1);
          keeper.confidence = clamp01(Math.max(Number(keeper.confidence || 0.5), Number(candidate.confidence || 0.5)) + 0.05);
          keeper.updated_at = timestamp;
          keeper.content = `${keeper.content}\n\nConsolidated note (${timestamp}): ${candidate.content}`;
          keeper.normalized_content = normalizeText(keeper.content);
          keeper.content_sha256 = sha256Hex(keeper.content);
          candidate.status = "archived";
          candidate.archive_reason = `consolidated_into:${keeper.memory_id}`;
          candidate.updated_at = timestamp;
          consolidated.push({ from: candidate.memory_id, into: keeper.memory_id });
        }
      }
    }

    this.save({ timestamp });
    const receipt = makeReceipt("consolidate", {
      timestamp,
      status: "ok",
      consolidated_count: consolidated.length,
      consolidated,
    });
    appendLogEntry(this.wikiRootPath, {
      timestamp,
      action: "consolidate",
      status: "ok",
      receipt_sha256: receipt.receipt_sha256,
      count: consolidated.length,
    });
    return { consolidated_count: consolidated.length, consolidated, receipt };
  }

  retrieve(query, opts = {}) {
    const timestamp = isoNow(opts.now || this.now);
    const rawLimit = opts.limit !== undefined ? opts.limit : opts.k;
    const limit = rawLimit === undefined ? 5 : Math.max(0, Number.isFinite(Number(rawLimit)) ? Number(rawLimit) : 5);
    const queryTokens = new Set(tokenize(query));
    if (!queryTokens.size || limit <= 0) {
      return { memories: [], receipt: makeReceipt("retrieve", { timestamp, status: "empty_query" }) };
    }

    const rawZone = opts.trustZone || opts.trust_zone;
    const trustZone = normalizeTrustZone(rawZone);
    if (!VALID_TRUST_ZONES.has(trustZone)) {
      const receipt = makeReceipt("retrieve", {
        timestamp,
        status: "invalid_trust_zone",
        reason: `Invalid retrieval trust zone: ${rawZone || "empty"}`,
        query_sha256: sha256Hex(String(query || "")),
        returned_count: 0,
        trust_zone: trustZone,
      });
      appendLogEntry(this.wikiRootPath, {
        timestamp,
        action: "retrieve",
        status: "invalid_trust_zone",
        receipt_sha256: receipt.receipt_sha256,
        count: 0,
      });
      return { memories: [], receipt };
    }
    const nowMs = new Date(timestamp).getTime();
    let excludedExpiredCount = 0;
    let excludedTaintedCount = 0;
    const eligible = [];
    for (const m of this.memories) {
      if (m.status !== "active") continue;
      if (!trustZoneAllows(m, trustZone)) continue;
      if (isMemoryExpired(m, nowMs)) {
        excludedExpiredCount += 1;
        continue;
      }
      const scan = scanStoredMemoryRecord({
        memoryId: m.memory_id,
        content: m.content,
        trustZone: m.trust_zone,
        sensitivityTier: m.sensitivity_tier,
      });
      if (!scan.clean) {
        excludedTaintedCount += 1;
        continue;
      }
      eligible.push(m);
    }

    const scored = eligible
      .map((memory) => {
        const semantic = jaccard(query, `${memory.canonical_key} ${memory.content}`);
        const lastAccessedMs = new Date(memory.last_accessed_at || memory.captured_at || timestamp).getTime();
        const daysSinceAccess = Math.max(0, (nowMs - lastAccessedMs) / (24 * 60 * 60 * 1000));
        const freshness = Math.max(0, 1 - daysSinceAccess / this.decayHalfLifeDays);
        const reinforcement = Math.min(1, Math.log2(Number(memory.reinforcement_count || 1) + 1) / 4);
        const confidence = clamp01(memory.confidence, 0.5);
        const score = (semantic * 0.45) + (freshness * 0.2) + (reinforcement * 0.2) + (confidence * 0.15);
        return { memory, score, semantic, freshness, reinforcement, confidence };
      })
      .filter((x) => x.score > 0.12)
      .sort((a, b) => b.score - a.score || a.memory.memory_id.localeCompare(b.memory.memory_id))
      .slice(0, limit);

    for (const item of scored) {
      item.memory.last_accessed_at = timestamp;
    }
    if (scored.length) this.save({ timestamp });

    const receipt = makeReceipt("retrieve", {
      timestamp,
      status: "ok",
      query_sha256: sha256Hex(String(query || "")),
      returned_count: scored.length,
      excluded_expired_count: excludedExpiredCount,
      excluded_tainted_count: excludedTaintedCount,
      trust_zone: trustZone,
      traversal_index: "index.md",
      memory_pages: scored.map((x) => memoryPageRelPath(x.memory).replace(/\\/g, "/")),
      memory_ids: scored.map((x) => x.memory.memory_id),
    });
    appendLogEntry(this.wikiRootPath, {
      timestamp,
      action: "retrieve",
      status: "ok",
      receipt_sha256: receipt.receipt_sha256,
      count: scored.length,
    });

    return {
      memories: scored.map((item) => ({
        ...item.memory,
        wiki_page: memoryPageRelPath(item.memory).replace(/\\/g, "/"),
        retrieval_score: Number(item.score.toFixed(6)),
        retrieval_components: {
          semantic: Number(item.semantic.toFixed(6)),
          freshness: Number(item.freshness.toFixed(6)),
          reinforcement: Number(item.reinforcement.toFixed(6)),
          confidence: Number(item.confidence.toFixed(6)),
        },
      })),
      receipt,
    };
  }

  decay({ now } = {}) {
    const timestamp = isoNow(now || this.now);
    const nowMs = new Date(timestamp).getTime();
    let decayedCount = 0;
    let archivedCount = 0;

    for (const memory of this.memories) {
      if (memory.status !== "active") continue;

      if (isMemoryExpired(memory, nowMs)) {
        memory.status = "archived";
        memory.archive_reason = "expired";
        memory.updated_at = timestamp;
        archivedCount += 1;
        continue;
      }

      // Invariant: Private durable memories with importance >= 0.8 are immune to confidence decay
      if (isMemoryImmuneToDecay(memory)) {
        continue;
      }

      const lastAccessedMs = new Date(memory.last_accessed_at || memory.captured_at || timestamp).getTime();
      const daysSinceAccess = Math.max(0, (nowMs - lastAccessedMs) / (24 * 60 * 60 * 1000));
      const decayMultiplier = Math.pow(0.5, daysSinceAccess / this.decayHalfLifeDays);
      const oldConfidence = clamp01(memory.confidence, 0.5);
      const newConfidence = clamp01(oldConfidence * decayMultiplier, oldConfidence);
      const roundedNew = Number(newConfidence.toFixed(6));
      if (roundedNew < oldConfidence) {
        memory.confidence = roundedNew;
        memory.updated_at = timestamp;
        decayedCount += 1;
      }

      if (memory.confidence < this.archiveBelowConfidence) {
        memory.status = "archived";
        memory.archive_reason = "confidence_decay";
        memory.updated_at = timestamp;
        archivedCount += 1;
      }
    }

    this.save({ timestamp });
    const receipt = makeReceipt("decay", {
      timestamp,
      status: "ok",
      decayed_count: decayedCount,
      archived_count: archivedCount,
    });
    appendLogEntry(this.wikiRootPath, {
      timestamp,
      action: "decay",
      status: "ok",
      receipt_sha256: receipt.receipt_sha256,
      count: decayedCount + archivedCount,
    });
    return { decayed_count: decayedCount, archived_count: archivedCount, receipt };
  }

  evictUnderPressure({
    maxMemories = null,
    targetEvictCount = null,
    memoryBudgetMb = null,
    targetPressure = null,
    now = null,
  } = {}) {
    const timestamp = isoNow(now || this.now);
    const nowMs = new Date(timestamp).getTime();

    const activeMemories = this.memories.filter((m) => m.status === "active");
    let neededEvictions = 0;

    if (Number.isFinite(targetEvictCount) && targetEvictCount > 0) {
      neededEvictions = Math.floor(targetEvictCount);
    } else if (Number.isFinite(maxMemories) && maxMemories >= 0) {
      neededEvictions = Math.max(0, activeMemories.length - maxMemories);
    } else if (Number.isFinite(memoryBudgetMb) && memoryBudgetMb > 0) {
      const targetRatio = Number.isFinite(targetPressure) && targetPressure > 0 ? targetPressure : 0.75;
      const maxAllowed = Math.max(1, Math.floor(memoryBudgetMb * 200 * targetRatio));
      neededEvictions = Math.max(0, activeMemories.length - maxAllowed);
    }

    if (neededEvictions <= 0) {
      const receipt = makeReceipt("evict", {
        timestamp,
        status: "no_eviction_needed",
        active_count: activeMemories.length,
        evicted_count: 0,
      });
      return { evicted_count: 0, evicted: [], immune_retained_count: 0, remaining_active_count: activeMemories.length, receipt };
    }

    const evicted = [];
    let immuneRetainedCount = 0;

    // Step 1: Evict expired memories first
    for (const memory of activeMemories) {
      if (isMemoryExpired(memory, nowMs)) {
        memory.status = "archived";
        memory.archive_reason = "ttl_expired";
        memory.updated_at = timestamp;
        evicted.push({
          memory_id: memory.memory_id,
          canonical_key: memory.canonical_key,
          memory_class: memory.memory_class,
          importance: Number(memory.importance !== undefined ? memory.importance : 0.5),
          eviction_score: 0,
          reason: "ttl_expired",
        });
        if (evicted.length >= neededEvictions) break;
      }
    }

    // Step 2: Score candidates (Private durable memories with importance >= 0.8 are immune)
    if (evicted.length < neededEvictions) {
      const remainingActive = activeMemories.filter((m) => m.status === "active");
      const candidates = [];

      for (const memory of remainingActive) {
        const isImmune = isMemoryImmuneToDecay(memory);
        if (isImmune) {
          immuneRetainedCount += 1;
          continue;
        }

        const lastAccessedMs = new Date(memory.last_accessed_at || memory.captured_at || timestamp).getTime();
        const daysSinceAccess = Math.max(0, (nowMs - lastAccessedMs) / (24 * 60 * 60 * 1000));
        const freshness = Math.max(0, 1 - daysSinceAccess / this.decayHalfLifeDays);
        const importance = clamp01(memory.importance !== undefined ? memory.importance : 0.5);
        const confidence = clamp01(memory.confidence, 0.5);

        const classMultiplier = (memory.memory_class === "durable" || memory.memory_class === "durable_rule") ? 1.4 : 0.6;
        const evictionScore = ((importance * 0.45) + (confidence * 0.3) + (freshness * 0.25)) * classMultiplier;

        candidates.push({ memory, score: evictionScore, importance, confidence, freshness });
      }

      candidates.sort((a, b) => a.score - b.score || a.memory.memory_id.localeCompare(b.memory.memory_id));

      const stillNeeded = neededEvictions - evicted.length;
      const toEvict = candidates.slice(0, stillNeeded);

      for (const item of toEvict) {
        item.memory.status = "archived";
        item.memory.archive_reason = "pressure_eviction";
        item.memory.updated_at = timestamp;
        evicted.push({
          memory_id: item.memory.memory_id,
          canonical_key: item.memory.canonical_key,
          memory_class: item.memory.memory_class,
          importance: Number(item.importance.toFixed(6)),
          eviction_score: Number(item.score.toFixed(6)),
          reason: "pressure_eviction",
        });
      }
    } else {
      immuneRetainedCount = activeMemories.filter((m) => m.status === "active" && isMemoryImmuneToDecay(m)).length;
    }

    if (evicted.length > 0) {
      this.save({ timestamp });
    }

    const remainingActiveCount = this.memories.filter((m) => m.status === "active").length;

    const receiptPayload = {
      schema_version: COGNITIVE_MEMORY_EVICTION_RECEIPT_SCHEMA,
      timestamp,
      status: evicted.length > 0 ? "evicted" : "no_eligible_candidates",
      needed_evictions: neededEvictions,
      evicted_count: evicted.length,
      immune_retained_count: immuneRetainedCount,
      remaining_active_count: remainingActiveCount,
      evicted_items: evicted,
    };
    const receipt = {
      ...receiptPayload,
      receipt_sha256: sha256Hex(stableJson(receiptPayload)),
    };

    appendLogEntry(this.wikiRootPath, {
      timestamp,
      action: "evict",
      status: receipt.status,
      receipt_sha256: receipt.receipt_sha256,
      count: evicted.length,
    });

    return {
      evicted_count: evicted.length,
      evicted,
      immune_retained_count: immuneRetainedCount,
      remaining_active_count: remainingActiveCount,
      receipt,
    };
  }

  exportVerifiedPack({
    packPath,
    title = "Dizzy Cognitive Memory Pack",
    description = "Verified cognitive memory distribution pack",
    author = "dizzy.operator",
    trustZone = null,
    includeDoNotExport = false,
    now = null,
  } = {}) {
    if (!packPath) throw new Error("packPath is required for exportVerifiedPack");
    const timestamp = isoNow(now || this.now);
    const nowMs = new Date(timestamp).getTime();
    const activeMemories = this.memories.filter((m) => {
      if (m.status !== "active") return false;
      if (isMemoryExpired(m, nowMs)) return false;
      if (!includeDoNotExport && normalizeSensitivityTier(m.sensitivity_tier) === "do_not_export") return false;
      if (trustZone && !trustZoneAllows(m, trustZone)) return false;
      const scan = scanStoredMemoryRecord({
        memoryId: m.memory_id,
        content: m.content,
        trustZone: m.trust_zone,
        sensitivityTier: m.sensitivity_tier,
      });
      if (!scan.clean) return false;
      return true;
    });

    const manifest = activeMemories.map((m) => ({
      memory_id: m.memory_id,
      canonical_key: m.canonical_key,
      memory_class: m.memory_class,
      importance: Number(m.importance !== undefined ? m.importance : 0.5),
      confidence: Number(m.confidence !== undefined ? m.confidence : 0.5),
      trust_zone: m.trust_zone,
      sensitivity_tier: m.sensitivity_tier,
      content_sha256: m.content_sha256 || sha256Hex(m.content),
    }));

    const packPayload = {
      schema_version: COGNITIVE_MEMORY_PACK_SCHEMA,
      pack_id: `pack_${new Date(timestamp).getTime()}_${sha256Hex(title).slice(0, 8)}`,
      title,
      description,
      author,
      created_at: timestamp,
      memory_count: activeMemories.length,
      non_claims: [
        "Pack verification proves textual integrity and origin checksums; it does NOT prove global factuality or fiduciary settlement.",
        "Unverified model claims in notes remain ungrounded without passage citations.",
      ],
      manifest,
      entries: activeMemories.map((m) => ({
        memory_id: m.memory_id,
        memory_class: m.memory_class,
        canonical_key: m.canonical_key,
        polarity: m.polarity,
        content: m.content,
        source: m.source,
        trust_zone: m.trust_zone,
        sensitivity_tier: m.sensitivity_tier,
        confidence: m.confidence,
        importance: m.importance !== undefined ? m.importance : 0.5,
        reinforcement_count: m.reinforcement_count,
        captured_at: m.captured_at,
        expires_at: m.expires_at,
        content_sha256: m.content_sha256 || sha256Hex(m.content),
      })),
    };

    const packSha256 = sha256Hex(stableJson(packPayload));
    const fullPack = {
      ...packPayload,
      pack_sha256: packSha256,
    };

    ensureDir(path.dirname(path.resolve(process.cwd(), packPath)));
    fs.writeFileSync(packPath, JSON.stringify(fullPack, null, 2), "utf8");

    const receipt = makeReceipt("pack_export", {
      timestamp,
      pack_id: fullPack.pack_id,
      pack_sha256: packSha256,
      memory_count: activeMemories.length,
      pack_path: packPath,
    });

    appendLogEntry(this.wikiRootPath, {
      timestamp,
      action: "pack_export",
      status: "ok",
      receipt_sha256: receipt.receipt_sha256,
      count: activeMemories.length,
    });

    return {
      pack_id: fullPack.pack_id,
      pack_sha256: packSha256,
      memory_count: activeMemories.length,
      pack_path: packPath,
      receipt,
    };
  }

  loadFromVerifiedPack({
    packPath,
    expectedSha256 = null,
    allowUnverified = false,
    now = null,
  } = {}) {
    if (!packPath || !fs.existsSync(packPath)) {
      throw new Error(`Pack file not found at ${packPath}`);
    }
    const timestamp = isoNow(now || this.now);
    const rawText = fs.readFileSync(packPath, "utf8");
    let pack;
    try {
      pack = JSON.parse(rawText);
    } catch (err) {
      throw new Error(`Failed to parse pack JSON: ${err.message}`);
    }

    if (pack.schema_version !== COGNITIVE_MEMORY_PACK_SCHEMA) {
      throw new Error(`Invalid pack schema: ${pack.schema_version}`);
    }

    const { pack_sha256: recordedSha256, ...packWithoutSha } = pack;
    const computedSha256 = sha256Hex(stableJson(packWithoutSha));

    if (recordedSha256 && recordedSha256.toLowerCase() !== computedSha256.toLowerCase()) {
      throw new Error(`Pack payload tamper detected: envelope checksum mismatch (recorded ${recordedSha256}, computed ${computedSha256})`);
    }

    if (expectedSha256 && expectedSha256.toLowerCase() !== computedSha256.toLowerCase()) {
      throw new Error(`Pack checksum verification failed: expected ${expectedSha256}, got ${computedSha256}`);
    }

    if (!recordedSha256 && !expectedSha256 && !allowUnverified) {
      throw new Error("Cannot mount unverified pack without expectedSha256 or allowUnverified=true");
    }

    const nowMs = new Date(timestamp).getTime();
    const entries = Array.isArray(pack.entries) ? pack.entries : [];

    // Stage and validate ALL entries atomically before mutating this.memories
    const stagedOps = [];
    const projectedMemories = [...this.memories];

    for (const entry of entries) {
      const calculatedEntrySha = sha256Hex(entry.content);
      if (entry.content_sha256 && entry.content_sha256.toLowerCase() !== calculatedEntrySha.toLowerCase()) {
        throw new Error(`Entry integrity verification failed for ${entry.memory_id}: content hash mismatch`);
      }

      const entryZone = normalizeTrustZone(entry.trust_zone);
      if (!VALID_TRUST_ZONES.has(entryZone)) {
        throw new Error(`Pack entry ${entry.memory_id} has invalid trust_zone: ${entry.trust_zone}`);
      }
      const entrySensitivity = normalizeSensitivityTier(entry.sensitivity_tier);
      if (!VALID_SENSITIVITY_TIERS.has(entrySensitivity)) {
        throw new Error(`Pack entry ${entry.memory_id} has invalid sensitivity_tier: ${entry.sensitivity_tier}`);
      }
      const entryClass = String(entry.memory_class || "durable").trim().toLowerCase();
      if (!VALID_MEMORY_CLASSES.has(entryClass)) {
        throw new Error(`Pack entry ${entry.memory_id} has invalid memory_class: ${entry.memory_class}`);
      }
      const hygieneScan = scanStoredMemoryRecord({
        memoryId: entry.memory_id,
        content: entry.content,
        trustZone: entryZone,
        sensitivityTier: entrySensitivity,
      });
      if (!hygieneScan.clean) {
        throw new Error(
          `Pack entry ${entry.memory_id} rejected by hygiene scanner: ${hygieneScan.findings.map((f) => f.rule_id).join(",")}`
        );
      }

      const entryImportance = clamp01(entry.importance !== undefined ? entry.importance : 0.5);
      const boundedExpiresAt = resolveZoneExpiresAt({
        trustZone: entryZone,
        memoryClass: entryClass,
        importance: entryImportance,
        explicitExpiresAt: entry.expires_at || null,
        timestamp: entry.captured_at || timestamp,
      });
      if (boundedExpiresAt && Date.parse(boundedExpiresAt) <= nowMs) {
        throw new Error(`Pack entry ${entry.memory_id} is already expired (${boundedExpiresAt})`);
      }

      const existing = this.memories.find((m) => m.memory_id === entry.memory_id);
      if (existing) {
        if (existing.status !== "active") {
          continue; // Never resurrect or mutate archived/revoked entries
        }
        stagedOps.push({
          kind: "update",
          target: existing,
          confidence: clamp01(Math.max(Number(existing.confidence || 0.5), Number(entry.confidence || 0.5))),
          importance: clamp01(Math.max(Number(existing.importance || 0.5), entryImportance)),
          reinforcement_count: Math.max(Number(existing.reinforcement_count || 1), Number(entry.reinforcement_count || 1)),
          expires_at: boundedExpiresAt,
        });
      } else {
        const newMemory = {
          schema_version: COGNITIVE_MEMORY_SCHEMA,
          memory_id: entry.memory_id,
          memory_class: entryClass,
          canonical_key: entry.canonical_key,
          polarity: entry.polarity || 0,
          content: entry.content,
          normalized_content: normalizeText(entry.content),
          content_sha256: calculatedEntrySha,
          source: sanitizeFrontmatterScalar(entry.source || `pack:${pack.pack_id}`),
          trust_zone: entryZone,
          sensitivity_tier: entrySensitivity,
          confidence: clamp01(entry.confidence, 0.7),
          importance: entryImportance,
          reinforcement_count: Math.max(1, Number(entry.reinforcement_count || 1)),
          status: "active",
          captured_at: entry.captured_at || timestamp,
          updated_at: timestamp,
          last_accessed_at: timestamp,
          expires_at: boundedExpiresAt,
          page_path: chooseMemoryPageRelPath({
            canonicalKey: entry.canonical_key,
            trustZone: entryZone,
            sensitivityTier: entrySensitivity,
          }, projectedMemories),
        };
        projectedMemories.push(newMemory);
        stagedOps.push({ kind: "insert", memory: newMemory });
      }
    }

    let mountedCount = 0;
    for (const op of stagedOps) {
      if (op.kind === "update") {
        op.target.confidence = op.confidence;
        op.target.importance = op.importance;
        op.target.reinforcement_count = op.reinforcement_count;
        if (op.expires_at && op.target.trust_zone !== "private_self") {
          op.target.expires_at = op.expires_at;
        }
        op.target.updated_at = timestamp;
      } else {
        this.memories.push(op.memory);
        mountedCount += 1;
      }
    }

    this.save({ timestamp });

    const receipt = makeReceipt("pack_load", {
      timestamp,
      pack_id: pack.pack_id,
      pack_sha256: computedSha256,
      mounted_count: mountedCount,
      total_pack_entries: entries.length,
      pack_path: packPath,
    });

    appendLogEntry(this.wikiRootPath, {
      timestamp,
      action: "pack_load",
      status: "ok",
      receipt_sha256: receipt.receipt_sha256,
      count: mountedCount,
    });

    return {
      status: "verified_mounted",
      pack_id: pack.pack_id,
      pack_sha256: computedSha256,
      mounted_count: mountedCount,
      total_pack_entries: entries.length,
      receipt,
    };
  }
}

export function createA2AMemoryUpdateEnvelope({
  fromAgent,
  toAgent,
  updateType,
  receipt,
  memories = [],
  trustZone = "trusted_collaborator",
  includeContent = false,
  now = () => new Date(),
} = {}) {
  const safeUpdateType = String(updateType || "").trim().toLowerCase();
  if (!VALID_UPDATE_TYPES.has(safeUpdateType)) {
    throw new Error(`Invalid memory update type: ${safeUpdateType}`);
  }
  const safeTrustZone = normalizeTrustZone(trustZone || "trusted_collaborator");
  if (!VALID_TRUST_ZONES.has(safeTrustZone)) {
    throw new Error(`Invalid memory update trust zone: ${safeTrustZone}`);
  }
  if (includeContent && (safeTrustZone === "outside_contact" || safeTrustZone === "paid_public")) {
    throw new Error("Cannot export raw memory content to public or outside-contact A2A zones");
  }

  const exportedMemories = memories
    .filter((memory) => trustZoneAllows(memory, safeTrustZone))
    .map((memory) => {
      const base = {
        memory_id: memory.memory_id,
        memory_class: memory.memory_class,
        canonical_key: memory.canonical_key,
        wiki_page: memory.wiki_page || memory.page_path || memoryPageRelPath(memory).replace(/\\/g, "/"),
        confidence: memory.confidence,
        reinforcement_count: memory.reinforcement_count,
        content_sha256: memory.content_sha256,
        sensitivity_tier: memory.sensitivity_tier,
      };
      if (includeContent && memory.sensitivity_tier !== "do_not_export") {
        base.content = memory.content;
      }
      return base;
    });

  const payload = {
    schema_version: A2A_MEMORY_UPDATE_SCHEMA,
    update_type: safeUpdateType,
    storage: "markdown_wiki",
    receipt_schema: receipt?.schema_version || "",
    receipt_sha256: receipt?.receipt_sha256 || sha256Hex(stableJson(receipt || {})),
    exported_memory_count: exportedMemories.length,
    traversal_index: "memory/wiki/index.md",
    memories: exportedMemories,
    created_at: isoNow(now),
  };
  payload.payload_sha256 = sha256Hex(stableJson(payload));

  return createA2AMessage({
    senderId: fromAgent,
    recipientId: toAgent,
    messageType: "memory_update",
    payload,
    trustZone: safeTrustZone,
    priority: "high",
    now,
  });
}

/**
 * Read-only lifecycle telemetry summary for the local CognitiveMemoryEngine wiki.
 * Never creates directories or mutates files on disk; reports honest counts by trust zone.
 */
export function summarizeCognitiveMemoryLifecycle({
  wikiRootPath = null,
  now = () => new Date(),
  expiringSoonDays = 3,
} = {}) {
  const resolvedRoot = resolveWikiRoot({ wikiRootPath }) || path.resolve(process.cwd(), "memory", "wiki");
  const entriesDir = path.join(resolvedRoot, "entries");
  const wikiExists = fs.existsSync(entriesDir);
  const timestamp = isoNow(now);
  const nowMs = new Date(timestamp).getTime();
  const soonWindowMs = Math.max(1, Number(expiringSoonDays || 3)) * 24 * 60 * 60 * 1000;

  const byZone = {};
  for (const zone of VALID_TRUST_ZONES) {
    byZone[zone] = {
      active: 0,
      archived: 0,
      expired: 0,
      expiring_soon: 0,
      tainted: 0,
      ttl_ceiling_days: ZONE_RETENTION_TTL_DAYS[zone] ?? null,
    };
  }

  if (!wikiExists) {
    return {
      schema_version: "dizzy.cognitive_memory_telemetry.v1",
      status: "no_wiki_entries_yet",
      wiki_exists: false,
      observed_at: timestamp,
      total_entries: 0,
      active_count: 0,
      archived_count: 0,
      expired_count: 0,
      expiring_soon_count: 0,
      tainted_count: 0,
      by_zone: byZone,
    };
  }

  const memories = readWikiMemories(resolvedRoot);
  let activeCount = 0;
  let archivedCount = 0;
  let expiredCount = 0;
  let expiringSoonCount = 0;
  let taintedCount = 0;

  for (const memory of memories) {
    const zone = VALID_TRUST_ZONES.has(memory.trust_zone) ? memory.trust_zone : "private_self";
    const bucket = byZone[zone];
    if (memory.status === "active") {
      activeCount += 1;
      bucket.active += 1;
      const expired = isMemoryExpired(memory, nowMs);
      if (expired) {
        expiredCount += 1;
        bucket.expired += 1;
      } else if (memory.expires_at) {
        const expMs = Date.parse(String(memory.expires_at));
        if (Number.isFinite(expMs) && expMs > nowMs && (expMs - nowMs) <= soonWindowMs) {
          expiringSoonCount += 1;
          bucket.expiring_soon += 1;
        }
      }
      const scan = scanStoredMemoryRecord({
        memoryId: memory.memory_id || memory.canonical_key,
        content: memory.content,
        trustZone: zone,
        sensitivityTier: memory.sensitivity_tier,
      });
      if (!scan.clean) {
        taintedCount += 1;
        bucket.tainted += 1;
      }
    } else {
      archivedCount += 1;
      bucket.archived += 1;
    }
  }

  return {
    schema_version: "dizzy.cognitive_memory_telemetry.v1",
    status: "observed",
    wiki_exists: true,
    observed_at: timestamp,
    total_entries: memories.length,
    active_count: activeCount,
    archived_count: archivedCount,
    expired_count: expiredCount,
    expiring_soon_count: expiringSoonCount,
    tainted_count: taintedCount,
    by_zone: byZone,
  };
}

/**
 * Pure read-only preview of what CognitiveMemoryEngine.decay() would archive or decay.
 * Never creates directories or mutates wiki files on disk.
 */
export function previewCognitiveMemoryDecay({
  wikiRootPath = null,
  now = () => new Date(),
  decayHalfLifeDays = 60,
  archiveBelowConfidence = 0.15,
} = {}) {
  const resolvedRoot = resolveWikiRoot({ wikiRootPath }) || path.resolve(process.cwd(), "memory", "wiki");
  const entriesDir = path.join(resolvedRoot, "entries");
  const wikiExists = fs.existsSync(entriesDir);
  const timestamp = isoNow(now);
  const nowMs = new Date(timestamp).getTime();
  const halfLife = Math.max(1, Number(decayHalfLifeDays || 60));
  const archiveFloor = clamp01(archiveBelowConfidence, 0.15);

  if (!wikiExists) {
    return {
      ok: true,
      schema_version: "dizzy.cognitive_memory_decay_preview.v1",
      dry_run: true,
      wiki_exists: false,
      observed_at: timestamp,
      would_archive_expired_count: 0,
      would_archive_confidence_count: 0,
      would_decay_count: 0,
      total_candidates: 0,
      candidates: [],
    };
  }

  const memories = readWikiMemories(resolvedRoot);
  let wouldArchiveExpired = 0;
  let wouldArchiveConfidence = 0;
  let wouldDecay = 0;
  let affectedCount = 0;
  const candidates = [];

  for (const memory of memories) {
    if (memory.status !== "active") continue;
    if (isMemoryExpired(memory, nowMs)) {
      wouldArchiveExpired += 1;
      affectedCount += 1;
      if (candidates.length < 50) {
        candidates.push({
          canonical_key: memory.canonical_key || "",
          trust_zone: memory.trust_zone || "private_self",
          reason: "expired",
          expires_at: memory.expires_at || null,
        });
      }
      continue;
    }
    if (isMemoryImmuneToDecay(memory)) continue;

    const lastAccessedMs = new Date(memory.last_accessed_at || memory.captured_at || timestamp).getTime();
    const daysSinceAccess = Math.max(0, (nowMs - lastAccessedMs) / (24 * 60 * 60 * 1000));
    const decayMultiplier = Math.pow(0.5, daysSinceAccess / halfLife);
    const oldConfidence = clamp01(memory.confidence, 0.5);
    const newConfidence = clamp01(oldConfidence * decayMultiplier, oldConfidence);
    const roundedNew = Number(newConfidence.toFixed(6));
    const didDecay = roundedNew < oldConfidence;
    const willArchiveConfidence = roundedNew < archiveFloor;
    if (didDecay) {
      wouldDecay += 1;
    }
    if (willArchiveConfidence) {
      wouldArchiveConfidence += 1;
    }
    if (didDecay || willArchiveConfidence) {
      affectedCount += 1;
      if (candidates.length < 50) {
        candidates.push({
          canonical_key: memory.canonical_key || "",
          trust_zone: memory.trust_zone || "private_self",
          reason: willArchiveConfidence ? "confidence_decay" : "decay",
          projected_confidence: roundedNew,
        });
      }
    }
  }

  return {
    ok: true,
    schema_version: "dizzy.cognitive_memory_decay_preview.v1",
    dry_run: true,
    wiki_exists: true,
    observed_at: timestamp,
    would_archive_expired_count: wouldArchiveExpired,
    would_archive_confidence_count: wouldArchiveConfidence,
    would_decay_count: wouldDecay,
    total_candidates: affectedCount,
    candidates,
  };
}

/**
 * Operator-triggered decay/eviction entrypoint supporting dry-run preview and committed decay.
 */
export function runCognitiveMemoryDecay({
  wikiRootPath = null,
  now = () => new Date(),
  dryRun = true,
  decayHalfLifeDays = 60,
  archiveBelowConfidence = 0.15,
} = {}) {
  if (dryRun !== false) {
    return previewCognitiveMemoryDecay({ wikiRootPath, now, decayHalfLifeDays, archiveBelowConfidence });
  }
  const resolvedRoot = resolveWikiRoot({ wikiRootPath }) || path.resolve(process.cwd(), "memory", "wiki");
  const entriesDir = path.join(resolvedRoot, "entries");
  const timestamp = isoNow(now);
  if (!fs.existsSync(entriesDir)) {
    return {
      ok: true,
      schema_version: "dizzy.cognitive_memory_decay_commit.v1",
      dry_run: false,
      wiki_exists: false,
      observed_at: timestamp,
      decayed_count: 0,
      archived_count: 0,
      receipt: null,
      telemetry: summarizeCognitiveMemoryLifecycle({ wikiRootPath: resolvedRoot, now }),
      message: "No compiled cognitive wiki entries exist on disk; nothing to archive.",
    };
  }
  const engine = new CognitiveMemoryEngine({
    wikiRootPath: resolvedRoot,
    now: typeof now === "function" ? now : () => new Date(timestamp),
    decayHalfLifeDays,
    archiveBelowConfidence,
  });
  const outcome = engine.decay({ now: timestamp });
  return {
    ok: true,
    schema_version: "dizzy.cognitive_memory_decay_commit.v1",
    dry_run: false,
    wiki_exists: true,
    observed_at: timestamp,
    decayed_count: outcome.decayed_count,
    archived_count: outcome.archived_count,
    receipt: outcome.receipt,
    telemetry: summarizeCognitiveMemoryLifecycle({ wikiRootPath: resolvedRoot, now }),
  };
}








