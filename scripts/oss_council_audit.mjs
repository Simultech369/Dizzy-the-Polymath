import { spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const DIRECT_RUN_PATH = process.argv[1] ? path.resolve(process.argv[1]) : "";

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function gitOutput(rootDir, args) {
  const run = spawnSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    windowsHide: true,
  });
  if (run.status !== 0) return "";
  return String(run.stdout || "").trim();
}

export function buildGitBindingDigest(binding) {
  const stableBinding = {
    schema_version: binding.schema_version,
    branch: binding.branch,
    head_commit: binding.head_commit,
    is_dirty: binding.is_dirty,
    status_short: binding.status_short,
  };
  return sha256Hex(stableStringify(stableBinding));
}

export function collectGitBinding(rootDir = ROOT_DIR) {
  const statusShort = gitOutput(rootDir, ["status", "--short"])
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
  const binding = {
    schema_version: "dizzy.git_binding.v1",
    branch: gitOutput(rootDir, ["branch", "--show-current"]) || "unknown",
    head_commit: gitOutput(rootDir, ["rev-parse", "HEAD"]) || "unknown",
    is_dirty: statusShort.length > 0,
    status_short: statusShort,
  };
  return {
    ...binding,
    binding_sha256: buildGitBindingDigest(binding),
  };
}

export function createAuditResults({ now = new Date(), rootDir = ROOT_DIR } = {}) {
  return {
    timestamp: now.toISOString(),
    git_binding: collectGitBinding(rootDir),
    layers: {
      syntax: { status: "PENDING", details: [] },
      governance: { status: "PENDING", details: [] },
      execution: { status: "PENDING", details: [] },
    },
    verdict: "REJECTED",
  };
}

/**
 * OSS Model Council Audit Harness
 * Implements a 3-layer verification engine:
 * 1. Syntax & Static Integrity Check (Synthesizer Layer)
 * 2. Adversarial Governance & Trust Zone Audit (Adversary Layer)
 * 3. Hard Deterministic Subprocess Execution (Execution Gate Layer)
 */

function logStep(msg) {
  console.log(`\x1b[36m[OSS Council Audit]\x1b[0m ${msg}`);
}

function logSuccess(msg) {
  console.log(`\x1b[32m[PASS]\x1b[0m ${msg}`);
}

function logFailure(msg) {
  console.error(`\x1b[31m[FAIL]\x1b[0m ${msg}`);
}

