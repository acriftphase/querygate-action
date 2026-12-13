# QueryGate PostgreSQL PR Guard (`acriftphase/querygate-action`)

> **Automated PostgreSQL migration regression detection on every Pull Request (zero production DB credentials).**  
> Automatically detects changed SQL migrations (Supabase, Prisma, Drizzle, Alembic, and raw `.sql`), traces `pg_locks` and `pg_class.relfilenode` rewrites inside an isolated ephemeral PostgreSQL sandbox, diffs `EXPLAIN (FORMAT JSON)` workload plans to catch silent query regressions and suppress metadata-only false positives, and posts actionable PR comments.

---

## 60-Second Quickstart (Copy-Paste to `.github/workflows/querygate.yml`)

```yaml
# Security: Always use pull_request (never pull_request_target with untrusted PR checkout).
name: QueryGate Migration Safety
on:
  pull_request:
    paths:
      - "supabase/migrations/**/*.sql"
      - "prisma/migrations/**/*.sql"
      - "drizzle/**/*.sql"
      - "db/migrations/**/*.sql"
      - "migrations/**/*.sql"
      - "schema.sql"

permissions:
  contents: read
  pull-requests: write

jobs:
  verify-migrations:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: acriftphase/querygate-action@v0.2.3
        with:
          # Optional: omit api-key for instant zero-key local static DDL preview;
          # add free MCPIZE_API_KEY to unlock empirical PG sandbox (pg_locks, relfilenode, QGE005, EXPLAIN).
          api-key: ${{ secrets.MCPIZE_API_KEY }}
          schema-file: schema.sql
          fail-on: high
          # Optional scale context without production DB credentials:
          # table-size-mb: '{"orders": 500}'
          # table-row-estimates: '{"orders": 2000000}'
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

1. **Try instantly with zero setup:** Omit `api-key` to run keyless local static DDL lock/rewrite preview right inside GitHub Actions.
2. **Unlock empirical PostgreSQL sandbox verification:** Get a key on [MCPize QueryGate](https://mcpize.com/mcp/querygate?utm_source=github_action&utm_medium=readme&utm_campaign=onboarding): **Free `$0/mo` (20 calls)** · **Pro `$15/mo` (2,500 calls)** · **Team `$49/mo` (10,000 calls)**, then add it under **Settings -> Secrets and variables -> Actions -> New repository secret** -> `MCPIZE_API_KEY`.

---

## Example Pull Request Output

```markdown
### `supabase/migrations/20261208_alter_customer_id.sql` — Verdict: `FAIL` (Risk: `95/100`, Evidence: `static_and_sandbox`)
- **Observed `pg_locks` (2):** `ACCESS EXCLUSIVE` on `orders` [OBSERVED_POSTGRES_EXECUTION], `ACCESS EXCLUSIVE` on `orders_pkey` [OBSERVED_POSTGRES_EXECUTION]
- **Observed Table Rewrites (1):** `orders` `relfilenode 16402 -> 16415` [OBSERVED_POSTGRES_EXECUTION]
- **Compound Lock + Rewrite Risk (1):** `orders` (`ACCESS EXCLUSIVE` + rewrite, Scale: `LARGE`) [OBSERVED_POSTGRES_EXECUTION rewrite / STATIC_ESTIMATE impact]
- **EXPLAIN Plan Impacts (1):** `query_1` (`104.66 -> 212.00`, `2.03x`) [OBSERVED_POSTGRES_EXECUTION]

