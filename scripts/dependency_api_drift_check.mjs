import fs from "fs";
import path from "path";

const ROOT = process.cwd();

function read(rel) {
  const abs = path.resolve(ROOT, rel);
  return fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
}

function requireText(file, text, needle, issues) {
  if (!text.includes(needle)) issues.push(`${file}: missing '${needle}'`);
}

function validateImpactEvidence(reconciliation, issues) {
  const allowed = new Set(["none", "lockfile", "runtime_dependency", "external_contract", "provider_migration"]);
  const lines = reconciliation.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => /^\|\s*Candidate\s*\|/.test(line));
  if (headerIndex < 0) {
    issues.push("EXPERIMENT_RECONCILIATION.md: missing structured reconciliation ledger table.");
    return;
  }

  let rowCount = 0;
  for (let index = headerIndex + 2; index < lines.length && lines[index].trim().startsWith("|"); index += 1) {
    const cells = lines[index].split("|").slice(1, -1).map((value) => value.trim());
    rowCount += 1;
    if (cells.length !== 5) {
      issues.push(`EXPERIMENT_RECONCILIATION.md:${index + 1}: reconciliation row must have 5 columns.`);
      continue;
    }
    const [candidate, , , impactCell, evidenceCell] = cells;
    const impacts = impactCell.replaceAll("`", "").split(",").map((value) => value.trim()).filter(Boolean);
    if (!candidate || !impacts.length) {
      issues.push(`EXPERIMENT_RECONCILIATION.md:${index + 1}: candidate and dependency/API impact are required.`);
      continue;
    }

    for (const impact of impacts) {
      if (!allowed.has(impact)) {
        issues.push(`EXPERIMENT_RECONCILIATION.md:${index + 1}: unknown dependency/API impact '${impact}'.`);
      }
    }

    if (impacts.every((impact) => impact === "none")) continue;

    const evidenceMatches = Array.from(evidenceCell.matchAll(/`([^`]+)`/g));
    if (!evidenceMatches.length) {
      issues.push(`EXPERIMENT_RECONCILIATION.md:${index + 1}: non-none dependency/API impact requires a structured evidence path.`);
      continue;
    }

    for (const match of evidenceMatches) {
      const rel = match[1];
      if (!rel.startsWith("dependency-evidence/")) {
        issues.push(`EXPERIMENT_RECONCILIATION.md:${index + 1}: evidence path must live under dependency-evidence/: ${rel}`);
        continue;
      }
      const evidenceText = read(rel);
      if (!evidenceText) {
        issues.push(`EXPERIMENT_RECONCILIATION.md:${index + 1}: evidence file missing: ${rel}`);
        continue;
      }
      for (const heading of ["Impact Classification", "Affected Surface", "Verification", "Result", "Rollback Path", "Live-Check Gap"]) {
        requireText(rel, evidenceText, `## ${heading}`, issues);
      }
    }
  }
  if (!rowCount) issues.push("EXPERIMENT_RECONCILIATION.md: reconciliation ledger has no candidate rows.");
}

