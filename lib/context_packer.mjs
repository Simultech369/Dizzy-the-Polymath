/**
 * Deterministic 3-Slot Context Packer
 *
 * Enforces structured prompt packing across three distinct slots:
 * 1. MUST_INCLUDE: Canonical constitutional kernel & governing policy
 * 2. OPTIONAL_EVIDENCE: Scoped memory & trajectory context fitted to byte budget
 * 3. FORBIDDEN: Out-of-zone, sensitive, or untrusted artifacts excluded with receipt
 *
 * Schema: dizzy.context_packer.v1
 * Authority: Deterministic machine-enforced prompt budgeting and boundary isolation
 */

import crypto from "node:crypto";

export const CONTEXT_PACKER_SCHEMA = "dizzy.context_packer.v1";

export const DEFAULT_ZONE_BUDGETS = Object.freeze({
  private_self: 32768,        // 32 KB
  trusted_collaborator: 24576, // 24 KB
  outside_contact: 12288,      // 12 KB
  paid_public: 8192            // 8 KB (strict minimization)
});

export const VALID_TRUST_ZONES = new Set([
  "private_self",
  "trusted_collaborator",
  "outside_contact",
  "paid_public",
]);

export class ContextPacker {
  constructor(options = {}) {
    this.defaultMaxBudget = options.defaultMaxBudget || 24576;
    this.zoneBudgets = { ...DEFAULT_ZONE_BUDGETS, ...(options.zoneBudgets || {}) };
  }

  getBudgetForZone(trustZone) {
    return this.zoneBudgets[trustZone] || this.defaultMaxBudget;
  }

  isArtifactAllowedInZone(artifact, trustZone) {
    const zone = String(trustZone || "").trim().toLowerCase();
    if (!VALID_TRUST_ZONES.has(zone)) return false;
    const sensitivity = String(artifact?.sensitivity_tier || "private_self").trim().toLowerCase();
    const originZone = artifact?.trust_zone ? String(artifact.trust_zone).trim().toLowerCase() : "";

    if (zone === "private_self") {
      return true;
    }
    if (sensitivity === "do_not_export") {
      return false;
    }
    if (zone === "paid_public" || zone === "outside_contact") {
      if (originZone === "private_self") return false;
      return sensitivity === "public_safe";
    }
    if (zone === "trusted_collaborator") {
      return sensitivity !== "private_only" && sensitivity !== "local_only_required";
    }
    return false;
  }