| Severity | Rule | Evidence | Detail & Safer Rewrite |
|---|---|---|---|
| `CRITICAL` | `QGE004` | `OBSERVED_POSTGRES_EXECUTION` | Physical relfilenode rewrite (`16402 -> 16415`) on `orders` while holding `ACCESS EXCLUSIVE` (`Scale: LARGE`, duration not predicted). *(Fix: Replace in-place rewrite with expand-and-contract...)* |
| `CRITICAL` | `QG004` | `OBSERVED_POSTGRES_EXECUTION` | PostgreSQL empirically rewrote `orders` under `ACCESS EXCLUSIVE`. *(Fix: Use expand-and-contract...)* |
```

---

## CI Signal-to-Noise &amp; Regression Benchmark vs Static SQL Linters (AlphaLab-Authored 20-Case Suite)

| Verifier | Overall Accuracy | False Positives | Missed Regressions (`FN`) | Catches `DROP INDEX` Plan Regressions? |
|---|---|---|---|---|
| **QueryGate `v0.2.0` (Empirical PG Sandbox + AST)** | **95.0% (`19/20`)** | **1** | **0** | **Yes (`100%` Cat C, estimated planner cost)** |
| Squawk `2.75.0` (Static AST) | 55.0% (`11/20`) | 9 | 0 | No (style advice only, no planner awareness) |
| MigrationPilot `1.6.4` (Static AST) | 60.0% (`12/20`) *(80.0% critical)* | 6 *(2 crit)* | 2 | No (`0` violations on `C01`/`C02`) |

---

## Stack Examples

| Stack | Default Paths Detected | Copy-Ready Workflow |
|---|---|---|
| **Supabase** | `supabase/migrations/**/*.sql` (+ `supabase/schema.sql`) | [`examples/supabase.yml`](./examples/supabase.yml) |
| **Prisma** | `prisma/migrations/**/*.sql` | [`examples/prisma.yml`](./examples/prisma.yml) |
| **Drizzle** | `drizzle/**/*.sql` | [`examples/drizzle.yml`](./examples/drizzle.yml) |
| **PostgreSQL SQL + EXPLAIN** | `db/migrations/**/*.sql`, `migrations/**/*.sql`, `schema.sql`, `queries.sql` | [`examples/postgres-sql.yml`](./examples/postgres-sql.yml) |
| **Multi-framework / Auto** | Supabase, Prisma, Drizzle, Alembic, generic `.sql` | [`examples/workflow.yml`](./examples/workflow.yml) |

## Security Model & External Billing Compliance

- **No Production Credentials Accepted:** Your production database connection string never leaves your infrastructure; only schema DDL, migration SQL, and optional read-only `SELECT` workloads run in disposable unprivileged sandboxes.
- **Minimum Permissions:** Requires only `contents: read` (plus `pull-requests: write` when `post-pr-comment: "true"`).
- **Untrusted Fork Pull Requests:** Standard `pull_request` workflows withhold `MCPIZE_API_KEY` on external forks. By default (`allow-fork-skip: "true"`), QueryGate skips cleanly (`verdict=SKIPPED`, exit `0`). **NEVER use `pull_request_target` with checkout of untrusted PR head code.**
- **Secret Masking & Path Isolation:** Emits `::add-mask::`, redacts Bearer tokens in errors, enforces workspace `realpath` containment against `..` and symlink escapes, caps migrations at `256 KiB` (`15` files max), and sanitizes untrusted text before Markdown output.
- **Advisory Disclaimer:** Synthetic sandbox statistics differ from production row counts and skew; verify DDL plans before production deploy.

## Links & Docs

- Try Static Browser Lock & Rewrite Preview (No Login): https://acriftphase.github.io/alphalab-docs/querygate/checker.html
- Full CI/CD Docs: https://acriftphase.github.io/alphalab-docs/querygate/github-actions-ci.html
- AlphaLab 20-Case Benchmark & Reproducible SQL JSON: https://acriftphase.github.io/alphalab-docs/querygate/pg16-lock-rewrite-benchmark.html
- Supabase / Prisma / Drizzle Guide: https://acriftphase.github.io/alphalab-docs/querygate/supabase-prisma-drizzle-migration-ci-safety.html
- Get API Key: https://mcpize.com/mcp/querygate

*AlphaLab (a commercial division of Rift Phase) — thin Action wrapper licensed under [MIT](./LICENSE).*
