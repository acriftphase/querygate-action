# QueryGate PostgreSQL PR Guard (`acriftphase/querygate-action`)

> **Zero-credential empirical PostgreSQL migration safety on every Pull Request.**  
> Automatically detects changed SQL migrations (Supabase, Prisma, Drizzle, Alembic, and raw PostgreSQL `.sql`), traces actual `pg_locks` and `pg_class.relfilenode` table rewrites inside an isolated ephemeral PostgreSQL sandbox, diffs `EXPLAIN (FORMAT JSON)` query plans, and posts actionable PR comments.

---

## 3-Minute Quickstart

1. **Get your QueryGate API key** on [MCPize QueryGate](https://mcpize.com/mcp/querygate?utm_source=github_action&utm_medium=readme&utm_campaign=onboarding):
   - **Free:** `$0/month` (100 verification calls/month)
   - **Pro:** `$29/month` (2,500 calls/month)
   - **Team:** `$49/month` (10,000 calls/month)
2. **Add repository secret:** In GitHub go to **Settings -> Secrets and variables -> Actions -> New repository secret** and save `MCPIZE_API_KEY`.
3. **Add workflow file:** Copy [`examples/workflow.yml`](./examples/workflow.yml) (uses `acriftphase/querygate-action@v0.2.1`) to `.github/workflows/querygate.yml`.

## Stack Examples

| Stack | Default Paths Detected | Copy-Ready Workflow |
|---|---|---|
| **Supabase** | `supabase/migrations/**/*.sql` (+ `supabase/schema.sql`) | [`examples/supabase.yml`](./examples/supabase.yml) |
| **Prisma** | `prisma/migrations/**/*.sql` | [`examples/prisma.yml`](./examples/prisma.yml) |
| **Drizzle** | `drizzle/**/*.sql` | [`examples/drizzle.yml`](./examples/drizzle.yml) |
| **PostgreSQL SQL + EXPLAIN** | `db/migrations/**/*.sql`, `migrations/**/*.sql`, `schema.sql`, `queries.sql` | [`examples/postgres-sql.yml`](./examples/postgres-sql.yml) |
| **Multi-framework / Auto** | Supabase, Prisma, Drizzle, Alembic, generic `.sql` | [`examples/workflow.yml`](./examples/workflow.yml) |

## What This Action Verifies (Empirical + Static)

- **Observed inside Isolated Ephemeral PostgreSQL (`OBSERVED_POSTGRES_EXECUTION`):**
  - Actual `pg_locks` held during DDL execution (`ACCESS EXCLUSIVE`, `SHARE UPDATE EXCLUSIVE`, etc.)
  - Physical table rewrites detected via `pg_class.relfilenode` before/after OID diffs (`ALTER COLUMN TYPE`, `CLUSTER`, etc.)
  - BEFORE vs AFTER `EXPLAIN (FORMAT JSON)` plan shifts and cost ratios across optional `queries-file` workloads (`DROP INDEX`, seq scan regressions)
- **Static AST Rules (`STATIC_ESTIMATE` via `libpg_query`):**
  - Missing `CONCURRENTLY` / missing `lock_timeout`, transaction-wrapped concurrent index builds, volatile `NOT NULL` defaults
- **No Production Credentials Accepted:** Never pass your production database URL. Only schema DDL, changed migration SQL, and optional read-only workload `SELECT`s are evaluated inside disposable containers with zero retention.

## Security Model & GitHub Policy Compliance

- **Minimum Permissions:** Requires only `contents: read` (plus `pull-requests: write` when `post-pr-comment: "true"`).
- **Untrusted Fork Pull Requests:** Standard `pull_request` workflows automatically withhold `MCPIZE_API_KEY` on external forks. By default (`allow-fork-skip: "true"`), QueryGate logs an informational notice and exits cleanly (`verdict=SKIPPED`) instead of failing or exposing secrets. **NEVER use `pull_request_target` with checkout of untrusted PR head code.**
- **Secret Masking & Path Safety:** Emits `::add-mask::`, redacts tokens from errors, enforces workspace `realpath` containment against `..` and symlink escapes, caps migration payloads at `256 KiB` (up to `15` changed files per run), and sanitizes untrusted SQL/filenames before rendering Markdown PR comments.
- **External SaaS Billing Compliance:** This thin Action connects to the hosted QueryGate SaaS API (`https://querygate.mcpize.run/mcp`) using the customer's own MCPize subscription key rather than GitHub Marketplace paid checkout.
- **Advisory Disclaimer:** Synthetic sandbox statistics differ from production row counts and data skew; always review DDL plans before deploying to production.

## Documentation & Links

- Full CI/CD Documentation: https://acriftphase.github.io/alphalab-docs/querygate/github-actions-ci.html
- Head-to-Head Benchmarks vs Static SQL Linters: https://acriftphase.github.io/alphalab-docs/querygate/querygate-vs-static-sql-linters.html
- Live Hosted Server & API Keys: https://mcpize.com/mcp/querygate

*AlphaLab (a commercial division of Rift Phase) — thin client licensed under [MIT](./LICENSE).*
