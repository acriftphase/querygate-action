#!/usr/bin/env node
/**
 * QueryGate GitHub Action — Thin public CI client (zero proprietary engine code).
 * Calls the private hosted QueryGate Streamable HTTP MCP service (/mcp) and
 * posts empirical lock, relfilenode rewrite, and EXPLAIN regression PR checks.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const COMMENT_MARKER = "<!-- querygate-pr-comment -->";
const MAX_MIGRATION_BYTES = 262_144; // 256 KiB cap matching backend safety limit
const MAX_SCHEMA_BYTES = 524_288; // 512 KiB baseline schema cap
const MAX_FILES = 15;
const REQUEST_TIMEOUT_MS = 45_000;

const DEFAULT_GLOBS = [
  "supabase/migrations/**/*.sql",
  "prisma/migrations/**/*.sql",
  "drizzle/**/*.sql",
  "db/migrations/**/*.sql",
  "migrations/**/*.sql",
  "alembic/versions/**/*.sql",
];
const AUTO_SCHEMA_CANDIDATES = [
  "schema.sql",
  "db/schema.sql",
  "db/structure.sql",
  "supabase/schema.sql",
];

function getInput(name, fallback = "") {
  const key = `INPUT_${name.replace(/[^a-zA-Z0-9_]/g, "_").toUpperCase()}`;
  const altKey = `INPUT_${name.replace(/-/g, "_").toUpperCase()}`;
  return (process.env[key] ?? process.env[altKey] ?? fallback).trim();
}

export function redactSecrets(text, apiKey = "") {
  let out = String(text ?? "");
  if (apiKey) {
    out = out.split(apiKey).join("***REDACTED***");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***REDACTED***");
  return out;
}

export function sanitizeMarkdownCell(value, maxLen = 240) {
  let cleaned = String(value ?? "")
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();
  if (cleaned.length > maxLen) {
    cleaned = `${cleaned.slice(0, maxLen - 3)}...`;
  }
  return cleaned;
}

export function resolveSafeWorkspacePath(workspaceDir, relOrSubpath) {
  if (!relOrSubpath || typeof relOrSubpath !== "string") {
    throw new Error("Empty workspace path rejected.");
  }
  if (relOrSubpath.includes("\0") || path.isAbsolute(relOrSubpath)) {
    throw new Error(`Unsafe path outside workspace rejected: ${sanitizeMarkdownCell(relOrSubpath, 120)}`);
  }
  const rootReal = fs.realpathSync(workspaceDir);
  const candidate = path.resolve(rootReal, relOrSubpath);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
    throw new Error(`Path traversal outside workspace rejected: ${sanitizeMarkdownCell(relOrSubpath, 120)}`);
  }
  if (!fs.existsSync(candidate)) {
    throw new Error(`Referenced file does not exist: ${sanitizeMarkdownCell(relOrSubpath, 120)}`);
  }
  const resolvedReal = fs.realpathSync(candidate);
  if (resolvedReal !== rootReal && !resolvedReal.startsWith(rootReal + path.sep)) {
    throw new Error(`Symlink target outside workspace rejected: ${sanitizeMarkdownCell(relOrSubpath, 120)}`);
  }
  const stat = fs.statSync(resolvedReal);
  if (!stat.isFile()) {
    throw new Error(`Expected regular file inside workspace: ${sanitizeMarkdownCell(relOrSubpath, 120)}`);
  }
  return { resolvedReal, size: stat.size };
}

function readSafeUtf8File(workspaceDir, relPath, maxBytes, label) {
  const { resolvedReal, size } = resolveSafeWorkspacePath(workspaceDir, relPath);
  if (size > maxBytes) {
    throw new Error(
      `${label} '${sanitizeMarkdownCell(relPath, 120)}' exceeds ${Math.round(maxBytes / 1024)} KiB safety limit (${size} bytes).`
    );
  }
  const buf = fs.readFileSync(resolvedReal);
  if (buf.includes(0)) {
    throw new Error(`${label} '${sanitizeMarkdownCell(relPath, 120)}' appears to be binary (NUL byte detected).`);
  }
  return buf.toString("utf-8");
}

