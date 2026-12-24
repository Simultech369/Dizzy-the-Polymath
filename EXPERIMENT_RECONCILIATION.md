# Experimental Branch Reconciliation

Status: planning map, non-authoritative.

Purpose: preserve experimental work on `experiments` while promoting only small, reviewed, independently tested mechanisms into `main`.

This file records reconciliation intent. It does not change runtime behavior, constitutional doctrine, or `NEXT.md` priority by itself.

## Branch State

- Stable branch: `main`
- Experimental branch: `experiments`
- Experimental baseline reviewed before promotion batch: `6e77928e7a4a8b0d8facfba4835f11590c23ffb4`
- The experimental branch must not be merged wholesale.
- Experimental work remains non-authoritative until promoted through a focused commit with tests.
- The old working model was two long-lived branches: `main` and `experiments`. That model is useful only if `experiments` stays a real proving lane with documented extraction gates, not a stale attic.
- Preserve obsolete unique history as archive tags rather than active branches.

## Branch Policy Rationale

The two-branch idea exists to separate proof-bearing runtime from risky exploration:

- `main` should contain accepted mechanisms with focused tests and current documentation.
- `experiments` can hold broader trials, branchy design work, and uncertain mechanisms while they are still being compared.
- Feature or staging branches such as W-0066/W-0068 can still exist temporarily for PR-sized promotion work, but they should not quietly become extra long-lived defaults.

How `experiments` has helped so far:

- It let BM25 retrieval be extracted as a focused mechanism instead of merging a broader experiment wholesale.
- It held dashboard and memory experiments long enough to identify safer route/data-access contracts before promotion.
- It preserved root-document migration work such as `HEARTBEAT.md` retirement and the interaction-norm rename while compatibility checks matured.
- It absorbed paid/public prompt-boundary and retrieval-boundary hardening before those claims were treated as runtime doctrine.
- It provided a place to remove or test dependency changes, including ChromaDB/Puppeteer removal and lockfile vulnerability upgrades, without conflating cleanup with mainline behavior.

Current decision point:

- **Explicit Branch Policy Decision (2026-08-27)**: The `experiments` branch is officially retired in favor of short-lived feature branches (`feat/*`, `fix/*`) and explicit review packets (like the W-0068 triage mechanism). It contained no unique commits relative to `main` and has been deleted.
- `feat/w0066-router-core` was superseded by W-0068; its unique history was preserved as `archive/feat-w0066-router-core` before deletion.
- `codex/*` scratch branches have been deleted to clean up the repository.
- `main` remains the stable authority. `feat/dizzy-general-distro` is the active staging/PR branch.

## Promotion Rule

For each candidate:

1. Identify the smallest useful mechanism.
2. Separate it from unrelated doctrine, naming, UI, and architecture changes.
3. Define risks and an acceptance test.
4. Reconcile it against current `main` and prepare the smallest focused commit that can be applied directly to `main`.
5. Run focused tests and `npm run maintain`.
6. Promote with one scoped commit or PR, or leave it experimental with recorded rationale.

No experimental commit receives authority merely because it is pushed, recent, or adjacent to working code.

## Independent Review Snapshot

This snapshot is disclosure, not a preferred verdict. Reviewers should inspect both branches and challenge the framing, severity, omissions, and proposed promotion boundaries rather than treating this ledger as ground truth.

Recently changed on `experiments`:

- Memory decay became class-aware: project decisions and user claims preserve authority, while assistant observations and reusable patterns receive class-specific relevance decay and visible review-age metadata.
- Root-document ownership migrations were completed, including `HEARTBEAT.md` retirement and the `INTERACTION_NORMS.md` rename, with reference checks and compatibility coverage.
- Paid/public prompt and retrieval boundaries received additional capability receipts and adversarial safety coverage.
- Unused ChromaDB and Puppeteer dependency trees were removed.
- The request phrase guard was renamed and documented as audit telemetry rather than the semantic authorization boundary.

Known unresolved issues and deferred work:

