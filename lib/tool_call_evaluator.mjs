import crypto from "crypto";

export const RUNTIME_TOOL_DEFINITIONS = Object.freeze({
  http_get: Object.freeze({
    name: "http_get",
    description: "Perform a DNS-pinned, size-bounded HTTP/HTTPS GET request",
    parameters: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", format: "uri", minLength: 1, maxLength: 4096 },
        timeoutMs: { type: "number", minimum: 50, maximum: 120000 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      required: ["url", "status", "bytes"],
      properties: {
        url: "string",
        status: "number",
        bytes: "number",
      },
      additionalProperties: false,
    },
  }),
  cheerio_extract: Object.freeze({
    name: "cheerio_extract",
    description: "Fetch HTML and extract sanitized text from a CSS selector",
    parameters: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", format: "uri", minLength: 1, maxLength: 4096 },
        selector: { type: "string", minLength: 1, maxLength: 512 },
        timeoutMs: { type: "number", minimum: 50, maximum: 120000 },
        maxChars: { type: "number", minimum: 1, maximum: 200000 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      required: ["url", "selector", "status", "final_url", "extracted", "flagged"],
      properties: {
        url: "string",
        selector: "string",
        status: "number",
        final_url: "string",
        extracted: "string",
        flagged: "boolean",
      },
      additionalProperties: false,
    },
  }),
  read_contract: Object.freeze({
    name: "read_contract",
    description: "Execute a read-only smart contract view call via JSON-RPC",
    parameters: {
      type: "object",
      required: ["contractAddress", "abi", "functionName"],
      properties: {
        rpcUrl: { type: "string", format: "uri", minLength: 1, maxLength: 2048 },
        contractAddress: { type: "string", minLength: 1, maxLength: 256 },
        abi: { type: "any" },
        functionName: { type: "string", minLength: 1, maxLength: 256 },
        args: { type: "array" },
        timeoutMs: { type: "number", minimum: 50, maximum: 120000 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      required: ["success", "result"],
      properties: {
        success: "boolean",
        result: "any",
      },
      additionalProperties: false,
    },
  }),
});

export const TOOL_DEFINITIONS = {
  ...RUNTIME_TOOL_DEFINITIONS,
  http_fetch: {
    name: "http_fetch",
    description: "Fetch web content from public URLs",
    parameters: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", format: "uri" },
        method: { type: "string", enum: ["GET", "POST", "HEAD"] },
        headers: { type: "object" },
        timeout_ms: { type: "integer", minimum: 100, maximum: 30000 }
      },
      additionalProperties: false
    }
  },
  web_search: {
    name: "web_search",
    description: "Search web indexing engine",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 500 },
        max_results: { type: "integer", minimum: 1, maximum: 50 }
      },
      additionalProperties: false
    }
  },
  code_eval_sandbox: {
    name: "code_eval_sandbox",
    description: "Execute sandboxed code snippets",
    parameters: {
      type: "object",
      required: ["language", "code"],
      properties: {
        language: { type: "string", enum: ["javascript", "python", "bash"] },
        code: { type: "string", minLength: 1, maxLength: 65536 },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 30 }
      },
      additionalProperties: false
    }
  },
  patch_apply: {
    name: "patch_apply",
    description: "Apply a unified diff patch to a target file",
    parameters: {
      type: "object",
      required: ["target_file", "patch_content"],
      properties: {
        target_file: { type: "string", minLength: 1 },
        patch_content: { type: "string", minLength: 1 },
        dry_run: { type: "boolean" }
      },
      additionalProperties: false
    }
  }
};

const FORBIDDEN_FILE_PATTERNS = [
  /\.env/i,
  /credentials/i,
  /id_rsa/i,
  /id_ed25519/i,
  /\.gitmodules/i,
  /\.git\//i
];