function writeActionOutput(entries) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const body = Object.entries(entries)
    .map(([k, v]) => `${k}=${String(v).replace(/[\r\n]+/g, " ")}`)
    .join("\n");
  fs.appendFileSync(outPath, `${body}\n`);
}

function isForkPullRequest() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath && fs.existsSync(eventPath)) {
    try {
      const ev = JSON.parse(fs.readFileSync(eventPath, "utf-8"));
      const headRepo = ev?.pull_request?.head?.repo?.full_name;
      const baseRepo = ev?.pull_request?.base?.repo?.full_name;
      if (headRepo && baseRepo && headRepo !== baseRepo) return true;
      if (ev?.pull_request?.head?.repo?.fork === true) return true;
    } catch {
      // ignore malformed event payload
    }
  }
  return false;
}

function globToRegex(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.+/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`);
}

function listAllFiles(rootDir, rootReal = fs.realpathSync(rootDir), current = rootReal) {
  const out = [];
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".venv") continue;
    if (entry.isSymbolicLink()) continue; // never follow symlinks during scan
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      out.push(...listAllFiles(rootDir, rootReal, full));
    } else if (entry.isFile()) {
      out.push(path.relative(rootReal, full).split(path.sep).join("/"));
    }
  }
  return out;
}

export function discoverMigrationFiles(workspaceDir, globs, baseRef = "") {
  const matchers = globs.map(globToRegex);
  const matches = (rel) => matchers.some((rx) => rx.test(rel));

  let changed = [];
  if (baseRef) {
    try {
      const diffOut = execFileSync(
        "git",
        ["diff", "--name-only", "--diff-filter=AMR", `${baseRef}...HEAD`],
        { cwd: workspaceDir, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }
      );
      changed = diffOut
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && matches(s) && fs.existsSync(path.join(workspaceDir, s)));
    } catch {
      changed = [];
    }
  }
  if (changed.length > 0) return { files: changed.sort(), source: "git_diff" };

  const all = listAllFiles(workspaceDir).filter(matches).sort();
  return { files: all, source: "glob_scan" };
}

function parseSqlQueries(rawSql) {
  return rawSql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("--"))
    .slice(0, 20);
}

export function parseOptionalJsonMap(raw, label) {
  if (!raw) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON for '${label}': expected a JSON object mapping table names to numbers.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid '${label}': expected a plain JSON object (e.g. '{"orders": 500}').`);
  }
  return parsed;
}

function parseMcpBody(text, contentType = "") {
  if (!text) return null;
  if (contentType.includes("text/event-stream") || text.includes("\ndata:") || text.startsWith("data:")) {
    const events = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const chunk = line.slice(5).trim();
        if (chunk && chunk !== "[DONE]") {
          try {
            events.push(JSON.parse(chunk));
          } catch {
            // ignore non-json event chunks
          }
        }
      }
    }
    return events[events.length - 1] ?? null;
  }
  return JSON.parse(text);
}