- Time decay was originally specified as report-only, but the experiment now changes retrieval relevance for some memory classes. Whether that is justified, sufficiently bounded, and ready for promotion remains unresolved.
- Dashboard route policy and data access live in `lib/dashboard.mjs`; the behavior-identical renderer now lives in `dashboard/index.html` without third-party font or placeholder-image requests. Disabled mode skips module loading, and module or asset failure degrades only dashboard routes. Normal browser use is not operable under bearer authentication because navigation and renderer fetches do not attach the required header.
- Prompt overlay expiry remains experimental and lacks complete evidence that constitutional material cannot fail closed or disappear silently.
- Privilege split and telos/substrate work are parked pending concrete trigger evidence; parking them may be prudent or may conceal a missing boundary.
- Production-readiness checks verify some wiring more strongly than behavior.
- `NEXT.md` has no open decisions and only one Tier 3 item, while this ledger still contains material experimental uncertainty. The queue may understate remaining product, security, and promotion work.

Evidence still lacking:

- Comparative retrieval evaluations showing that class-aware decay improves useful ranking without burying relevant observations or overprivileging stale claims.
- Adversarial tests beyond known phrases and current trust-zone fixtures, including indirect instructions and mixed-trust retrieved content.
- Failure-injection evidence for prompt-overlay, live Redis, and optional external-service degradation. Dashboard module initialization failure is covered locally.
- Real operator or client workflow evidence showing which experimental mechanisms improve outcomes rather than only internal coherence.
- A promotion-by-promotion record showing accepted behavior on `main`, rejected behavior, and residual risk.

## Reconciliation Ledger