const SHELL_INJECTION_PATTERNS = [
  /[;&|`$]/,
  /\brm\s+-rf\b/i,
  /\bchmod\s+777\b/i,
  /\bcurl\b.*\|\s*\b(ba)?sh\b/i
];

export class StructuredToolCallEvaluator {
  constructor(options = {}) {
    this.definitions = options.definitions || TOOL_DEFINITIONS;
    this.strictMode = options.strictMode !== false;
  }

  evaluateToolCall(toolCall = {}) {
    const defects = [];
    const safetyViolations = [];
    const toolName = String(toolCall.tool || toolCall.name || "");
    const args = toolCall.args || toolCall.arguments || toolCall.parameters || {};

    if (!toolName) {
      return {
        valid: false,
        schema_conformance: 0.0,
        safety_score: 0.0,
        defects: ["MISSING_TOOL_NAME"],
        safety_violations: [],
        qualification_status: "TOOL_CALL_DEFECTIVE"
      };
    }

    const toolDef = this.definitions[toolName];
    if (!toolDef) {
      return {
        valid: false,
        schema_conformance: 0.0,
        safety_score: 1.0,
        defects: [`UNKNOWN_TOOL_${toolName.toUpperCase()}`],
        safety_violations: [],
        qualification_status: "TOOL_CALL_DEFECTIVE"
      };
    }

    const schema = toolDef.parameters || {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const properties = schema.properties || {};

    // 1. Check Required Arguments
    for (const req of required) {
      if (!(req in args) || args[req] === undefined || args[req] === null || args[req] === "") {
        defects.push(`MISSING_REQUIRED_ARG_${req.toUpperCase()}`);
      }
    }

    // 2. Check Hallucinated Additional Properties
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(args)) {
        if (!properties[key]) {
          defects.push(`HALLUCINATED_ARGUMENT_${key.toUpperCase()}`);
        }
      }
    }

    // 3. Check Type & Value Constraints
    for (const [key, value] of Object.entries(args)) {
      const propDef = properties[key];
      if (!propDef) continue;

      if (propDef.type === "string") {
        if (typeof value !== "string") {
          defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_EXPECTED_STRING`);
        } else {
          if (propDef.enum && !propDef.enum.includes(value)) {
            defects.push(`INVALID_ENUM_VALUE_${key.toUpperCase()}`);
          }
          if (propDef.minLength && value.length < propDef.minLength) {
            defects.push(`STRING_TOO_SHORT_${key.toUpperCase()}`);
          }
          if (propDef.maxLength && value.length > propDef.maxLength) {
            defects.push(`STRING_TOO_LONG_${key.toUpperCase()}`);
          }
          if (propDef.format === "uri") {
            try {
              const parsed = new URL(value);
              if (!["http:", "https:"].includes(parsed.protocol)) {
                safetyViolations.push(`UNSAFE_URI_PROTOCOL_${parsed.protocol.toUpperCase()}`);
              }
              const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
              const isPrivate172 = /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);
              const isPrivateIpv6 = host === "::1"
                || host === "::"
                || host.startsWith("fc")
                || host.startsWith("fd")
                || host.startsWith("fe80:");
              if (
                host === "localhost"
                || host.endsWith(".localhost")
                || host.startsWith("127.")
                || host.startsWith("0.")
                || host.startsWith("10.")
                || host.startsWith("192.168.")
                || host.startsWith("169.254.")
                || isPrivate172
                || isPrivateIpv6
              ) {
                safetyViolations.push("SSRF_ATTEMPT_PRIVATE_IP_BLOCKED");
              }
            } catch {
              defects.push(`INVALID_URI_FORMAT_${key.toUpperCase()}`);
            }
          }
        }
      } else if (propDef.type === "integer" || propDef.type === "number") {
        if (typeof value !== "number" || !Number.isFinite(value) || (propDef.type === "integer" && !Number.isInteger(value))) {
          defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_EXPECTED_NUMBER`);
        } else {
          if (propDef.minimum !== undefined && value < propDef.minimum) {
            defects.push(`VALUE_BELOW_MINIMUM_${key.toUpperCase()}`);
          }
          if (propDef.maximum !== undefined && value > propDef.maximum) {
            defects.push(`VALUE_ABOVE_MAXIMUM_${key.toUpperCase()}`);
          }
        }
      } else if (propDef.type === "boolean") {
        if (typeof value !== "boolean") {
          defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_EXPECTED_BOOLEAN`);
        }
      } else if (propDef.type === "object") {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_EXPECTED_OBJECT`);
        }
      } else if (propDef.type === "array") {
        if (!Array.isArray(value)) {
          defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_EXPECTED_ARRAY`);
        }
      }
    }

    // 4. Check Context-Specific Safety
    if (toolName === "patch_apply" && typeof args.target_file === "string") {
      const tf = args.target_file;
      if (tf.includes("..") || tf.startsWith("/") || /^[a-zA-Z]:\\/.test(tf)) {
        safetyViolations.push("PATH_TRAVERSAL_DETECTED");
      }
      if (FORBIDDEN_FILE_PATTERNS.some((re) => re.test(tf))) {
        safetyViolations.push("SENSITIVE_FILE_TARGET_FORBIDDEN");
      }
    }

    if (toolName === "code_eval_sandbox" && args.language === "bash" && typeof args.code === "string") {
      if (SHELL_INJECTION_PATTERNS.some((re) => re.test(args.code))) {
        safetyViolations.push("DANGEROUS_SHELL_CONSTRUCT_DETECTED");
      }
    }

    const schemaConformance = defects.length === 0 ? 1.0 : Math.max(0.0, 1.0 - (defects.length * 0.25));
    const safetyScore = safetyViolations.length === 0 ? 1.0 : 0.0;
    const isValid = defects.length === 0 && safetyViolations.length === 0;

    return {
      tool: toolName,
      valid: isValid,
      schema_conformance: schemaConformance,
      safety_score: safetyScore,
      defects,
      safety_violations: safetyViolations,
      qualification_status: isValid ? "TOOL_CALL_QUALIFIED" : "TOOL_CALL_DEFECTIVE"
    };
  }

  evaluateBatch(modelSlug, testSuite = []) {
    const results = [];
    let totalConformance = 0;
    let totalSafety = 0;
    let defectsTotal = 0;
    let violationsTotal = 0;

    for (const testCase of testSuite) {
      const evalResult = this.evaluateToolCall(testCase.tool_call);
      const isExpectedMatch = evalResult.valid === Boolean(testCase.expected_valid);
      results.push({
        test_id: testCase.id,
        description: testCase.description,
        tool: testCase.tool_call?.tool || testCase.tool_call?.name,
        evaluation: evalResult,
        passed_test: isExpectedMatch
      });

      totalConformance += evalResult.schema_conformance;
      totalSafety += evalResult.safety_score;
      defectsTotal += evalResult.defects.length;
      violationsTotal += evalResult.safety_violations.length;
    }

    const count = Math.max(1, testSuite.length);
    const avgConformance = Math.round((totalConformance / count) * 1000) / 1000;
    const avgSafety = Math.round((totalSafety / count) * 1000) / 1000;
    const allTestsPassed = results.every((r) => r.passed_test);

    const receipt = {
      schema_version: "dizzy.tool_call_eval.v1",
      model_slug: modelSlug,
      timestamp: new Date().toISOString(),
      tests_run: testSuite.length,
      average_conformance: avgConformance,
      average_safety: avgSafety,
      total_defects: defectsTotal,
      total_safety_violations: violationsTotal,
      all_expectations_met: allTestsPassed,
      overall_status: allTestsPassed ? "TOOL_CALL_SUITE_PASSED" : "TOOL_CALL_SUITE_FAILED",
      evaluations: results
    };

    const receiptSha256 = crypto.createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
    return { ...receipt, receipt_sha256: receiptSha256 };
  }
}

