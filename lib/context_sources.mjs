import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { scanStoredMemoryRecord, ZONE_MAX_AGE_DAYS } from "./memory_hygiene_scanner.mjs";

const FALLBACK_ZONE_TTL_DAYS = Object.freeze({
  private_self: ZONE_MAX_AGE_DAYS.private_self,
  trusted_collaborator: ZONE_MAX_AGE_DAYS.trusted_collaborator,
  outside_contact: 1,
  paid_public: 7,
});

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str ?? ""), "utf8").digest("hex");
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

function resolveStrictNowDate(now) {
  const raw = typeof now === "function" ? now() : now;
  const dt = raw instanceof Date ? raw : (raw !== null && raw !== undefined ? new Date(raw) : new Date());
  if (!Number.isFinite(dt.getTime())) {
    throw new Error("Invalid 'now' timestamp supplied to createSourceSnapshot");
  }
  return dt;
}

function extractContentSectionWithLines(markdown, bodyOffsetLines) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const startBodyIdx = Math.max(0, bodyOffsetLines);
  let contentHeadingIdx = -1;
  for (let i = startBodyIdx; i < lines.length; i += 1) {
    if (/^##\s+Content\s*$/i.test(lines[i])) {
      contentHeadingIdx = i;
      break;
    }
  }

  let sliceStart = contentHeadingIdx >= 0 ? contentHeadingIdx + 1 : startBodyIdx;
  let sliceEnd = lines.length - 1;
  if (contentHeadingIdx >= 0) {
    for (let i = sliceStart; i < lines.length; i += 1) {
      if (/^##\s+Traversal Links\s*$/i.test(lines[i])) {
        sliceEnd = i - 1;
        break;
      }
    }
  }

  while (sliceStart <= sliceEnd && lines[sliceStart].trim() === "") sliceStart += 1;
  while (sliceEnd >= sliceStart && lines[sliceEnd].trim() === "") sliceEnd -= 1;

  if (sliceStart > sliceEnd) {
    return { content: "", lineRange: [startBodyIdx + 1, startBodyIdx + 1] };
  }
  const content = lines.slice(sliceStart, sliceEnd + 1).join("\n").trim();
  return {
    content,
    lineRange: [sliceStart + 1, sliceEnd + 1],
  };
}

export function createSourceSnapshot(wikiRootPath, { now = null } = {}) {
  const records = [];
  const asOfDate = resolveStrictNowDate(now);
  const asOfIso = asOfDate.toISOString();
  const nowMs = asOfDate.getTime();

  if (!wikiRootPath) return { snapshot_id: "empty", as_of: asOfIso, records: [] };

  const entriesDir = path.join(wikiRootPath, "entries");
  if (fs.existsSync(entriesDir)) {
    const files = fs.readdirSync(entriesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const file of files) {
      const filePath = path.join(entriesDir, file.name);
      const markdown = fs.readFileSync(filePath, "utf8");

      const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;
      const match = markdown.match(frontmatterRegex);
      if (!match) continue; // Skip malformed

      const fmLines = match[1].split(/\r?\n/);
      const bodyOffsetLines = fmLines.length + 2; // opening + closing ---
      const metadata = {};
      for (const line of fmLines) {
        const colonIdx = line.indexOf(":");
        if (colonIdx > -1) {
          const key = line.slice(0, colonIdx).trim();
          const val = unquoteYamlScalar(line.slice(colonIdx + 1));
          metadata[key] = val;
        }
      }

      const { content, lineRange } = extractContentSectionWithLines(markdown, bodyOffsetLines);
      const relFilePath = path.relative(process.cwd(), filePath).replace(/\\/g, "/");
      const trustZone = String(metadata.trust_zone || "private_self").trim().toLowerCase();
      const sensitivityTier = String(metadata.sensitivity_tier || "normal").trim().toLowerCase();
      let rawExpiresAt = metadata.expires_at && metadata.expires_at !== "null" ? metadata.expires_at : null;
      if (!rawExpiresAt && trustZone !== "private_self") {
        const anchorStr = metadata.captured_at || metadata.last_accessed_at || null;
        const anchorMs = anchorStr ? Date.parse(anchorStr) : NaN;
        const ttlDays = FALLBACK_ZONE_TTL_DAYS[trustZone] ?? 1;
        if (Number.isFinite(anchorMs)) {
          rawExpiresAt = new Date(anchorMs + ttlDays * 24 * 60 * 60 * 1000).toISOString();
        }
      }
      const expMs = rawExpiresAt ? Date.parse(rawExpiresAt) : NaN;
      const isExpired = Number.isFinite(expMs) && expMs <= nowMs;
      const rawStatus = String(metadata.status || "active").trim().toLowerCase();
      const effectiveStatus = (rawStatus === "archived" || rawStatus === "revoked")
        ? rawStatus
        : (isExpired ? "expired" : rawStatus);

      const id = metadata.memory_id || file.name;
      const hygieneScan = scanStoredMemoryRecord({
        memoryId: id,
        content,
        trustZone,
        sensitivityTier,
      });
      const chunkSha256 = sha256Hex(content);
      const chunkId = `${relFilePath}#L${lineRange[0]}-${lineRange[1]}`;

      records.push({
        id,
        kind: "cognitive_memory",
        file_path: relFilePath,
        chunk_id: chunkId,
        line_range: lineRange,
        chunk_sha256: chunkSha256,
        content,
        full_document: markdown,
        source_sha256: chunkSha256,
        trust_zone: trustZone,
        sensitivity_tier: sensitivityTier,
        memory_class: metadata.memory_class || "durable",
        expires_at: rawExpiresAt,
        status: effectiveStatus,
        hygiene_clean: hygieneScan.clean,
        hygiene_findings: hygieneScan.findings,
        is_mandatory: String(metadata.memory_class || "").toLowerCase() === "durable_rule",
      });
    }
  }

  return {
    snapshot_id: `snap_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    as_of: asOfIso,
    records,
  };
}