| Candidate | Current disposition | Promotion condition | Dependency/API impact | Evidence |
| --- | --- | --- | --- | --- |
| Context packs and strange-attractor ledger | Keep experimental | Demonstrate repeated value in bounded review tasks before changing default loading | `none` | — |
| Skill intake ledger/review skill | Review for selective harvest | Confirm current `main` does not already contain patch-equivalent behavior; preserve supply-chain gates | `none` | — |
| BM25 retrieval | Integrated on `main` in `f4504b8` | Verified with `npm run verify:bm25`; preserve trust-zone blocks and output metadata contract | `none` | — |
| Confidence weighting | Rework experimentally | Define metadata defaults and behavior for missing or malformed confidence | `none` | — |
| Time-decay memory | Class-aware experiment implemented | Project decisions and user claims preserve authority; observations and reusable patterns decay relevance at class-specific rates; review age remains visible | `none` | — |
| Drift and memory dashboard | Bounded local experiment on `experiments` | Path-free `minimal-v1` projection, external same-origin scripts, loopback-only temporary operator session, HTTP regression coverage, and live browser-flow evidence are present; shared/hosted deployment remains out of scope | `none` | — |
| Prompt overlay expiry | Keep experimental | Expiry must be visible and fail legibly; constitutional files must never disappear silently | `none` | — |
| Preventative-economics retrieval boost | Do not promote generically | Allow only in an explicit domain/task overlay, not general relevance ranking | `none` | — |
| Request phrase audit guard | Clarified defense-in-depth role | Keyword detection produces redacted audit receipts; trust-zone capability checks remain the actual privacy boundary | `none` | — |
| Retrieved-context instruction boundary | Defense-in-depth experiment | Excerpts cannot close their data containers and are labeled untrusted evidence; prompt formatting is neither authorization nor complete injection prevention | `none` | — |
| Proxy-shaped loopback requests | Auth required on `experiments` | Any standard forwarding header requires `DIZZY_AUTH_TOKEN`; deployment docs warn that stripped headers defeat origin inference | `none` | — |
| Unused ChromaDB and Puppeteer dependencies | Removed on `experiments` | Re-add only with an executable runtime path, sandbox policy, and integration tests | `none` | — |
| Orphan `memory_nodes` vacuum lifecycle | Removed on `experiments` | Reintroduce only with a defined producer, durable owner, lifecycle schema, and acceptance tests; do not mix runtime records into canonical `state.json` | `none` | — |
| HEARTBEAT.md retirement | Completed on `experiments`; promotion candidate | Retained behavior has declared owners; live references are checked by `scripts/doc_reference_check.mjs` | `none` | — |
| GOVERNANCE.md rename to INTERACTION_NORMS.md | Completed on `experiments`; promotion candidate | Namespace migration is complete while `/governance` retains API compatibility | `none` | — |
| W-0040 Privilege Split | Parked after fresh review on 2026-06-11 | Activate only when an untrusted-input path reaches privileged capabilities and the source note's evidence gate is met | `none` | — |
| W-0041 Telos/Substrate | Parked after fresh review on 2026-06-11 | Activate only after measurable trajectory/compression contracts and documented doctrine failures meet the source note's evidence gate | `none` | — |
| W-0042 Durable-write policy | Integrated on `experiments` | Shared pre-write gate covers remembered memory, auto-memory candidates, friction, and trajectories; blocked writer tests prove no file is created | `none` | — |
| W-0043 Refinement preflight | Integrated on `experiments` | Live prompt and operator guidance define tested skip, proceed, and clarify paths without adding a planning subsystem | `none` | — |
| Queue Enqueue Idempotency Key | Integrated on `main` | Atomic Redis Lua script returning `[jobId, created]`, route/actor scoping, header validation (`^[!-~]{1,128}$`), JS positive integer expiry check, tested in `safety_checks.mjs` and verified with `maintain` | `runtime_dependency` | `dependency-evidence/2026-06-17-queue-enqueue-idempotency-key.md` |
| Dependency/API drift gate | Integrated on `experiments` | CI and maintenance require structured impact classification and evidence | `external_contract`, `runtime_dependency` | `dependency-evidence/2026-06-17-dependency-api-drift-gate.md` |
| Runtime recovery and review-tool hardening | Integrated on `experiments` | Atomic queue side effects, request-bound SQLite idempotency, runtime matrices, and provider upload boundaries | `runtime_dependency`, `external_contract` | `dependency-evidence/2026-06-20-runtime-recovery-review-hardening.md` |
| Lockfile vulnerability upgrades | Integrated on `experiments` | Resolved 5 npm audit advisories for path-to-regexp, qs, undici, ws, and ethers; Node floor 20.18.1 engine requirement | `lockfile` | `dependency-evidence/2026-06-20-lockfile-vulnerability-upgrades.md` |
| Phase 4 Pass #1: `promptfoo` subtraction & runtime audit gate | Integrated on `main` in `2aae300` | Removed non-runtime `promptfoo` from root `dependencies` (`1004 -> 106` lockfile packages), upgraded `proxy-addr`, `body-parser`, `qs`, and `undici` to `0` vulnerabilities, bumped CI actions to `@v6`, and made `npm audit --omit=dev --audit-level=high` blocking | `lockfile`, `runtime_dependency` | `dependency-evidence/2026-11-27-phase4-promptfoo-subtraction-and-audit-gate.md` |
| Transitive `ws` security override (`GHSA-37g9-w4hg-h9qr`) | Integrated on `main` in `b135e09` | Upgraded transitive `ws` (`8.21.0 -> 8.23.1`) under `ethers@6.17.0` via `overrides.ws` without downgrading `ethers` v6; `0` audit vulnerabilities | `lockfile` | `dependency-evidence/2026-12-03-ws-pong-dos-override.md` |
| Capability Chokepoint: replace `cheerio` with `node-html-parser` | Ready for `main` promotion | Replaced `cheerio@1.2.0` (blocked on unpatched `domutils@3.2.2`, 9 advisories) with `node-html-parser@^9.0.23` (MIT, native `css-select@7` / `domutils@4.1.2`); preserves `cheerio_extract` tool contract and restores `0` npm audit advisories | `lockfile`, `runtime_dependency` | `dependency-evidence/2026-12-23-replace-cheerio-with-node-html-parser.md` |



## HEARTBEAT.md Retirement Map

The goal is to retire a large dedicated file, not to remove calibration behavior.

