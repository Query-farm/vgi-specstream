# Validation record

Verified on 2026-12-06 on macOS ARM64, Linux ARM64 (Docker), and GitHub-hosted Linux
AMD64 and Windows AMD64 runners. The supported stock
DuckDB target is **2.0.1**, with signed VGI extension `9773130dde` from `query_farm`.
Validated profiles include one worker and two workers behind a round-robin proxy. Remote deployments require
a TLS reverse proxy. Tests exercised HTTP on private loopback networks; a public TLS
deployment has not been provisioned.

## Provenance

- Implementation: TypeScript, Bun 1.3.14; a standalone executable is optional.
- Starter: `https://github.com/Query-farm/vgi-starter-typescript`.
- Starter revision: `0df9d374915bde9ed9608b9cce1952443a203676`, template 1.4.1.
- Initialized once with `make init NAME=specstream`; upstream remote removed.
- Dependencies: `@query-farm/vgi` 0.52.1, `@query-farm/vgi-rpc` 0.30.1,
  `@query-farm/apache-arrow` 21.1.1, TypeScript 5.9.3.
- Starter SDK constraints and lockfile retained. Private GitHub remote: `Query-farm/vgi-specstream`; service hosting has not been deployed.

## Release gates

| Check | Result |
| --- | --- |
| Starter baseline `make check` before adaptation | Passed |
| `make check-production` (includes `make check`) | Passed |
| [GitHub CI, commit `5be8bad`](https://github.com/Query-farm/vgi-specstream/actions/runs/47675994644) | All 10 jobs passed: TypeScript, unit tests, format/lint, metadata, Linux/Windows SQL, stock DuckDB, Docker and replicas |
| Biome and strict `tsc --noEmit` | Passed |
| Bun unit/subprocess tests | 20 passed, 121 assertions |
| Haybarn 2.0.1rc3 SQLLogicTest, stdio | 145 assertions, 3 files, zero skips |
| Haybarn 2.0.1rc3 SQLLogicTest, launch | 145 assertions, 3 files, zero skips |
| Haybarn 2.0.1rc3 SQLLogicTest, HTTP | 109 assertions, 2 files, zero skips |
| Windows AMD64 SQLLogicTest in GitHub CI | 145 assertions over stdio and 109 over HTTP, zero skips |
| Stock DuckDB 2.0.1 fixture assertions | 14 passed; also passed separately with ATTACH keys and named secrets |
| VGI skill bundled verifier, stock DuckDB 2.0.1 | 14 passed during initial implementation |
| Metadata structural and behavioral checks | 100/100, zero findings, L1 and L2 |
| `bun audit --json` | No advisories reported (`{}`); not a guarantee against unknown vulnerabilities |
| Stock DuckDB credential/security checks | Passed over stdio and authenticated HTTP |
| Concurrent account isolation | 8 clients × 25 queries = 200 queries, on both macOS and Linux |
| Two independent HTTP replicas | 200 queries / 8 clients passed; 503 HTTP requests per replica, separate SQLite, shared signing key, no affinity |
| Slow HTTP response | 11-second upstream response succeeded on both platforms |
| Active-request SIGTERM drain | Active 11-second query finished; local worker then exited with status 0 |
| Linux container | Stock Linux DuckDB 2.0.1 queried all four functions successfully |
| Container restrictions | UID 1000, read-only root, writable tmpfs, no capabilities, no-new-privileges, 1 GiB / 2 CPU limits |
| Container shutdown and logs | Exit status 0; no test credentials in worker logs; no OOM kill |
| Optional macOS standalone artifact | Rebuilt from hardened source and verified from a temporary directory |
| Production API checks | All four functions passed with both ATTACH API_KEY and named secrets |
| `git diff --check` and source live-key scan | Passed |

Concurrency uses independent DuckDB connections, two upstream accounts, and a mixture
of direct attachment keys and named secrets. All four SQL functions run repeatedly.
The fixture rejects a credential belonging to the wrong account. Credential tests also
cover explicit-over-default precedence, missing/deleted secrets without fallback,
invalid keys, mixed-case secret names, catalog redaction and failed-attachment isolation.
Unit tests cover response byte caps, slow response bodies, request concurrency caps,
HTTP authentication policy, malformed API payloads, idempotent retries and credential
redaction. SQL fixtures inject a rate limit once per logical request in the base suite.

The HTTP tests check unauthorized calls return 401, authenticated calls succeed, and
health checks need no upstream API credit. They deliberately supply a wrong environment
fallback key so successful attachment/secret queries demonstrate credential precedence.
Docker checks use the actual production image, not a substitute development server.

L2 executes only the `ORDER BY rank LIMIT 0` example: it binds the schema without API
calls. L3 agent simulation and Orchard hosting have not been run. GitHub Actions verified
Linux AMD64 (all three SQL transports, stock DuckDB 2.0.1, Docker and replicas) and Windows
AMD64 (stdio and HTTP SQL). Release artifacts and multi-architecture images are produced
by the [release workflows](https://github.com/Query-farm/vgi-specstream/actions); their run
results record publication status separately from this source validation. Two replicas were verified on both macOS and Linux with separate
SQLite files and the same signing key. The current functions keep no application state in
`BoundStorage`; their continuation
state travels in signed cursors. Future uses of shared function state or blob externalization
require a backend accessible to every replica. A hosted multi-machine deployment remains
a separate operational check.

## Live SpecStream verification

Keys were entered through a hidden terminal prompt and held only in test-process memory
or its environment. No live key was saved in repository files, manifests or build artifacts.
For attachment and named-secret checks, the worker's environment API key was removed.

| Credential source | Engine | Functions | Elapsed | API-reported cost |
| --- | --- | --- | --- | --- |
| `ATTACH API_KEY` | DuckDB 2.0.1 | All four passed | 11.306 s | $0.0044 |
| `CREATE SECRET` + `SECRET_NAME` | DuckDB 2.0.1 | All four passed | 8.302 s | $0.0044 |

Each run returned three native search sources ($0.001), three compatible search results
($0.001), one successful page read ($0.0008), and two successful batch reads ($0.0016).
The two hardening smoke runs cost **$0.0088**. Earlier smoke runs cost $0.0088, making
**$0.0176** across the recorded development runs. The earliest historical run used the
skill's old 2.0.0 default; all current commands, CI and release verification use 2.0.1.
These elapsed times measure individual smoke runs, not total implementation time.

## Reproduce

```sh
make check-production             # offline, includes the Linux container test
make test-replicas                # two workers, 200 queries, no session affinity
make lint-explain LINT_ARGS=''     # no-charge L2 metadata check
bun audit --json

# Explicitly paid checks; each prompts for a key if none is in the environment.
uv run --with duckdb==2.0.1 python ci/verify-duckdb.py --live --auth-mode attach
uv run --with duckdb==2.0.1 python ci/verify-duckdb.py --live --auth-mode secret

# Optional standalone packaging.
make package
uv run --with duckdb==2.0.1 python ci/verify-duckdb.py \
  --worker /absolute/path/to/vgi-specstream/dist/vgi-specstream-worker --auth-mode attach
```

The optional artifact is `dist/vgi-specstream-darwin-arm64.tar.gz`. It contains the
executable, README and license and needs no development `node_modules` or Bun install.
Compiled builds disable automatic dotenv and bunfig loading; the TypeScript launcher
also disables automatic dotenv loading.

See [README.md](README.md) for tested SQL, credential precedence, production configuration,
TLS proxy requirements, limits, health checks, restart and rotation behavior. The
self-contained fourteen-query fixture manifest is `vgi-worker.json`.