async function callQueryGateMcp({ endpoint, apiKey, args }) {
  let parsedUrl;
  try {
    parsedUrl = new URL(endpoint);
  } catch {
    throw new Error("Invalid endpoint URL.");
  }
  if (!["https:", "http:"].includes(parsedUrl.protocol)) {
    throw new Error("Endpoint protocol must be https or http.");
  }

  const cleanUrl = endpoint.replace(/\/+$/, "");
  const mcpUrl = cleanUrl.endsWith("/mcp") ? cleanUrl : `${cleanUrl}/mcp`;
  const baseHeaders = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };

  const initRes = await fetch(mcpUrl, {
    method: "POST",
    headers: baseHeaders,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "querygate-github-action", version: "0.2.3" },
      },
    }),
  });
  if (!initRes.ok) {
    const body = redactSecrets(await initRes.text(), apiKey).slice(0, 300);
    throw new Error(`QueryGate initialize failed (HTTP ${initRes.status}): ${body}`);
  }
  const sessionId = initRes.headers.get("mcp-session-id") || initRes.headers.get("Mcp-Session-Id");
  const sessionHeaders = {
    ...baseHeaders,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  };

  // Send initialized notification per MCP Streamable HTTP lifecycle (best effort)
  await fetch(mcpUrl, {
    method: "POST",
    headers: sessionHeaders,
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
  }).catch(() => {});

  const callRes = await fetch(mcpUrl, {
    method: "POST",
    headers: sessionHeaders,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "check_migration_safety", arguments: args },
    }),
  });
  const callText = await callRes.text();
  if (!callRes.ok) {
    throw new Error(`QueryGate tools/call failed (HTTP ${callRes.status}): ${redactSecrets(callText, apiKey).slice(0, 400)}`);
  }
  const rpc = parseMcpBody(callText, callRes.headers.get("content-type") || "");
  if (rpc?.error) {
    throw new Error(`QueryGate RPC error: ${redactSecrets(JSON.stringify(rpc.error), apiKey)}`);
  }
  const sc = rpc?.result?.structuredContent;
  const unwrappedSc = sc && !sc.verdict && sc.result && typeof sc.result === "object" ? sc.result : sc;
  if (unwrappedSc && typeof unwrappedSc === "object") {
    if (rpc?.result?.isError || unwrappedSc.error) {
      throw new Error(`QueryGate tool error: ${redactSecrets(JSON.stringify(unwrappedSc), apiKey)}`);
    }
    return unwrappedSc;
  }
  const contentText = rpc?.result?.content?.[0]?.text;
  if (contentText) {
    const parsed = JSON.parse(contentText);
    const out = parsed && !parsed.verdict && parsed.result && typeof parsed.result === "object" ? parsed.result : parsed;
    if (rpc?.result?.isError || out?.error) {
      throw new Error(`QueryGate tool error: ${redactSecrets(JSON.stringify(out), apiKey)}`);
    }
    return out;
  }
  throw new Error("Unexpected empty response from QueryGate MCP server.");
}

function stripSqlComments(sql) {
  return String(sql ?? "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ");
}