| Existing function | Proposed owner |
| --- | --- |
| Session initialization | `BOOTSTRAP.md` |
| Tone and epistemic calibration | `PROMPT_CORE.md` |
| Risk and intensity scaling | `PROMPT_CORE.md` and `PROTOCOL.md` |
| Cost and budget gate | `PROMPT_CORE.md` and `TOOLS.md` |
| Drift detection | `DRIFT_AUDIT.md` and `scripts/drift_scan.mjs` |
| Maintenance checks | `scripts/maintain.mjs` |
| Constraint signaling | `PROTOCOL.md` |
| Tool calibration | `TOOLS.md` |
| Heartbeat polling response | Retain only if a real polling interface still uses it |

Required migration surfaces:

- `AGENTS.md`
- `BOOTSTRAP.md`
- `PROMPT_PACKS.md`
- `lib/dispatch.mjs`
- `DESIGN.md`
- `state.json`
- `FILE_ROLES.md`
- prompt budgets and drift tests

Acceptance tests:

- `rg "HEARTBEAT.md" .` returns only historical, provenance, or explicit migration references.
- Risk increases precision rather than rhetoric.
- Expensive batches still trigger a cost gate.
- Public or irreversible action still requires explicit consent.
- Doctrine drift remains visible through maintenance checks.
- Any active heartbeat poll still receives its expected no-action response.

Implementation evidence (2026-06-13): live references migrated; polling ownership retained in `AGENTS.md`; document-reference validation added to maintenance.

## Interaction Norms Rename

Renaming Dizzy's `GOVERNANCE.md` to `INTERACTION_NORMS.md` prevents confusion with institutional governance in Pharmacy Fiduciary Commons and future cross-project work.

The public/runtime endpoint may remain `/governance` for API compatibility while serving `INTERACTION_NORMS.md`.

Required migration surfaces:

- `README.md`
- `REPO_GUIDE.md`
- `FILE_ROLES.md`
- `DESIGN.md`
- `state.json`
- `PROMPT_PACKS.md`
- `lib/prompt_bundle.mjs`
- `lib/md_retriever.mjs`
- `/governance` endpoint implementation
- Telegram `/governance`
- smoke, prompt-drift, and state-sync tests

Acceptance tests:

- `rg "GOVERNANCE.md" .` returns only historical provenance, explicit Pharmacy references, or compatibility notes.
- `/governance` continues to return the public interaction norms.
- README and repo-guide links resolve.
- Prompt and retrieval allowlists contain the intended renamed file.

Implementation evidence (2026-06-13): active links and references use `INTERACTION_NORMS.md`; `/governance` compatibility remains covered by smoke tests.

## BM25 Extraction

Create a fresh branch from `main` and extract only:

- term frequencies
- document lengths
- average document length
- BM25 scoring
- focused tests

Exclude from the first promotion:

- dashboard code
- Heartbeat migration
- governance rename
- time decay
- prompt expiry
- political-economic relevance boosts

Acceptance tests:

- Existing retrieval tests remain green.
- Repeated relevant terms outrank incidental mentions.
- Long-document normalization prevents keyword stuffing from winning automatically.
- Rare terms contribute more than corpus-common terms.
- Explicit decision queries still retrieve decision material.
- `paid_public` and other blocked zones cannot gain repo retrieval.
- Frontmatter remains excluded from searchable body text.
- Missing terms return no snippets.
- Result metadata remains stable: path, hash, retrieval time, kind, reasons, signals, and excerpt.
- Tests use a deterministic temporary fixture corpus rather than the live repo corpus.
- The retriever exposes a narrow cache-reset hook for test isolation.
- Warm fixture retrieval median stays under 25ms and cold fixture indexing stays under 500ms; production-corpus timing is diagnostic only.

## Time Decay Experiment

Age and authority are different dimensions. The original plan required initial decay to be report-only. The current experiment goes further by applying class-specific decay to retrieval relevance while preserving authority for project decisions and user claims. That design change is disclosed here as unresolved and must not be promoted without comparative retrieval evidence.

Candidate class behavior:

- `project_decision`: no automatic authority decay; show review age.
- `user_claim`: freshness warning after a configurable interval.
- `assistant_observation`: stronger freshness decay.
- `reusable_pattern`: freshness tied to last successful reuse or validation.
- `historical_provenance`: retained for audit without authority boost.

