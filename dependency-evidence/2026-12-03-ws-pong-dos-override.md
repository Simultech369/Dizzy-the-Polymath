# Transitive `ws` Upgrade (`8.21.0 -> 8.23.1`) for `GHSA-37g9-w4hg-h9qr`

## Impact Classification

lockfile

## Affected Surface

- `package.json` (`overrides.ws`)
- `package-lock.json` (`node_modules/ws` under `ethers@6.17.0`)

## Verification

- `npx -y npm@10.9.9 ci`
- `npm audit --omit=dev --audit-level=high`
- `npm audit`
- `npm run check:dependencies`
- `npm run test:third-party-notices`
- `npm run check:safety`
- `npm run maintain`

## Result

- Resolved newly published high-severity advisory `GHSA-37g9-w4hg-h9qr` (`ws 8.0.0 - 8.22.2`: memory exhaustion DoS via unbounded automatic pong responses), which tripped the blocking `PR Dependency Vulnerability & Secret Scans` gate on PR #4.
- `ethers@6.17.0` pins `"ws": "8.21.0"` exactly; `npm audit fix --force` would have downgraded `ethers` to `5.8.0` (breaking v6 contract APIs in `lib/tools.mjs`). Scoping `"overrides": { "ws": "^8.23.1" }` upgrades `ws` within the compatible `8.x` line (`8.21.0 -> 8.23.1`), keeping package count at `106` and restoring `0` vulnerabilities on both `npm audit --omit=dev --audit-level=high` and full `npm audit`.

## Rollback Path

Remove `"overrides"` from `package.json`, regenerate `package-lock.json` with `npx -y npm@10.9.9 install --package-lock-only`, and run `npx -y npm@10.9.9 ci`.

## Live-Check Gap

Dizzy's `read_contract` tool (`lib/tools.mjs`) uses HTTP JSON-RPC (`JsonRpcProvider`) rather than `WebSocketProvider`; `ethers` v6 import and ABI/RPC execution paths are verified offline in `scripts/safety_checks.mjs`.