export function runLocalStaticPreview(migrationSql, { pgVersion = 16 } = {}) {
  const cleaned = stripSqlComments(migrationSql).trim();
  const upper = cleaned.replace(/\s+/g, " ").toUpperCase();
  const findings = [];

  const hasLockTimeout = /\bSET\s+(?:LOCAL\s+)?LOCK_TIMEOUT\b/i.test(upper);
  const isAlterType = /\bALTER\s+TABLE\s+[\w."]+\s+ALTER\s+COLUMN\s+[\w."]+\s+(?:SET\s+DATA\s+)?TYPE\s+(?:BIGINT|INT8|NUMERIC|DECIMAL|TEXT|TIMESTAMPTZ|JSONB)\b/i.test(
    upper
  );
  const isVolatileDefault = /\bALTER\s+TABLE\s+[\w."]+\s+ADD\s+(?:COLUMN\s+)?[\w."]+[^;]*\bDEFAULT\s+(?:GEN_RANDOM_UUID|UUID_GENERATE_V4|RANDOM|CLOCK_TIMESTAMP|NOW)\s*\(/i.test(
    upper
  );
  const isLegacyConstDefault =
    Number(pgVersion) <= 10 &&
    /\bALTER\s+TABLE\s+[\w."]+\s+ADD\s+(?:COLUMN\s+)?[\w."]+[^;]*\bNOT\s+NULL\s+DEFAULT\b/i.test(upper);

  if (isAlterType || isVolatileDefault || isLegacyConstDefault) {
    const cause = isAlterType
      ? "ALTER COLUMN TYPE on non-binary-coercible types typically triggers a physical table rewrite under ACCESS EXCLUSIVE."
      : isVolatileDefault
        ? "Volatile DEFAULT expression evaluates per existing row and typically triggers a physical table rewrite under ACCESS EXCLUSIVE."
        : "PostgreSQL <= 10 physically rewrites existing rows on ADD COLUMN ... NOT NULL DEFAULT.";
    findings.push({
      severity: "CRITICAL",
      rule_id: "QG004",
      verification_source: "STATIC_PREVIEW_NO_KEY",
      message: `${cause} Add a free MCPIZE_API_KEY to prove relfilenode rewrites and check child FK mismatches (QGE005) inside live PostgreSQL.`,
      remediation_sql: "Use expand-and-contract: add nullable column, backfill in batches, validate constraint, swap cleanly.",
    });
  }

  if (/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(upper) && !/\bCONCURRENTLY\b/i.test(upper)) {
    findings.push({
      severity: "CRITICAL",
      rule_id: "QG001",
      verification_source: "STATIC_PREVIEW_NO_KEY",
      message: "CREATE INDEX without CONCURRENTLY acquires a SHARE lock blocking INSERT, UPDATE, and DELETE writes until completion.",
      remediation_sql: "Use CREATE INDEX CONCURRENTLY outside an explicit transaction block.",
    });
  }

  if (/\bADD\s+CONSTRAINT\b[^;]*\bFOREIGN\s+KEY\b/i.test(upper) && !/\bNOT\s+VALID\b/i.test(upper)) {
    findings.push({
      severity: "CRITICAL",
      rule_id: "QG005",
      verification_source: "STATIC_PREVIEW_NO_KEY",
      message: "Adding a FOREIGN KEY without NOT VALID holds SHARE ROW EXCLUSIVE locks on both tables across full validation.",
      remediation_sql: "Add the foreign key with NOT VALID first, then run VALIDATE CONSTRAINT separately.",
    });
  }

  if (/\bALTER\s+COLUMN\s+[\w."]+\s+SET\s+NOT\s+NULL\b/i.test(upper) && !/\bNOT\s+VALID\b/i.test(upper)) {
    findings.push({
      severity: "HIGH",
      rule_id: "QG003",
      verification_source: "STATIC_PREVIEW_NO_KEY",
      message: "SET NOT NULL performs a full table scan under ACCESS EXCLUSIVE unless a validated CHECK constraint already exists.",
      remediation_sql: "Add CHECK (col IS NOT NULL) NOT VALID, run VALIDATE CONSTRAINT, then SET NOT NULL (PG 12+).",
    });
  }

  if (/\bDROP\s+INDEX\b/i.test(upper) && !/\bCONCURRENTLY\b/i.test(upper)) {
    findings.push({
      severity: "HIGH",
      rule_id: "QG008",
      verification_source: "STATIC_PREVIEW_NO_KEY",
      message: "DROP INDEX without CONCURRENTLY acquires ACCESS EXCLUSIVE on the parent table.",
      remediation_sql: "Use DROP INDEX CONCURRENTLY and verify BEFORE/AFTER EXPLAIN plans with a free MCPIZE_API_KEY.",
    });
  }

  if (/\bDROP\s+INDEX\s+CONCURRENTLY\b/i.test(upper)) {
    findings.push({
      severity: "MEDIUM",
      rule_id: "QG_STATIC_BLIND_SPOT",
      verification_source: "STATIC_PREVIEW_NO_KEY",
      message: "Static preview cannot run EXPLAIN to detect if dropping this index turns hot SELECT queries into Sequential Scans.",
      remediation_sql: "Add free MCPIZE_API_KEY + queries-file to diff BEFORE/AFTER PostgreSQL EXPLAIN (FORMAT JSON) plans.",
    });
  }

  if (/\bALTER\s+TABLE\b/i.test(upper) && !hasLockTimeout && !/\bVALIDATE\s+CONSTRAINT\b/i.test(upper)) {
    findings.push({
      severity: "HIGH",
      rule_id: "QG007",
      verification_source: "STATIC_PREVIEW_NO_KEY",
      message: "ALTER TABLE without SET lock_timeout can queue behind long-running queries and stall incoming reads/writes.",
      remediation_sql: "Prepend SET lock_timeout = '1500ms'; and handle clean retries.",
    });
  }

  const hasCritical = findings.some((f) => f.severity === "CRITICAL");
  const hasHigh = findings.some((f) => f.severity === "HIGH");
  const hasMedium = findings.some((f) => f.severity === "MEDIUM");

  return {
    verdict: hasCritical ? "FAIL" : hasHigh || hasMedium ? "WARN" : "PASS",
    risk_score_0_100: hasCritical ? 85 : hasHigh ? 60 : hasMedium ? 30 : 0,
    execution_mode_used: "LOCAL_STATIC_PREVIEW_NO_KEY",
    observed_locks: [],
    observed_table_rewrites: [],
    compound_risk_assessments: [],
    query_plan_regressions: [],
    findings,
  };
}

export function shouldFailCi(results, failOn) {
  const rank = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1, NONE: 0 };
  const threshold = { critical: 4, high: 3, medium: 2, none: 99 }[failOn.toLowerCase()] ?? 3;
  if (threshold >= 99) return false;
  for (const r of results) {
    if (r.verdict === "FAIL" && threshold <= 3) return true;
    for (const f of r.findings || []) {
      if ((rank[String(f.severity || "").toUpperCase()] ?? 0) >= threshold) return true;
    }
    for (const reg of r.query_plan_regressions || []) {
      if ((reg.cost_ratio ?? 1.0) >= 1.5 && threshold <= 3) return true;
    }
  }
  return false;
}

export function formatPrMarkdown(entries, { mode, pgVersion, source, keylessPreview = false }) {
  const isKeyless =
    keylessPreview || entries.some((e) => e?.result?.execution_mode_used === "LOCAL_STATIC_PREVIEW_NO_KEY");
  const lines = [
    COMMENT_MARKER,
    isKeyless
      ? "## QueryGate PostgreSQL Migration Safety Report *(Keyless Static Preview)*"
      : "## QueryGate PostgreSQL Migration Safety Report",
    "",
    isKeyless
      ? `- **Engine Scope:** Local Static DDL Preview (\`api-key\` omitted; no live PostgreSQL execution, \`pg_version=${Number(pgVersion) || 16}\`, \`discovery=${sanitizeMarkdownCell(source, 32)}\`).`
      : `- **Engine Scope:** Empirical ephemeral PostgreSQL (\`pg_version=${Number(pgVersion) || 16}\`, \`mode=${sanitizeMarkdownCell(mode, 32)}\`) + static AST (\`discovery=${sanitizeMarkdownCell(source, 32)}\`).`,
    "- **Production Credentials:** None required (all checks run offline or inside isolated ephemeral Postgres sandboxes).",
    "",
  ];
  for (const { file, result } of entries) {
    const safeFile = sanitizeMarkdownCell(file, 160);
    const safeVerdict = sanitizeMarkdownCell(result.verdict, 16);
    const safeScore = Number(result.risk_score_0_100 ?? 0);
    const safeMode = sanitizeMarkdownCell(result.execution_mode_used, 40);
    const entryIsKeyless = result.execution_mode_used === "LOCAL_STATIC_PREVIEW_NO_KEY";
    lines.push(`### \`${safeFile}\` — Verdict: \`${safeVerdict}\` (Risk: \`${safeScore}/100\`, Evidence: \`${safeMode}\`)`);
    const rewrites = (result.observed_table_rewrites || []).filter((rw) => rw.rewritten !== false);
    const locks = result.observed_locks || [];
    const compounds = result.compound_risk_assessments || [];
    const findings = result.findings || [];
    const plans = result.query_plan_regressions || [];

    if (entryIsKeyless) {
      lines.push(
        "- **Empirical PostgreSQL Sandbox:** *Not executed (keyless preview mode)* — live `pg_locks` trace, physical `relfilenode` table-rewrite proof (`QGE004`), referencing FK type-mismatch (`QGE005`), and BEFORE/AFTER `EXPLAIN` plan diffs require a free `MCPIZE_API_KEY`."
      );
    } else {
      lines.push(
        `- **Observed \`pg_locks\` (${locks.length}):** ${
          locks.length
            ? locks
                .map(
                  (l) =>
                    `\`${sanitizeMarkdownCell(l.lock_mode, 48)}\` on \`${sanitizeMarkdownCell(l.relation, 80)}\` [OBSERVED_POSTGRES_EXECUTION]`
                )
                .join(", ")
            : "None captured"
        }`
      );
      lines.push(
        `- **Observed Table Rewrites (${rewrites.length}):** ${
          rewrites.length
            ? rewrites
                .map(
                  (rw) =>
                    `\`${sanitizeMarkdownCell(rw.table_name || rw.table, 80)}\` \`relfilenode ${sanitizeMarkdownCell(rw.relfilenode_before, 32)} -> ${sanitizeMarkdownCell(rw.relfilenode_after, 32)}\` [OBSERVED_POSTGRES_EXECUTION]`
                )
                .join(", ")
            : "None"
        }`
      );
    }
    if (compounds.length > 0) {
      lines.push(
        `- **Compound Lock + Rewrite Risk (${compounds.length}):** ${compounds
          .map(
            (c) =>
              `\`${sanitizeMarkdownCell(c.table_name, 80)}\` (\`${sanitizeMarkdownCell(c.lock_mode || "ACCESS EXCLUSIVE", 32)}\` + rewrite, Scale: \`${sanitizeMarkdownCell(c.estimated_scale_tier || "UNKNOWN", 16)}\`) [${sanitizeMarkdownCell(c.rewrite_verification_source || "OBSERVED_POSTGRES_EXECUTION", 32)} rewrite / ${sanitizeMarkdownCell(c.estimated_production_impact_source || "STATIC_ESTIMATE", 32)} impact]`
          )
          .join("; ")}`
      );
    }
    if (plans.length > 0) {
      lines.push(
        `- **EXPLAIN Plan Impacts (${plans.length}):** ${plans
          .map((p) => {
            const qLabel = sanitizeMarkdownCell(p.query_label || p.query_preview || p.query || "query", 90);
            const bCost = Number(p.before_total_cost ?? p.before_cost ?? 0).toFixed(2);
            const aCost = Number(p.after_total_cost ?? p.after_cost ?? 0).toFixed(2);
            const ratio = Number(p.cost_ratio ?? 1).toFixed(2);
            return `\`${qLabel}\` (\`${bCost} -> ${aCost}\`, \`${ratio}x\`) [${sanitizeMarkdownCell(p.verification_source || "OBSERVED_POSTGRES_EXECUTION", 40)}]`;
          })
          .join("; ")}`
      );
    }
    if (findings.length > 0) {
      lines.push("", "| Severity | Rule | Evidence | Detail & Safer Rewrite |", "|---|---|---|---|");
      for (const f of findings.slice(0, 12)) {
        const sev = sanitizeMarkdownCell(f.severity, 20);
        const rule = sanitizeMarkdownCell(f.rule_id, 48);
        const src = sanitizeMarkdownCell(f.verification_source || "STATIC_ESTIMATE", 40);
        const msg = sanitizeMarkdownCell(f.message || "", 260);
        const rawFix =
          f.remediation_sql ||
          (Array.isArray(f.remediation_steps) ? f.remediation_steps[0] : "") ||
          f.safe_rewrite ||
          f.remediation ||
          "";
        const fix = sanitizeMarkdownCell(rawFix, 200);
        lines.push(`| \`${sev}\` | \`${rule}\` | \`${src}\` | ${msg}${fix ? ` *(Fix: ${fix})*` : ""} |`);
      }
    }
    lines.push("");
  }
  if (isKeyless) {
    lines.push(
      "> **Unlock Empirical PostgreSQL Sandbox Verification (Free Tier: 20 calls/mo · Pro $15/mo):** Static regex preview cannot prove physical `relfilenode` rewrites (`QGE004`), suppress metadata-only false positives (`VARCHAR` widenings), catch referencing `INT -> BIGINT` foreign-key mismatches (`QGE005`), or diff BEFORE/AFTER `EXPLAIN (FORMAT JSON)` query plans. Add a free `MCPIZE_API_KEY` from [MCPize QueryGate](https://mcpize.com/mcp/querygate?utm_source=github_action&utm_medium=pr_comment&utm_campaign=keyless_upgrade).",
      ""
    );
  }
  lines.push(
    "---",
    "*Advisory check by [QueryGate](https://mcpize.com/mcp/querygate) (AlphaLab / Rift Phase). Synthetic stats differ from production skew; verify before production deploy.*"
  );
  return lines.join("\n");
}