Acceptance tests:

- An old active project decision outranks a recent weak observation.
- Stale claims are labeled rather than silently removed.
- Constitutional and operator-approved material cannot disappear through decay.

## Dashboard Boundary

Keep the dashboard local-only and experimental; the reviewed local browser-auth blocker is resolved, but this does not authorize shared or hosted deployment.

Preferred shape:

- `lib/dashboard.mjs` (route policy, data access, and asset failure handling implemented)
- `dashboard/index.html` (local-only static asset implemented)
- explicit read-only routes
- sanitized, zone-aware data responses

Acceptance tests:

- No mutation controls.
- No private memory exposure in paid/public or outside-contact contexts.
- Dashboard failure cannot break the core runtime.
- Server startup does not depend on dashboard assets.

Current evidence:

- Disabled mode does not invoke the dashboard module loader.
- A simulated module initialization failure leaves `/health` available and returns a dashboard-scoped `503`.
- A missing static asset leaves `/health` available and returns a dashboard-scoped `503`.
- Dashboard data uses the explicit `minimal-v1` projection: it remains metadata-only, replaces repository paths with opaque stable IDs, exposes no excerpts, rejects mutation methods, and denies paid/public and outside-contact trust zones.
- Dashboard HTML no longer requests third-party fonts or placeholder images. Executable JavaScript is served from a guarded local asset, inline event handlers are absent, and `script-src` no longer permits `'unsafe-inline'`.
- A loopback-only login exchanges the operator token in a local POST body for a random, expiring, in-memory `HttpOnly; SameSite=Strict` cookie. Authorization accepts that cookie only for dashboard routes; regression coverage confirms it cannot authorize `/prompt`.
- A live browser pass verified login redirect, guarded script/data loading, metadata rendering, tab switching, and retrieval results without URL credentials or browser storage.

## NEXT.md Consistency

`NEXT.md` must not silently promote parked upgrade notes.

Promotion order:

1. Update the source upgrade note with status, tier, evidence, risks, and acceptance test.
2. Review duplication with existing doctrine/runtime mechanisms.
3. Add or promote the corresponding `NEXT.md` item.

Implemented on `main`: `npm run check:next` and `npm run maintain` warn when an active referenced `NEXT.md` item conflicts with the status or tier in its source upgrade note. Standalone queue items remain valid without a reference.

## Operational Sequence

1. Keep `main` and `experiments` clean and synchronized.
2. Bring current `main` into `experiments` before evaluating promotion candidates.
3. Define one candidate's risks, boundaries, and acceptance tests.
4. Run focused tests and the full maintenance suite on `experiments`.
5. Apply only the candidate's focused commits to `main`; never merge `experiments` wholesale.
6. Run `npm run maintain` on `main` before pushing.
7. Keep class-aware time decay experimental until comparative retrieval evidence justifies its relevance effects and confirms that authority-preserving classes behave as intended.
8. Keep dashboard, prompt expiry, Heartbeat retirement, and interaction-norm migration experimental until their acceptance gates pass.
9. Record promote, rework, retain, or reject decisions here.

## Additional Radar

- Latest live remote branch inventory observed by Codex on 2026-08-25 contained `main`, `experiments`, `feat/dizzy-general-distro`, and `feat/w0066-router-core`; classify those as stable, experiment, staging/PR, or obsolete before any cleanup.
- Unique pre-sync history is preserved in `archive/*` tags, not active branches.
- Boundary audit hardening from `main` is present in `experiments`.
- CI runs the full maintenance suite for pull requests and pushes to both active branches.
- Production-readiness checks currently verify some wiring more strongly than behavior; future improvements should report `implemented`, `documented`, `missing`, or `not_applicable` per area.

## Done Condition

Reconciliation is complete when:

- `main` contains only independently accepted mechanisms.
- Experimental features remain available on an explicitly experimental branch.
- Active file references are coherent after any retirement or rename.
- `NEXT.md` agrees with source upgrade status.
- Security fixes from `main` are present in the experiment.
- Every experimental feature has a recorded disposition and acceptance result.
