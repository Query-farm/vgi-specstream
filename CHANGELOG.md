# Changelog

## 0.1.1 (2026-12-06)

- Dependency updates:
  - Bump the actions group across 1 directory with 2 updates (#1)
  - Bump the npm group with 5 updates (#2)

## 0.1.0 — 2026-12-06

- Add SpecStream `web_search`, `custom_search`, `read`, and `extract_pages` SQL table functions.
- Add encrypted ATTACH API_KEY, named DuckDB secrets, and environment authentication.
- Add authenticated HTTP, required stable signing keys for shared deployments, request/response
  limits, per-process concurrency caps, bounded shutdown, and slow-request support.
- Add typed output schemas, bounded retries,
  request idempotency and explicit pagination.
- Add offline contract fixtures, all-transport SQL tests, stock DuckDB 2.0.1 verification,
  production smoke checks and an optional standalone executable build.
- Add account-isolation tests with eight concurrent SQL clients, Linux Docker SQL checks
  under a non-root user with a read-only root, and release CI gates.
- Verify two independent HTTP replicas behind a round-robin proxy with a shared signing
  key, separate SQLite files, and no session affinity.

- Add portable, verified Sigstore build-provenance bundles for private releases;
  public releases retain GitHub build-provenance attestations.

Targets: @query-farm/vgi 0.52.1, DuckDB 2.0.1 with signed VGI from query_farm,
Haybarn 2.0.1rc3 for SQLLogicTest, and vgi-lint-check 2.x (unpinned).