async function upsertPrComment(markdown) {
  const token = process.env.GITHUB_TOKEN;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !eventPath || !repo || !fs.existsSync(eventPath)) return false;
  const ev = JSON.parse(fs.readFileSync(eventPath, "utf-8"));
  const prNum = ev?.pull_request?.number;
  if (!prNum) return false;
  const apiBase = process.env.GITHUB_API_URL || "https://api.github.com";
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "querygate-action/0.2.3",
  };
  const commentsRes = await fetch(`${apiBase}/repos/${repo}/issues/${prNum}/comments?per_page=100`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (commentsRes.ok) {
    const comments = await commentsRes.json();
    const existing = comments.find((c) => String(c.body || "").includes(COMMENT_MARKER));
    if (existing) {
      await fetch(`${apiBase}/repos/${repo}/issues/comments/${existing.id}`, {
        method: "PATCH",
        headers,
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ body: markdown }),
      });
      return true;
    }
  }
  await fetch(`${apiBase}/repos/${repo}/issues/${prNum}/comments`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ body: markdown }),
  });
  return true;
}

export async function main() {
  const workspaceDir = process.env.GITHUB_WORKSPACE || process.cwd();
  const apiKey = getInput("api-key", process.env.MCPIZE_API_KEY || "");
  if (apiKey && process.env.GITHUB_ACTIONS === "true") {
    console.log(`::add-mask::${apiKey}`);
  }

  const endpoint = getInput("endpoint", process.env.QUERYGATE_ENDPOINT || "https://querygate.mcpize.run");
  const pgVersion = Number.parseInt(getInput("pg-version", "16"), 10) || 16;
  const mode = getInput("mode", "auto");
  const failOn = getInput("fail-on", "high");
  const postComment = getInput("post-pr-comment", "true").toLowerCase() === "true";
  const allowForkSkip = getInput("allow-fork-skip", "true").toLowerCase() !== "false";

  let keylessPreview = false;
  if (!apiKey && endpoint.includes("mcpize.run")) {
    if (allowForkSkip && isForkPullRequest()) {
      console.log(
        "QueryGate: Skipping live API check on untrusted fork pull request because secrets are withheld by GitHub Actions."
      );
      writeActionOutput({ verdict: "SKIPPED", "report-path": "" });
      return 0;
    }
    if (mode.toLowerCase() === "sandbox") {
      throw new Error(
        "mode='sandbox' requires input 'api-key' (get a free 20-call/mo key at https://mcpize.com/mcp/querygate, or use default mode='auto' for keyless static preview)."
      );
    }
    keylessPreview = true;
    console.log(
      "QueryGate: No api-key provided — running zero-key local static DDL preview. Add a free MCPIZE_API_KEY from https://mcpize.com/mcp/querygate to unlock empirical PG sandbox (pg_locks, relfilenode, QGE005 FK mismatch, EXPLAIN diffs)."
    );
  }

  try {
    const globInput = getInput("migration-paths", "");
    const globs = globInput ? globInput.split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_GLOBS;

    let baseRef = process.env.QUERYGATE_GIT_BASE || "";
    if (!baseRef && process.env.GITHUB_BASE_REF) {
      baseRef = `origin/${process.env.GITHUB_BASE_REF}`;
    }
    const { files, source } = discoverMigrationFiles(workspaceDir, globs, baseRef);

    if (files.length === 0) {
      console.log("QueryGate: No matching migration SQL files detected; passing cleanly.");
      writeActionOutput({ verdict: "PASS", "report-path": "" });
      return 0;
    }

    let schemaPath = getInput("schema-file", "");
    let baselineSchemaSql;
    if (schemaPath) {
      baselineSchemaSql = readSafeUtf8File(workspaceDir, schemaPath, MAX_SCHEMA_BYTES, "Schema file");
    } else {
      const autoCand = AUTO_SCHEMA_CANDIDATES.find((c) => fs.existsSync(path.join(workspaceDir, c)));
      if (autoCand) {
        baselineSchemaSql = readSafeUtf8File(workspaceDir, autoCand, MAX_SCHEMA_BYTES, "Auto-detected schema file");
      }
    }

    const queriesPath = getInput("queries-file", "");
    const workloadQueries = queriesPath
      ? parseSqlQueries(readSafeUtf8File(workspaceDir, queriesPath, MAX_SCHEMA_BYTES, "Queries file"))
      : undefined;
    const tableSizeMb = parseOptionalJsonMap(getInput("table-size-mb", ""), "table-size-mb");
    const tableRowEstimates = parseOptionalJsonMap(getInput("table-row-estimates", ""), "table-row-estimates");

    const migrationBatch = files.slice(0, MAX_FILES).map((relFile) => ({
      relFile,
      migrationSql: readSafeUtf8File(workspaceDir, relFile, MAX_MIGRATION_BYTES, "Migration file"),
    }));

    const entries = [];
    for (const { relFile, migrationSql } of migrationBatch) {
      const result = keylessPreview
        ? runLocalStaticPreview(migrationSql, { pgVersion })
        : await callQueryGateMcp({
            endpoint,
            apiKey,
            args: {
              migration_sql: migrationSql,
              ...(baselineSchemaSql ? { baseline_schema_sql: baselineSchemaSql } : {}),
              ...(workloadQueries && workloadQueries.length > 0 ? { workload_queries: workloadQueries } : {}),
              ...(tableSizeMb ? { table_size_mb: tableSizeMb } : {}),
              ...(tableRowEstimates ? { table_row_estimates: tableRowEstimates } : {}),
              pg_version: pgVersion,
              mode,
            },
          });
      entries.push({ file: relFile, result });
    }

    const markdown = formatPrMarkdown(entries, { mode, pgVersion, source, keylessPreview });
    const reportFile = path.join(workspaceDir, "querygate-pr-report.md");
    fs.writeFileSync(reportFile, markdown, "utf-8");
    console.log(markdown);

    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
    }
    if (postComment) {
      await upsertPrComment(markdown);
    }

    const verdicts = entries.map((e) => e.result.verdict);
    const overallVerdict = verdicts.includes("FAIL") ? "FAIL" : verdicts.includes("WARN") ? "WARN" : "PASS";
    writeActionOutput({ verdict: overallVerdict, "report-path": "querygate-pr-report.md" });

    return shouldFailCi(entries.map((e) => e.result), failOn) ? 1 : 0;
  } catch (err) {
    throw new Error(redactSecrets(err?.message || err, apiKey));
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntrypoint) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      const apiKey = getInput("api-key", process.env.MCPIZE_API_KEY || "");
      console.error(`QueryGate Action error: ${redactSecrets(err?.message || err, apiKey)}`);
      process.exit(1);
    });
}