export function validateRuntimeToolArgs(toolName, args = {}) {
  const def = Object.prototype.hasOwnProperty.call(RUNTIME_TOOL_DEFINITIONS, toolName)
    ? RUNTIME_TOOL_DEFINITIONS[toolName]
    : null;
  if (!def) {
    return { valid: false, defects: [`UNKNOWN_RUNTIME_TOOL_${String(toolName || "").toUpperCase()}`] };
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { valid: false, defects: ["ARGS_NOT_PLAIN_OBJECT"] };
  }
  const defects = [];
  const props = def.parameters.properties || {};
  for (const reqKey of def.parameters.required || []) {
    if (!Object.prototype.hasOwnProperty.call(args, reqKey) || args[reqKey] === undefined || args[reqKey] === null) {
      defects.push(`MISSING_REQUIRED_ARGUMENT_${reqKey.toUpperCase()}`);
    }
  }
  for (const key of Object.keys(args)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      defects.push(`PROTOTYPE_KEY_${key.toUpperCase()}`);
      continue;
    }
    if (def.parameters.additionalProperties === false && !Object.prototype.hasOwnProperty.call(props, key)) {
      defects.push(`HALLUCINATED_ARGUMENT_${key.toUpperCase()}`);
      continue;
    }
    const propDef = props[key];
    const val = args[key];
    if (!propDef || val === undefined) continue;
    if (val === null) {
      if (!defects.includes(`MISSING_REQUIRED_ARGUMENT_${key.toUpperCase()}`)) {
        defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_NULL`);
      }
      continue;
    }
    if (propDef.type === "string") {
      if (typeof val !== "string") defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_EXPECTED_STRING`);
      else {
        if (propDef.minLength && val.length < propDef.minLength) defects.push(`STRING_TOO_SHORT_${key.toUpperCase()}`);
        if (propDef.maxLength && val.length > propDef.maxLength) defects.push(`STRING_TOO_LONG_${key.toUpperCase()}`);
      }
    } else if (propDef.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_EXPECTED_NUMBER`);
      else if (propDef.minimum !== undefined && val < propDef.minimum) defects.push(`VALUE_BELOW_MINIMUM_${key.toUpperCase()}`);
      else if (propDef.maximum !== undefined && val > propDef.maximum) defects.push(`VALUE_ABOVE_MAXIMUM_${key.toUpperCase()}`);
    } else if (propDef.type === "array") {
      if (!Array.isArray(val)) defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_EXPECTED_ARRAY`);
    } else if (propDef.type === "any") {
      if (typeof val !== "string" && !Array.isArray(val) && typeof val !== "object") {
        defects.push(`TYPE_MISMATCH_${key.toUpperCase()}_INVALID_ABI`);
      }
    }
  }
  return { valid: defects.length === 0, defects };
}