function main() {
  const issues = [];
  const warnings = [];

  const governance = read("DEPENDENCY_GOVERNANCE.md");
  const packageJsonText = read("package.json");
  const lockfile = read("package-lock.json");
  const maintain = read("scripts/maintain.mjs");
  const workflow = read(".github/workflows/checks.yml");
  const openrouter = read("scripts/openrouter_review.py");
  const reconciliation = read("EXPERIMENT_RECONCILIATION.md");
  const readiness = read("PRODUCTION_READINESS.md");
  const fileRoles = read("FILE_ROLES.md");
  const readme = read("README.md");

  if (!governance) issues.push("DEPENDENCY_GOVERNANCE.md is missing.");

  for (const surface of [
    "Node.js / GitHub Actions",
    "`redis` npm package",
    "`express` npm package",
    "`ethers` npm package",
    "`node-html-parser` npm package",
    "Redis-compatible server",
    "SQLite operational sidecar",
    "Telegram Bot API",
    "Gemini API",
    "OpenAI-compatible / OpenRouter API",
  ]) {
    requireText("DEPENDENCY_GOVERNANCE.md", governance, surface, issues);
  }

  for (const impact of ["none", "lockfile", "runtime_dependency", "external_contract", "provider_migration"]) {
    requireText("DEPENDENCY_GOVERNANCE.md", governance, impact, issues);
  }

  for (const dep of ["redis", "express", "ethers", "node-html-parser"]) {
    requireText("package.json", packageJsonText, `"${dep}"`, issues);
    requireText("package-lock.json", lockfile, `"node_modules/${dep}"`, issues);
  }

  requireText("scripts/maintain.mjs", maintain, "Dependency/API drift gate", issues);
  requireText(".github/workflows/checks.yml", workflow, "Dependency/API drift", issues);
  requireText("package.json", packageJsonText, "\"check:dependencies\"", issues);
  requireText("FILE_ROLES.md", fileRoles, "DEPENDENCY_GOVERNANCE.md", issues);
  requireText("README.md", readme, "check:dependencies", issues);
  requireText("PRODUCTION_READINESS.md", readiness, "Dependency and external API drift", issues);
  requireText("EXPERIMENT_RECONCILIATION.md", reconciliation, "Dependency/API impact", issues);
  requireText("DEPENDENCY_GOVERNANCE.md", governance, "dependency-evidence/", issues);
  validateImpactEvidence(reconciliation, issues);

  if (/add_argument\(\s*["']--key["']/.test(openrouter)) {
    issues.push("scripts/openrouter_review.py still accepts --key; use env vars instead.");
  }
  if (/args\.key/.test(openrouter)) {
    issues.push("scripts/openrouter_review.py still reads args.key; use env vars instead.");
  }
  if (!/OPENROUTER_API_KEY/.test(openrouter) || !/OPENAI_COMPAT_API_KEY/.test(openrouter)) {
    issues.push("scripts/openrouter_review.py must read provider keys from OPENROUTER_API_KEY or OPENAI_COMPAT_API_KEY.");
  }

  if (!/node-version:\s*"20\.19\.0"/.test(workflow)) {
    issues.push("CI Node version in .github/workflows/checks.yml must be pinned to the supported 20.19.0 floor.");
  }
  if (!/Node\.js 20\.19\.0\+/.test(readme)) {
    issues.push("README must declare the Node.js 20.19.0+ runtime support floor.");
  }

  try {
    const pkg = JSON.parse(packageJsonText);
    if (pkg?.engines?.node !== ">=20.19.0") {
      issues.push(`package.json engines.node must be '>=20.19.0' (found '${pkg?.engines?.node || ""}')`);
    }
    if (!pkg?.overrides?.ws) {
      issues.push("package.json must retain overrides.ws security floor.");
    }
  } catch (err) {
    issues.push(`package.json failed JSON parse: ${err.message}`);
  }

  const sdkPkgText = read("packages/dizzy-control-plane/package.json");
  if (!sdkPkgText) {
    issues.push("packages/dizzy-control-plane/package.json is missing.");
  } else {
    try {
      const sdkPkg = JSON.parse(sdkPkgText);
      if (sdkPkg?.engines?.node !== ">=20.19.0") {
        issues.push(`packages/dizzy-control-plane/package.json engines.node must be '>=20.19.0' (found '${sdkPkg?.engines?.node || ""}')`);
      }
      if (Object.keys(sdkPkg?.dependencies || {}).length > 0) {
        issues.push("packages/dizzy-control-plane/package.json must retain zero runtime dependencies.");
      }
    } catch (err) {
      issues.push(`packages/dizzy-control-plane/package.json failed JSON parse: ${err.message}`);
    }
  }

  try {
    const lock = JSON.parse(lockfile);
    const rootLockNode = lock?.packages?.[""]?.engines?.node;
    if (rootLockNode !== ">=20.19.0") {
      issues.push(`package-lock.json root packages[''].engines.node must be '>=20.19.0' (found '${rootLockNode || ""}')`);
    }
    const parseSemverTuple = (raw) => {
      const m = String(raw || "").match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
      return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
    };
    const cmpSemver = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
    const floorTuple = [20, 19, 0];
    for (const [pkgKey, meta] of Object.entries(lock.packages || {})) {
      if (!pkgKey) continue;
      const nodeEngine = String(meta?.engines?.node || "").trim();
      if (/^(?:>=|\^)\s*\d+(?:\.\d+){0,2}$/.test(nodeEngine)) {
        const reqTuple = parseSemverTuple(nodeEngine);
        if (reqTuple && cmpSemver(reqTuple, floorTuple) > 0) {
          issues.push(`package-lock.json:${pkgKey} requires Node '${nodeEngine}', exceeding repo floor '>=20.19.0'.`);
        }
      }
    }
  } catch (err) {
    issues.push(`package-lock.json failed JSON parse: ${err.message}`);
  }

  if (issues.length) {
    console.log("[red] Dependency/API drift gate");
    for (const issue of issues) console.log(`- ${issue}`);
    if (warnings.length) {
      console.log("");
      console.log("[yellow] Dependency/API drift warnings");
      for (const warning of warnings) console.log(`- ${warning}`);
    }
    process.exit(1);
  }

  console.log("[green] Dependency/API drift gate");
  console.log("- Dependency matrix, credential rule, promotion impact evidence, and CI wiring are present.");
  if (warnings.length) {
    console.log("");
    console.log("[yellow] Dependency/API drift warnings");
    for (const warning of warnings) console.log(`- ${warning}`);
  }
}

main();