async function runAudit() {
  console.log("==================================================");
  console.log("   Dizzy OSS Model Council Verification Engine    ");
  console.log("==================================================\n");

  const results = createAuditResults();

  // --- Layer 1: Syntax & Static Integrity ---
  logStep("Layer 1: Auditing JS/MJS syntax integrity (Synthesizer Layer)...");
  const targetFiles = [
    "agent_server.mjs",
    "worker.mjs",
    "lib/active_policy_engine.mjs",
    "lib/a2a_boundary_guard.mjs",
    "lib/a2a_mailbox_bridge.mjs",
    "lib/adversarial_verification_harness.mjs",
    "lib/anti_slop_scanner.mjs",
    "lib/backend_connection_rca.mjs",
    "lib/bounty_hunter_engine.mjs",
    "lib/bridging_memory_scanner.mjs",
    "lib/circuit_breaker.mjs",
    "lib/citation_grounding_verifier.mjs",
    "lib/context_packer.mjs",
    "lib/council_subcommittee_router.mjs",
    "lib/council_bridge_status.mjs",
    "lib/cognitive_memory_engine.mjs",
    "lib/hitl_approval_gateway.mjs",
    "lib/trajectory_replay_debugger.mjs",
    "lib/cost_kill_switch.mjs",
    "lib/inter_agent_sanitization_proxy.mjs",
    "lib/pii_safe_inference_proxy.mjs",
    "lib/runaway_execution_watchdog.mjs",
    "lib/support_class_engine.mjs",
    "lib/shadow_routing_comparator.mjs",
    "lib/memory_wiki_adapter.mjs",
    "lib/node_python_council_bridge_contract.mjs",
    "lib/prompt_bundle.mjs",
    "lib/prompt_registry.mjs",
    "lib/lsp_standards.mjs",
    "lib/dispatch.mjs",
    "lib/friction_anomaly_detector.mjs",
    "lib/gemini_client.mjs",
    "lib/ingress_gateway.mjs",
    "lib/job_board_ingress.mjs",
    "lib/lifecycle_hooks.mjs",
    "lib/model_registry.mjs",
    "lib/model_router.mjs",
    "lib/negative_capability_harness.mjs",
    "lib/openai_compat_client.mjs",
    "lib/provider_capability_matrix.mjs",
    "lib/receipt_trace_viewer.mjs",
    "lib/rehearsal_gate.mjs",
    "lib/routing_policy.mjs",
    "lib/scenario_simulator.mjs",
    "lib/self_monitoring_calibration.mjs",
    "lib/tension_map_engine.mjs",
    "lib/tool_call_evaluator.mjs",
    "lib/trajectory_replay_simulator.mjs",
    "lib/tools.mjs",
    "lib/trace_chain.mjs",
    "lib/review_cycle_coverage.mjs",
    "lib/review_cycle_orchestrator.mjs",
    "lib/review_cycle_runner.mjs",
    "lib/review_loop_supervisor.mjs",
    "lib/review_model_runner.mjs",
    "lib/review_synthesis.mjs",
    "lib/sqlite_operational_store.mjs",
    "lib/sse_stream.mjs",
    "lib/statem_runbook_bridge.mjs",
    "lib/statem_checkpoint.mjs",
    "lib/structural_query_cache.mjs",
    "lib/trajectory_snapshot_store.mjs",
    "lib/trajectory_evaluator.mjs",
    "lib/trajectory_regression_gate.mjs",
    "lib/trajectory_contract.mjs",
    "lib/daemon_hygiene.mjs",
    "lib/consistency_boundary.mjs",
    "lib/tool_guardrails_middleware.mjs",
    "lib/visual_slop_scanner.mjs",
    "scripts/a2a_boundary_test.mjs",
    "scripts/a2a_mailbox_bridge_test.mjs",
    "scripts/ai_sre_diagnose.mjs",
    "scripts/ai_sre_diagnose_test.mjs",
    "scripts/adversarial_verification_test.mjs",
    "scripts/anti_slop_prose_fixture_check.mjs",
    "scripts/anti_slop_visual_fixture_check.mjs",
    "scripts/bounty_hunter_engine_test.mjs",
    "scripts/check_active_policy_state.mjs",
    "scripts/citation_grounding_test.mjs",
    "scripts/cognitive_memory_engine_test.mjs",
    "scripts/memory_wiki_adapter_test.mjs",
    "scripts/node_python_council_bridge_contract_test.mjs",
    "scripts/frontier_simulation_test.mjs",
    "scripts/receipt_trace_viewer_test.mjs",
    "scripts/rehearsal_gate_test.mjs",
    "scripts/routing_policy_test.mjs",
    "scripts/self_monitoring_calibration_test.mjs",
    "scripts/statem_runbook_bridge_test.mjs",
    "scripts/statem_checkpoint_test.mjs",
    "scripts/prompt_registry_test.mjs",
    "scripts/mine_incident_test.mjs",
    "scripts/lsp_standards_test.mjs",
    "scripts/trajectory_replay_simulator_test.mjs",
    "scripts/tool_call_eval_test.mjs",
    "scripts/trace_chain_test.mjs",
    "scripts/local_chaos_harness_test.mjs",
    "scripts/negative_capability_test.mjs",
    "scripts/context_hygiene_audit.mjs",
    "scripts/context_packer_test.mjs",
    "scripts/context_assembler_test.mjs",
    "lib/context_assembler.mjs",
    "lib/context_sources.mjs",
    "lib/mutate_guard.mjs",
    "scripts/mutate_guard_and_idempotency_test.mjs",
    "scripts/memory_expiry_and_chunk_sieve_test.mjs",
    "scripts/circuit_breaker_test.mjs",
    "scripts/council_subcommittee_router_test.mjs",
    "scripts/backend_connection_rca.mjs",
    "scripts/backend_connection_rca_test.mjs",
    "scripts/context_tree_check.mjs",
    "scripts/dashboard_public_surface_test.mjs",
    "scripts/public_view_readiness_test.mjs",
    "scripts/dashboard_safety_harness_test.mjs",
    "scripts/dynamic_router_test.mjs",
    "scripts/eval_gate_policy_check.mjs",
    "scripts/eval_gate_policy_check_test.mjs",
    "scripts/external_pattern_license_audit_check.mjs",
    "scripts/external_gateway_posture_test.mjs",
    "scripts/generate_third_party_notices.mjs",
    "scripts/ingress_gateway_test.mjs",
    "scripts/job_board_and_tension_map_test.mjs",
    "scripts/job_board_scanner.mjs",
    "scripts/job_board_scanner_test.mjs",
    "scripts/lifecycle_hooks_test.mjs",
    "scripts/operator_telemetry_routes_test.mjs",
    "scripts/streaming_response_test.mjs",
    "scripts/third_party_notices_test.mjs",
    "scripts/model_registry_test.mjs",
    "scripts/model_router_test.mjs",
    "scripts/ollama_availability_check.mjs",
    "scripts/openrouter_free_slug_probe.mjs",
    "scripts/provider_capability_matrix_test.mjs",
    "scripts/replay_safety_test.mjs",
    "scripts/review_cycle_coverage.mjs",
    "scripts/review_cycle_coverage_test.mjs",
    "scripts/review_cycle_orchestrator_test.mjs",
    "scripts/review_cycle_plan.mjs",
    "scripts/review_cycle_run.mjs",
    "scripts/review_cycle_run_test.mjs",
    "scripts/review_loop_supervisor.mjs",
    "scripts/review_loop_supervisor_test.mjs",
    "scripts/review_model_batch.mjs",
    "scripts/review_model_runner_test.mjs",
    "scripts/operator_local_review_test.mjs",
    "scripts/review_synthesis.mjs",
    "scripts/review_synthesis_test.mjs",
    "scripts/structural_query_cache_test.mjs",
    "scripts/trajectory_snapshot_store_test.mjs",
    "scripts/test_active_integration.mjs",
    "scripts/usage_report_test.mjs",
    "scripts/council_receipt_git_binding_test.mjs",
    "scripts/thin_economics_guard_test.mjs",
    "scripts/streaming_latency_guard_test.mjs",
    "scripts/unified_context_pipeline_test.mjs",
    "scripts/trajectory_eval_test.mjs",
    "scripts/trajectory_regression_gate_test.mjs",
    "scripts/routing_delta_guard_test.mjs",
    "scripts/token_efficiency_test.mjs",
    "scripts/trajectory_contract_test.mjs",
    "scripts/physical_budget_routing_test.mjs",
    "scripts/daemon_lifecycle_hygiene_test.mjs",
    "scripts/consistency_boundary_test.mjs",
    "scripts/tool_sandbox_guardrails_test.mjs",
    "scripts/cognitive_memory_eval.mjs",
    "scripts/agent_chaos_suite.mjs",
    "scripts/hitl_approval_gateway_test.mjs",
    "scripts/trajectory_replay_debugger_test.mjs",
    "scripts/cost_kill_switch_test.mjs",
    "scripts/inter_agent_sanitization_proxy_test.mjs",
    "scripts/pii_safe_inference_proxy_test.mjs",
    "scripts/runaway_execution_watchdog_test.mjs",
    "scripts/support_class_engine_test.mjs",
    "scripts/shadow_routing_comparator_test.mjs",
    "scripts/dispatch_grounding_integration_test.mjs",
    "lib/workflow_state_machines.mjs",
    "lib/unified_audit_ledger.mjs",
    "lib/memory_hygiene_scanner.mjs",
    "lib/event_trigger_router.mjs",
    "lib/operator_inbox.mjs",
    "lib/work_type_router.mjs",
    "lib/supply_chain_guard.mjs",
    "lib/ops_hardening.mjs",
    "scripts/workflow_state_machines_test.mjs",
    "scripts/unified_audit_ledger_test.mjs",
    "scripts/memory_hygiene_scanner_test.mjs",
    "scripts/event_trigger_router_test.mjs",
    "scripts/work_type_and_fallback_test.mjs",
    "scripts/dizzy_council_approval_contract_test.mjs",
    "scripts/automated_attack_suite.mjs",
    "scripts/checkpoint_restore_resume_test.mjs",
    "scripts/ops_hardening_and_backup_test.mjs",
    "scripts/memory_leak_load_test.mjs",
    "scripts/secret_scan_check.mjs",
    "scripts/dashboard_proof_capture.mjs",
    "lib/a2a_council_live_bridge.mjs",
    "lib/a2a_replay_window_store.mjs",
    "scripts/a2a_council_live_hitl_test.mjs",
    "scripts/a2a_replay_window_store_test.mjs",
    "scripts/shutdown_and_inbox_idempotency_test.mjs",
    "lib/ollama_weight_integrity.mjs",
    "scripts/ollama_weight_integrity_test.mjs",
    "scripts/demo_a2a_council_sandbox.mjs",
  ];

  let syntaxFailed = false;
  for (const relPath of targetFiles) {
    const absPath = path.join(ROOT_DIR, relPath);
    if (!fs.existsSync(absPath)) {
      results.layers.syntax.details.push(`File missing: ${relPath}`);
      syntaxFailed = true;
      continue;
    }
    const check = spawnSync(process.execPath, ["--check", absPath], { encoding: "utf8" });
    if (check.status !== 0) {
      logFailure(`Syntax error in ${relPath}: ${check.stderr}`);
      results.layers.syntax.details.push(`Syntax error in ${relPath}`);
      syntaxFailed = true;
    } else {
      results.layers.syntax.details.push(`OK: ${relPath}`);
    }
  }

  if (syntaxFailed) {
    results.layers.syntax.status = "FAILED";
    logFailure("Layer 1 check failed. Aborting council audit.");
    saveReceipt(results);
    process.exit(1);
  }
  results.layers.syntax.status = "PASSED";
  logSuccess("Layer 1: All target files passed syntax checks.");

  // --- Layer 2: Governance & Trust Zone Audit ---
  logStep("\nLayer 2: Checking governance rules & trust-zone isolation (Adversary Layer)...");
  let govFailed = false;

  // Check 1: No bare chosen_model "none" without error suffix in lib/dispatch.mjs
  const dispatchCode = fs.readFileSync(path.join(ROOT_DIR, "lib/dispatch.mjs"), "utf8");
  if (dispatchCode.includes('chosen_model: "none"') || dispatchCode.includes("chosen_model: 'none'")) {
    logFailure("Governance Breach: Bare chosen_model 'none' detected in lib/dispatch.mjs");
    results.layers.governance.details.push("Bare chosen_model 'none' detected in lib/dispatch.mjs");
    govFailed = true;
  } else {
    results.layers.governance.details.push("Pass: No bare chosen_model 'none'");
  }

  // Check 2: Redirects in openai_compat_client.mjs must be manual
  const clientCode = fs.readFileSync(path.join(ROOT_DIR, "lib/openai_compat_client.mjs"), "utf8");
  if (!clientCode.includes('redirect: "manual"')) {
    logFailure("Governance Breach: openai_compat_client.mjs does not enforce manual redirect mode.");
    results.layers.governance.details.push("Missing redirect: 'manual' enforcement");
    govFailed = true;
  } else {
    results.layers.governance.details.push("Pass: Manual redirect mode enforced");
  }

  // Check 3: Canonical Doctrine-to-Code Map live reachability & link integrity
  const docCheck = spawnSync(process.execPath, [path.join(ROOT_DIR, "scripts/doc_reference_check.mjs")], {
    cwd: ROOT_DIR,
    encoding: "utf8",
  });
  if (docCheck.status !== 0) {
    logFailure(`Governance Breach: Doctrine-to-code map or document reference check failed: ${docCheck.stderr || docCheck.stdout}`);
    results.layers.governance.details.push("Doctrine-to-code map / doc reference check failed");
    govFailed = true;
  } else {
    results.layers.governance.details.push("Pass: Doctrine-to-code map live reachability verified");
  }

  if (govFailed) {
    results.layers.governance.status = "FAILED";
    logFailure("Layer 2 check failed. Aborting council audit.");
    saveReceipt(results);
    process.exit(1);
  }
  results.layers.governance.status = "PASSED";
  logSuccess("Layer 2: Governance and isolation policies verified.");

  // --- Layer 3: Hard Deterministic Subprocess Execution ---
  logStep("\nLayer 3: Running hard subprocess verification suites (Execution Gate)...");
  const testSuites = [
    { name: "A2A Boundary Guard Suite", script: "scripts/a2a_boundary_test.mjs" },
    { name: "Router Integration Suite", script: "scripts/dynamic_router_test.mjs" },
    { name: "Model Router Suite", script: "scripts/model_router_test.mjs" },
    { name: "Capability Routing Policy Suite", script: "scripts/routing_policy_test.mjs" },
    { name: "Ingress Gateway Suite", script: "scripts/ingress_gateway_test.mjs" },
    { name: "Lifecycle Hooks Suite", script: "scripts/lifecycle_hooks_test.mjs" },
    { name: "Streaming Response Suite", script: "scripts/streaming_response_test.mjs" },
    { name: "Replay Safety Suite", script: "scripts/replay_safety_test.mjs" },
    { name: "Trajectory Snapshot Suite", script: "scripts/trajectory_snapshot_store_test.mjs" },
    { name: "Model Registry Suite", script: "scripts/model_registry_test.mjs" },
    { name: "Review Cycle Coverage Suite", script: "scripts/review_cycle_coverage_test.mjs" },
    { name: "Review Cycle Orchestrator Suite", script: "scripts/review_cycle_orchestrator_test.mjs" },
    { name: "Review Cycle Run Suite", script: "scripts/review_cycle_run_test.mjs" },
    { name: "Review Loop Supervisor Suite", script: "scripts/review_loop_supervisor_test.mjs" },
    { name: "Model Review Runner Suite", script: "scripts/review_model_runner_test.mjs" },
    { name: "Operator Local Review Suite", script: "scripts/operator_local_review_test.mjs" },
    { name: "Review Synthesis Suite", script: "scripts/review_synthesis_test.mjs" },
    { name: "AI SRE Diagnose Suite", script: "scripts/ai_sre_diagnose_test.mjs" },
    { name: "Rehearsal Gate Suite", script: "scripts/rehearsal_gate_test.mjs" },
    { name: "Request Trace Chain Suite", script: "scripts/trace_chain_test.mjs" },
    { name: "Local Chaos Harness Suite", script: "scripts/local_chaos_harness_test.mjs" },
    { name: "Frontier Simulation & Friction Suite", script: "scripts/frontier_simulation_test.mjs" },
    { name: "Anti-Slop Prose Fixture Suite", script: "scripts/anti_slop_prose_fixture_check.mjs" },
    { name: "Anti-Slop Visual Fixture Suite", script: "scripts/anti_slop_visual_fixture_check.mjs" },
    { name: "Active Policy State Suite", script: "scripts/check_active_policy_state.mjs" },
    { name: "Self-Monitoring Calibration Suite", script: "scripts/self_monitoring_calibration_test.mjs" },
    { name: "Context Hygiene Audit Suite", script: "scripts/context_hygiene_audit.mjs" },
    { name: "Backend Connection RCA Suite", script: "scripts/backend_connection_rca_test.mjs" },
    { name: "Provider Capability Matrix Suite", script: "scripts/provider_capability_matrix_test.mjs" },
    { name: "Eval Gate Policy Unit Suite", script: "scripts/eval_gate_policy_check_test.mjs" },
    { name: "Eval Gate Promotion Policy", script: "scripts/eval_gate_policy_check.mjs" },
    { name: "External Pattern License Guard Suite", script: "scripts/external_pattern_license_audit_check.mjs" },
    { name: "External Gateway Posture Suite", script: "scripts/external_gateway_posture_test.mjs" },
    { name: "Context Tree Check Suite", script: "scripts/context_tree_check.mjs" },
    { name: "Dashboard Safety Harness Suite", script: "scripts/dashboard_safety_harness_test.mjs" },
    { name: "Dashboard Public Surface Suite", script: "scripts/dashboard_public_surface_test.mjs" },
    { name: "Public View Readiness Suite", script: "scripts/public_view_readiness_test.mjs" },
    { name: "Structural Query Cache Suite", script: "scripts/structural_query_cache_test.mjs" },
    { name: "Risk Scaler Suite", script: "scripts/risk_scaler_test.mjs" },
    { name: "Golden Retrieval Eval Suite", script: "scripts/retrieval_eval.mjs" },
    { name: "Adversarial Verification Suite", script: "scripts/adversarial_verification_test.mjs" },
    { name: "Negative Capability Suite", script: "scripts/negative_capability_test.mjs" },
    { name: "Context Packer Suite", script: "scripts/context_packer_test.mjs" },
    { name: "Context Assembler Suite", script: "scripts/context_assembler_test.mjs" },
    { name: "Circuit Breaker Suite", script: "scripts/circuit_breaker_test.mjs" },
    { name: "Structured Tool-Call Evaluator Suite", script: "scripts/tool_call_eval_test.mjs" },
    { name: "Trajectory Eval Suite", script: "scripts/trajectory_eval_test.mjs" },
    { name: "Receipt Trace Replay Suite", script: "scripts/receipt_trace_viewer_test.mjs" },
    { name: "Citation Grounding Verifier Suite", script: "scripts/citation_grounding_test.mjs" },
    { name: "StateM Runbook Bridge Suite", script: "scripts/statem_runbook_bridge_test.mjs" },
    { name: "StateM Checkpoints Suite", script: "scripts/statem_checkpoint_test.mjs" },
    { name: "Prompt Registry Suite", script: "scripts/prompt_registry_test.mjs" },
    { name: "Incident Miner Suite", script: "scripts/mine_incident_test.mjs" },
    { name: "LSP Standards & Permission Guardrail Suite", script: "scripts/lsp_standards_test.mjs" },
    { name: "Trajectory Replay Simulator Suite", script: "scripts/trajectory_replay_simulator_test.mjs" },
    { name: "Bounty Hunter Engine Suite", script: "scripts/bounty_hunter_engine_test.mjs" },
    { name: "A2A Mailbox Bridge Suite", script: "scripts/a2a_mailbox_bridge_test.mjs" },
    { name: "A2A Injection Fuzzing Suite", script: "scripts/a2a_fuzz_injection_test.mjs" },
    { name: "Cognitive Memory Wiki Suite", script: "scripts/cognitive_memory_engine_test.mjs" },
    { name: "Memory Wiki Adapter Suite", script: "scripts/memory_wiki_adapter_test.mjs" },
    { name: "Node/Python Council Bridge Contract Suite", script: "scripts/node_python_council_bridge_contract_test.mjs" },
    { name: "Job Board & Tension Map Suite", script: "scripts/job_board_and_tension_map_test.mjs" },
    { name: "Job Board Scanner Suite", script: "scripts/job_board_scanner_test.mjs" },
    { name: "Operator Telemetry Routes Suite", script: "scripts/operator_telemetry_routes_test.mjs" },
    { name: "Third-Party Notices Generator Suite", script: "scripts/third_party_notices_test.mjs" },
    { name: "Council Subcommittee Router Suite", script: "scripts/council_subcommittee_router_test.mjs" },
    { name: "Safety Checks Suite", script: "scripts/safety_checks.mjs" },
    { name: "Usage Report Suite", script: "scripts/usage_report_test.mjs" },
    { name: "Council Receipt Git Binding Suite", script: "scripts/council_receipt_git_binding_test.mjs" },
    { name: "Thin Economics Guard Suite", script: "scripts/thin_economics_guard_test.mjs" },
    { name: "Streaming Latency Guard Suite", script: "scripts/streaming_latency_guard_test.mjs" },
    { name: "Unified Context Pipeline Suite", script: "scripts/unified_context_pipeline_test.mjs" },
    { name: "Trajectory Regression Gate Suite", script: "scripts/trajectory_regression_gate_test.mjs" },
    { name: "Routing Delta Guard Suite", script: "scripts/routing_delta_guard_test.mjs" },
    { name: "Token Efficiency Harness Suite", script: "scripts/token_efficiency_test.mjs" },
    { name: "Trajectory Invariant Contract Suite", script: "scripts/trajectory_contract_test.mjs" },
    { name: "Physical Budget Routing Suite", script: "scripts/physical_budget_routing_test.mjs" },
    { name: "Daemon Lifecycle Hygiene Suite", script: "scripts/daemon_lifecycle_hygiene_test.mjs" },
    { name: "Consistency Boundary Bridge Suite", script: "scripts/consistency_boundary_test.mjs" },
    { name: "Tool Sandbox & Guardrails Suite", script: "scripts/tool_sandbox_guardrails_test.mjs" },
    { name: "Cognitive Memory Eval Suite", script: "scripts/cognitive_memory_eval.mjs" },
    { name: "Formal Agent Chaos Suite", script: "scripts/agent_chaos_suite.mjs" },
    { name: "HITL Approval Gateway Suite", script: "scripts/hitl_approval_gateway_test.mjs" },
    { name: "Trajectory Replay Debugger Suite", script: "scripts/trajectory_replay_debugger_test.mjs" },
    { name: "Cost Kill-Switch Suite", script: "scripts/cost_kill_switch_test.mjs" },
    { name: "Inter-Agent Sanitization Proxy Suite", script: "scripts/inter_agent_sanitization_proxy_test.mjs" },
    { name: "PII-Safe Inference Proxy Suite", script: "scripts/pii_safe_inference_proxy_test.mjs" },
    { name: "Runaway Execution Watchdog Suite", script: "scripts/runaway_execution_watchdog_test.mjs" },
    { name: "Support Class Engine Suite", script: "scripts/support_class_engine_test.mjs" },
    { name: "Shadow Routing Comparator Suite", script: "scripts/shadow_routing_comparator_test.mjs" },
    { name: "Explicit Workflow State Machines Suite", script: "scripts/workflow_state_machines_test.mjs" },
    { name: "Unified Audit Ledger Suite", script: "scripts/unified_audit_ledger_test.mjs" },
    { name: "Memory Hygiene & Grounding Poison Suite", script: "scripts/memory_hygiene_scanner_test.mjs" },
    { name: "External Event Trigger & Subscription Suite", script: "scripts/event_trigger_router_test.mjs" },
    { name: "Work-Type Router & Fallback Cascade Suite", script: "scripts/work_type_and_fallback_test.mjs" },
    { name: "Dizzy <-> CouncilEngine Contract Suite", script: "scripts/dizzy_council_approval_contract_test.mjs" },
    { name: "Automated Attack & Supply-Chain Suite", script: "scripts/automated_attack_suite.mjs" },
    { name: "Checkpoint Restore & Snapshot Failover Suite", script: "scripts/checkpoint_restore_resume_test.mjs" },
    { name: "Ops Hardening, Backup/Restore & Key Rotation Suite", script: "scripts/ops_hardening_and_backup_test.mjs" },
    { name: "Memory-Leak & Bounded Retention Load Suite", script: "scripts/memory_leak_load_test.mjs" },
    { name: "Deterministic Repository Secret Scan", script: "scripts/secret_scan_check.mjs" },
    { name: "Dashboard Mechanical Proof Suite", script: "scripts/dashboard_proof_capture.mjs" },
    { name: "Live A2A -> CouncilEngine -> HITL Replay Suite", script: "scripts/a2a_council_live_hitl_test.mjs" },
    { name: "Persistent A2A Replay-Nonce Window Suite", script: "scripts/a2a_replay_window_store_test.mjs" },
    { name: "Graceful Shutdown & Inbox Idempotency Suite", script: "scripts/shutdown_and_inbox_idempotency_test.mjs" },
    { name: "Shared Mutate Guard & Route Idempotency Suite", script: "scripts/mutate_guard_and_idempotency_test.mjs" },
    { name: "Zone Memory Expiry & Chunk-Grounded Sieve Suite", script: "scripts/memory_expiry_and_chunk_sieve_test.mjs" },
    { name: "Local Ollama Weight Integrity & Digest Pinning Suite", script: "scripts/ollama_weight_integrity_test.mjs" },
  ];

  let execFailed = false;
  for (const suite of testSuites) {
    logStep(`Running ${suite.name} (${suite.script})...`);
    const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT_DIR, suite.script)], {
      encoding: "utf8",
      cwd: ROOT_DIR,
      maxBuffer: 20 * 1024 * 1024,
    });
    if (run.status !== 0) {
      logFailure(`Suite ${suite.name} failed with exit code ${run.status}`);
      if (run.stdout) console.log(`--- [${suite.name} STDOUT] ---\n${run.stdout}`);
      if (run.stderr) console.error(`--- [${suite.name} STDERR] ---\n${run.stderr}`);
      results.layers.execution.details.push(`FAILED: ${suite.name} (Code ${run.status})`);
      execFailed = true;
    } else {
      logSuccess(`Suite ${suite.name} passed cleanly.`);
      results.layers.execution.details.push(`PASSED: ${suite.name}`);
    }
  }

  if (execFailed) {
    results.layers.execution.status = "FAILED";
    logFailure("Layer 3 execution failed.");
    saveReceipt(results);
    process.exit(1);
  }
  results.layers.execution.status = "PASSED";
  logSuccess("Layer 3: All deterministic test suites passed!");

  // --- Final Verdict ---
  results.verdict = "VERIFIED_PASSED";
  console.log("\n==================================================");
  console.log("   COUNCIL VERDICT: VERIFIED_PASSED (READY FOR STAGING) ");
  console.log("==================================================\n");

  saveReceipt(results);
}

function saveReceipt(results) {
  results.git_binding = results.git_binding || collectGitBinding();
  results.consistency_class = results.verdict === "VERIFIED_PASSED"
    ? "LOCAL_RECEIPT_VERIFIED"
    : "SYNTHETIC_REHEARSAL";
  results.consistency_badge = results.verdict === "VERIFIED_PASSED"
    ? "[LOCAL_RECEIPT_VERIFIED]"
    : "[SYNTHETIC_REHEARSAL]";

  const reviewsDir = path.join(ROOT_DIR, "reviews");
  if (!fs.existsSync(reviewsDir)) {
    fs.mkdirSync(reviewsDir, { recursive: true });
  }
  const receiptPath = path.join(reviewsDir, "oss_council_verdict_latest.json");
  fs.writeFileSync(receiptPath, JSON.stringify(results, null, 2), "utf8");
  console.log(`Saved audit receipt to: ${receiptPath}`);
}

if (DIRECT_RUN_PATH === fileURLToPath(import.meta.url)) {
  runAudit();
}