  packContext(inputs = {}) {
    const trustZone = inputs.trust_zone || "private_self";
    if (!VALID_TRUST_ZONES.has(String(trustZone).trim().toLowerCase())) {
      throw new Error(`Invalid trust_zone '${trustZone}'`);
    }
    const budgetLimit = inputs.max_byte_budget || this.getBudgetForZone(trustZone);
    const mustInclude = inputs.must_include || [];
    const candidateEvidence = inputs.candidate_evidence || [];

    const packedSlots = {
      must_include: [],
      optional_evidence: [],
      forbidden: []
    };

    let currentBytes = 0;

    const HEADER_1 = "=== [SLOT 1: CANONICAL GOVERNANCE & DOCTRINE (MUST_INCLUDE)] ===";
    const HEADER_2 = "\n=== [SLOT 2: VERIFIED CONTEXT EVIDENCE (OPTIONAL_EVIDENCE)] ===";

    // 1. Filter & pack MUST_INCLUDE slot (defense-in-depth zone check whenever metadata is present)
    const allowedMustInclude = [];
    for (const item of mustInclude) {
      const hasZoneMeta = Boolean(item?.sensitivity_tier || item?.trust_zone);
      if (hasZoneMeta && !this.isArtifactAllowedInZone(item, trustZone)) {
        packedSlots.forbidden.push({
          id: item.id || "forbidden_must_include",
          reason: `MUST_INCLUDE artifact '${item.id || "unknown"}' (sensitivity '${item.sensitivity_tier || "unspecified"}', origin '${item.trust_zone || "unspecified"}') forbidden in trust zone '${trustZone}'`,
          bytes: Buffer.byteLength(String(item.content || ""), "utf8"),
        });
        continue;
      }
      allowedMustInclude.push(item);
    }

    if (allowedMustInclude.length > 0) {
      currentBytes += Buffer.byteLength(HEADER_1, "utf8");
    }

    for (let i = 0; i < allowedMustInclude.length; i++) {
      const item = allowedMustInclude[i];
      const content = String(item.content || "");
      const prefix = i > 0 ? "\n\n" : "\n";
      const formattedContent = `${prefix}${content}`;
      const itemBytes = Buffer.byteLength(formattedContent, "utf8");
      
      packedSlots.must_include.push({
        id: item.id || "must_include_item",
        role: item.role || "doctrine",
        bytes: itemBytes,
        content: formattedContent
      });
      currentBytes += itemBytes;
    }

    if (currentBytes > budgetLimit) {
      throw new Error(`MUST_INCLUDE slots (${currentBytes} bytes) exceeded total budget limit (${budgetLimit} bytes)`);
    }

    // 2. Classify and pack OPTIONAL_EVIDENCE vs FORBIDDEN
    let optionalIncludedCount = 0;
    let optionalOmittedBudgetCount = 0;
    let hasAddedHeader2 = false;

    // Sort evidence by priority/weight descending
    const sortedEvidence = [...candidateEvidence].sort((a, b) => (b.priority || 0) - (a.priority || 0));

    for (const item of sortedEvidence) {
      const content = String(item.content || "");
      
      // Check trust-zone boundary
      if (!this.isArtifactAllowedInZone(item, trustZone)) {
        packedSlots.forbidden.push({
          id: item.id || "forbidden_item",
          reason: `Artifact sensitivity '${item.sensitivity_tier}' forbidden in trust zone '${trustZone}'`,
          bytes: Buffer.byteLength(content, "utf8")
        });
        continue;
      }

      // Format with source attribution
      const sourceHeader = `\n\n--- [Source: ${item.id || "evidence_item"}] ---\n`;
      const formattedContent = `${sourceHeader}${content}`;
      const itemBytes = Buffer.byteLength(formattedContent, "utf8");

      let header2Bytes = 0;
      if (!hasAddedHeader2) {
         header2Bytes = Buffer.byteLength(HEADER_2, "utf8");
      }

      // Check byte budget fit
      if (currentBytes + header2Bytes + itemBytes <= budgetLimit) {
        if (!hasAddedHeader2) {
           currentBytes += header2Bytes;
           hasAddedHeader2 = true;
        }
        packedSlots.optional_evidence.push({
          id: item.id || "evidence_item",
          source: item.source || "memory",
          priority: item.priority || 0,
          bytes: itemBytes,
          content: formattedContent
        });
        currentBytes += itemBytes;
        optionalIncludedCount++;
      } else {
        optionalOmittedBudgetCount++;
      }
    }

    // Compose final unified packed text
    const sections = [];
    if (packedSlots.must_include.length > 0) {
      sections.push(HEADER_1);
      sections.push(...packedSlots.must_include.map(m => m.content));
    }
    if (packedSlots.optional_evidence.length > 0) {
      sections.push(HEADER_2);
      sections.push(...packedSlots.optional_evidence.map(e => e.content));
    }

    const composedText = sections.join("");
    const digest = crypto.createHash("sha256").update(composedText, "utf8").digest("hex");

    const receipt = {
      schema: CONTEXT_PACKER_SCHEMA,
      timestamp: Math.floor(Date.now() / 1000),
      trust_zone: trustZone,
      byte_budget_limit: budgetLimit,
      packed_bytes_total: currentBytes,
      available_headroom_bytes: budgetLimit - currentBytes,
      must_include_count: packedSlots.must_include.length,
      optional_included_count: optionalIncludedCount,
      optional_omitted_budget_count: optionalOmittedBudgetCount,
      forbidden_excluded_count: packedSlots.forbidden.length,
      forbidden_records: packedSlots.forbidden,
      must_include_ids: packedSlots.must_include.map(m => m.id),
      optional_included_ids: packedSlots.optional_evidence.map(e => e.id),
      composed_payload_sha256: digest
    };

    return {
      packed_text: composedText,
      receipt
    };
  }
}