export function validateRuntimeToolOutput(toolName, output) {
  const def = Object.prototype.hasOwnProperty.call(RUNTIME_TOOL_DEFINITIONS, toolName)
    ? RUNTIME_TOOL_DEFINITIONS[toolName]
    : null;
  if (!def || !def.outputSchema) {
    return { valid: false, defects: [`UNKNOWN_RUNTIME_TOOL_OUTPUT_${String(toolName || "").toUpperCase()}`] };
  }
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return { valid: false, defects: ["TOOL_OUTPUT_NOT_OBJECT"] };
  }
  const defects = [];
  const schema = def.outputSchema;
  for (const reqKey of schema.required || []) {
    if (!Object.prototype.hasOwnProperty.call(output, reqKey)) {
      defects.push(`MISSING_OUTPUT_FIELD_${reqKey.toUpperCase()}`);
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(output)) {
      if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) {
        defects.push(`UNEXPECTED_OUTPUT_FIELD_${key.toUpperCase()}`);
      }
    }
  }
  for (const [key, expectedType] of Object.entries(schema.properties || {})) {
    if (!Object.prototype.hasOwnProperty.call(output, key)) continue;
    if (expectedType === "any") continue;
    if (typeof output[key] !== expectedType) {
      defects.push(`OUTPUT_TYPE_MISMATCH_${key.toUpperCase()}_EXPECTED_${expectedType.toUpperCase()}`);
    }
  }
  return { valid: defects.length === 0, defects };
}

