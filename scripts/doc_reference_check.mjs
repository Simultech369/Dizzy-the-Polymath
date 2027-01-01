import fs from "fs";
import path from "path";

const ROOT = process.cwd();
const REQUIRED_FILES = [
  "AGENTS.md",
  "BOOTSTRAP.md",
  "IDENTITY.md",
  "identity/personas/SOUL.md",
  "TOOLS.md",
  "identity/personas/USER.md",
  "PROMPT_CORE.md",
  "INTERACTION_NORMS.md",
  "docs/doctrine_to_code_map.md",
];
const ACTIVE_DIRS = ["context-packs", "identity/personas", "skills", "docs"];
const RETIRED_REFERENCES = ["HEARTBEAT.md", "GOVERNANCE.md"];
const RETIRED_REFERENCE_ALLOWLIST = new Set(["EXPERIMENT_RECONCILIATION.md"]);

function hasStandaloneFileReference(text, fileName) {
  const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(^|[^A-Za-z0-9_-])${escaped}([^A-Za-z0-9_-]|$)`);
  return pattern.test(text);
}

function toRepoPath(filePath) {
  return path.relative(ROOT, filePath).replace(/\\/g, "/");
}

function listMarkdownFiles() {
  const files = fs.readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.join(ROOT, entry.name));

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && entry.name.endsWith(".md")) files.push(abs);
    }
  }

  for (const rel of ACTIVE_DIRS) walk(path.join(ROOT, rel));
  return files.sort((a, b) => toRepoPath(a).localeCompare(toRepoPath(b)));
}

function localLinkTarget(rawTarget) {
  const target = String(rawTarget || "").trim().replace(/^<|>$/g, "");
  if (!target || target.startsWith("#")) return null;
  if (/^(https?:|mailto:|data:)/i.test(target)) return null;
  if (/^file:/i.test(target)) return { invalidScheme: true, target };

  const withoutAnchor = target.split("#", 1)[0].split("?", 1)[0];
  if (!withoutAnchor) return null;
  try {
    return { target: decodeURIComponent(withoutAnchor) };
  } catch {
    return { target: withoutAnchor };
  }
}

const issues = [];
for (const rel of REQUIRED_FILES) {
  if (!fs.existsSync(path.join(ROOT, rel))) issues.push(`${rel}: required document is missing`);
}

for (const abs of listMarkdownFiles()) {
  const rel = toRepoPath(abs);
  const buffer = fs.readFileSync(abs);
  if (buffer.includes(0)) {
    issues.push(`${rel}: contains NUL bytes; Markdown must be plain UTF-8 text`);
    continue;
  }
  const text = buffer.toString("utf8");
  const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const status = frontmatter?.[1]?.match(/^status:\s*(.+)$/m)?.[1]?.trim().toLowerCase() || "";

  if (
    rel.startsWith("context-packs/")
    && !rel.startsWith("context-packs/experiments/")
    && /offline[-_ ]conceptual|conceptual[-_ ]draft/.test(status)
  ) {
    issues.push(`${rel}: offline conceptual drafts belong under context-packs/experiments/`);
  }

  if (!RETIRED_REFERENCE_ALLOWLIST.has(rel)) {
    for (const retired of RETIRED_REFERENCES) {
      if (hasStandaloneFileReference(text, retired)) issues.push(`${rel}: live reference to retired ${retired}`);
    }
  }

  for (const match of prose.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const parsed = localLinkTarget(match[1]);
    if (!parsed) continue;
    if (parsed.invalidScheme) {
      issues.push(`${rel}: machine-specific file URI '${parsed.target}'`);
      continue;
    }
    const resolved = path.resolve(path.dirname(abs), parsed.target);
    if (!fs.existsSync(resolved)) issues.push(`${rel}: broken local link '${parsed.target}'`);
  }
}

function collectLiveRuntimeReachableModules() {
  const visited = new Set();
  const queue = ["agent_server.mjs", "worker.mjs"];
  const importRe = /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["'](\.[^"']+\.mjs)["']|import\(\s*["'](\.[^"']+\.mjs)["']\s*\)/g;

  while (queue.length > 0) {
    const rel = queue.shift().replace(/\\/g, "/");
    if (visited.has(rel)) continue;
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    visited.add(rel);
    const src = fs.readFileSync(abs, "utf8");
    for (const match of src.matchAll(importRe)) {
      const spec = match[1] || match[2];
      if (!spec) continue;
      const nextRel = path.relative(ROOT, path.resolve(path.dirname(abs), spec)).replace(/\\/g, "/");
      if (!visited.has(nextRel)) queue.push(nextRel);
    }
  }
  return visited;
}

function validateDoctrineToCodeMap(issuesList) {
  const mapPath = path.join(ROOT, "docs/doctrine_to_code_map.md");
  if (!fs.existsSync(mapPath)) return;
  const mapText = fs.readFileSync(mapPath, "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const pkgScripts = pkg.scripts || {};
  const liveModules = collectLiveRuntimeReachableModules();
  const mountedSources = [
    fs.readFileSync(path.join(ROOT, "agent_server.mjs"), "utf8"),
    fs.readFileSync(path.join(ROOT, "lib/dashboard.mjs"), "utf8"),
  ].join("\n");

  for (const line of mapText.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 4) continue;
    const [, statusCell, surfaceCell, cmdCell] = cells;

    // Verify all backticked npm run <script> commands exist in package.json
    for (const cmdMatch of cmdCell.matchAll(/npm run ([a-z0-9:_-]+)/gi)) {
      const scriptName = cmdMatch[1];
      if (!Object.prototype.hasOwnProperty.call(pkgScripts, scriptName)) {
        issuesList.push(`docs/doctrine_to_code_map.md: unknown npm script 'npm run ${scriptName}'`);
      }
    }

    if (statusCell === "`runtime-enforced (live)`") {
      for (const tokenMatch of surfaceCell.matchAll(/`([^`]+)`/g)) {
        const token = tokenMatch[1].trim();
        if (token.endsWith(".mjs")) {
          if (!fs.existsSync(path.join(ROOT, token))) {
            issuesList.push(`docs/doctrine_to_code_map.md: missing live module '${token}'`);
          } else if (!liveModules.has(token)) {
            issuesList.push(`docs/doctrine_to_code_map.md: '${token}' is marked runtime-enforced (live) but is not imported by agent_server.mjs or worker.mjs`);
          }
        } else if (token.startsWith("/")) {
          if (!mountedSources.includes(`"${token}"`) && !mountedSources.includes(`'${token}'`)) {
            issuesList.push(`docs/doctrine_to_code_map.md: route '${token}' is marked runtime-enforced (live) but not mounted in agent_server.mjs or lib/dashboard.mjs`);
          }
        }
      }
    } else if (statusCell.startsWith("`runtime-enforced")) {
      for (const tokenMatch of surfaceCell.matchAll(/`([^`]+\.mjs)`/g)) {
        const token = tokenMatch[1].trim();
        if (!fs.existsSync(path.join(ROOT, token))) {
          issuesList.push(`docs/doctrine_to_code_map.md: missing module '${token}'`);
        }
      }
    }
  }
}

validateDoctrineToCodeMap(issues);

if (issues.length) {
  console.error(`DOC_REFERENCE_CHECK_FAILED\n${issues.map((issue) => `- ${issue}`).join("\n")}`);
  process.exit(1);
}

console.log("DOC_REFERENCE_CHECK_OK required files, retired references, and local links are valid");
