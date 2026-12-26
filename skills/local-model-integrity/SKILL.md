---
name: local-model-integrity
description: Pin, verify, and troubleshoot local Ollama model weights before execution using SHA-256 manifest digests and static format checks. Use for Ollama pinfiles, digest mismatches, GGUF/safetensors verification, or local model rotation.
---

- Generate or refresh local model pins offline without executing weights: `node scripts/ollama_availability_check.mjs --offline-export-pins runtime/ollama_model_pins.json`.
- Enforce fail-closed pre-execution verification (`DIZZY_OLLAMA_PIN_MODE=enforced` and `DIZZY_OLLAMA_MODEL_PINS_PATH=runtime/ollama_model_pins.json`) across both local council review (`lib/review_model_runner.mjs`) and chat/dispatch (`lib/openai_compat_client.mjs`, `lib/dispatch.mjs`).
- Static binary format checks allow only `gguf` and `safetensors`; pickle and zip archives fail closed even when a digest is pinned.
- Never claim weights are backdoor-free from hashes alone; digest pinning proves byte-level identity against a known local pin, not behavioral safety.
- On `digest_mismatch`, `blob_digest_mismatch`, or `layer_digest_unverified`, do not silently downgrade to `advisory` or `off`: inspect the `UnifiedAuditLedger` (`surface: "routing"`, `LOCAL_WEIGHT_INTEGRITY_BLOCKED`), verify whether the local tag changed intentionally or `~/.ollama/models` is unreachable, and re-export pins only after operator confirmation.
- Verify any pin-gate or model-routing change with `npm run test:ollama-weight-integrity`.
