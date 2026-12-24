# Capability Chokepoint Pass: Replace `cheerio` with `node-html-parser` (`^9.0.23`)

## Impact Classification

lockfile, runtime_dependency

## Affected Surface

- `package.json` (`cheerio@^1.2.0` -> `node-html-parser@^9.0.23`)
- `package-lock.json` (drops `cheerio`, `cheerio-select`, `htmlparser2`, `parse5`, `parse5-htmlparser2-tree-adapter`, `parse5-parser-stream`, duplicate `undici`, and vulnerable `domutils@3.2.2`)
- `lib/tools.mjs` (`cheerio_extract` runtime handler preserves exact tool name, input/output contract, and untrusted-content blocking)
- `scripts/dashboard_safety_harness_test.mjs` (DOM attribute, script, and tab-panel structural assertions)
- `DEPENDENCY_GOVERNANCE.md` and `scripts/dependency_api_drift_check.mjs`

## Verification

- `npx -y npm@10.9.9 install --package-lock-only`
- `npx -y npm@10.9.9 ci`
- `npm audit --omit=dev --audit-level=high`
- `npm audit`
- `npm run check:dependencies`
- `npm run test:third-party-notices`
- `npm run test:dashboard-safety`
- `npm run test:tool-guardrails`
- `npm run check:safety`

## Result

- Resolved all 9 npm audit advisories (8 high, 1 moderate) that originated inside `cheerio@1.2.0`'s transitive dependency tree (`domutils@3.2.2`, `css-what@6.2.2`, `parse5@7.3.0`), where `cheerio-select@2.1.0` could not adopt `domutils@4.1.2` / `css-select@7.0.0` without breaking at runtime (`adapter.isTag is not a function`, `_compileToken` removed).
- `node-html-parser@^9.0.23` (MIT) natively uses `css-select@^7.0.0` (`domutils@^4.1.2`, `css-what@^8.1.0`) and `entities@^8.0.0`, shrinking the production dependency tree and restoring **`0` vulnerabilities** on both `npm audit --omit=dev --audit-level=high` and full `npm audit`.
- All local verification suites (`check:dependencies`, `test:third-party-notices`, `test:dashboard-safety`, `test:tool-guardrails`, `check:safety`) pass without changing any external tool or API contract.

## Rollback Path

Restore `"cheerio": "^1.2.0"` in `package.json` (removing `"node-html-parser"`), revert the two import/query blocks in `lib/tools.mjs` and `scripts/dashboard_safety_harness_test.mjs`, revert `DEPENDENCY_GOVERNANCE.md` and `scripts/dependency_api_drift_check.mjs`, regenerate `package-lock.json` via `npx -y npm@10.9.9 install --package-lock-only`, and run `npx -y npm@10.9.9 ci`.

## Live-Check Gap

HTML parsing and extraction behavior under `node-html-parser@9.0.23` is verified offline via `scripts/safety_checks.mjs` (`testCheerioExtractFailClosed`), `scripts/dashboard_safety_harness_test.mjs`, and `scripts/tool_sandbox_guardrails_test.mjs` rather than against live external websites.