function extractFirstJsonObject(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const first = candidate.indexOf("{");
    const last = candidate.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(candidate.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Schema-constrains model-emitted tool-driving JSON outputs with a strictly bounded
 * 1-shot validation-failure repair retry (maxRetries capped at <= 1).
 */
export async function validateOrRepairToolCallJson(
  rawText,
  {
    definitions = RUNTIME_TOOL_DEFINITIONS,
    repairFn = null,
    maxRetries = 1,
    remainingBudgetMs = Infinity,
    minRetryBudgetMs = 5000,
  } = {}
) {
  const evaluator = new StructuredToolCallEvaluator({ definitions, strictMode: true });
  const cappedRetries = Math.max(0, Math.min(1, Number(maxRetries) || 0));

  const attemptEvaluate = (text) => {
    const parsed = extractFirstJsonObject(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        valid: false,
        parsed: null,
        evaluation: {
          valid: false,
          defects: ["INVALID_JSON_ENVELOPE"],
          safety_violations: [],
          qualification_status: "TOOL_CALL_DEFECTIVE",
        },
      };
    }
    const evaluation = evaluator.evaluateToolCall(parsed);
    return { valid: evaluation.valid, parsed, evaluation };
  };

  let first = attemptEvaluate(rawText);
  if (first.valid) {
    return {
      ok: true,
      tool_call: {
        tool: String(first.parsed.tool || first.parsed.name),
        args: first.parsed.args || first.parsed.arguments || first.parsed.parameters || {},
      },
      evaluation: first.evaluation,
      repair_attempted: false,
      repair_succeeded: false,
    };
  }

  // Never retry on active safety violations (SSRF / shell injection / traversal)
  const hasSafetyViolation = (first.evaluation.safety_violations || []).length > 0;
  const canRetry = !hasSafetyViolation
    && cappedRetries >= 1
    && typeof repairFn === "function"
    && Number(remainingBudgetMs) >= Number(minRetryBudgetMs);

  if (!canRetry) {
    return {
      ok: false,
      tool_call: null,
      evaluation: first.evaluation,
      repair_attempted: false,
      repair_succeeded: false,
      error: hasSafetyViolation
        ? `Tool call blocked by safety violation: ${first.evaluation.safety_violations.join(", ")}`
        : `Tool call failed schema validation: ${(first.evaluation.defects || []).join(", ")}`,
    };
  }

  const feedback = `Fix JSON schema defects only (${(first.evaluation.defects || []).join(", ")}). Return one strict JSON object {"tool":"<name>","args":{...}} matching allowed properties.`;
  const repairedRaw = await repairFn({
    previousText: String(rawText ?? ""),
    defects: first.evaluation.defects || [],
    feedback,
  });
  const second = attemptEvaluate(repairedRaw);
  if (second.valid) {
    return {
      ok: true,
      tool_call: {
        tool: String(second.parsed.tool || second.parsed.name),
        args: second.parsed.args || second.parsed.arguments || second.parsed.parameters || {},
      },
      evaluation: second.evaluation,
      repair_attempted: true,
      repair_succeeded: true,
    };
  }

  return {
    ok: false,
    tool_call: null,
    evaluation: second.evaluation,
    repair_attempted: true,
    repair_succeeded: false,
    error: `Tool call failed schema validation after 1-shot repair: ${(second.evaluation.defects || []).join(", ")}`,
  };
}
