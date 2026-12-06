# Development

[Back to README](../README.md)

Requires Bun 1.3.14, `uv`, Python and `make`. Container tests also require Docker.

## Checks

```sh
make check-production # complete local release gate, including Linux Docker; requires Docker
make check          # formatting, strict TypeScript, unit tests, 3 SQL transports, metadata, stock DuckDB
make test-production # authenticated HTTP, isolated credentials, concurrent clients, slow calls, shutdown
make test-replicas   # two workers, separate SQLite files, shared signing key, no session affinity
make test-docker    # actual Linux DuckDB against the production image, using offline fixtures
make test-duckdb    # stock DuckDB 2.0.1 + signed VGI from query_farm, offline API fixture
make test-live      # 4 production API calls; prompts for a key if the environment lacks one
make package       # optional standalone binary; Bun can run the TypeScript directly
uv run --with duckdb==2.0.1 python ci/verify-duckdb.py --worker /absolute/path/to/binary
```

`make check` uses Haybarn 2.0.1rc3's SQLLogicTest runner over stdio, `launch:` Unix sockets,
and HTTP. The separate `make test-duckdb` uses stock DuckDB 2.0.1. Both use offline fixtures;
the fixture deliberately returns a rate limit once per logical request in SQL tests.
The required gates preserve the starter's additional recipe tests.

`vgi-worker.json` holds fourteen portable SQL assertions. To also run the VGI skill's
bundled verifier with the same managed fixture:

```sh
uv run --with duckdb==2.0.1 python ci/verify-duckdb.py \
  --skill-verifier /absolute/path/to/vgi-worker/scripts/verify_worker.py
```

Metadata examples that call the API are descriptive, not executed by default. A catalog
example binds the search schema with `LIMIT 0` without credentials or charges. Optional L3 agent checks in
`vgi-agent-tests.yaml` call production and require a key. SQL tests cover list arguments
because the pinned TypeScript SDK client's generic argument serializer does not encode
JavaScript arrays as Arrow lists; DuckDB's SQL list binding does.

See [VALIDATION.md](../VALIDATION.md) for the recorded engines, dependencies and results.

## Project and provenance

`src/api.ts` implements HTTP/authentication; `src/functions.ts` defines the four SQL
functions and typed schemas. `src/catalog.ts` assembles discovery metadata from
`src/meta.ts`. `test/mock_api/specstream.py` is the offline HTTP fixture.

Initialized from [Query-farm/vgi-starter-typescript](https://github.com/Query-farm/vgi-starter-typescript),
revision `0df9d374915bde9ed9608b9cce1952443a203676` (template 1.4.1).
Resolved dependencies: `@query-farm/vgi` 0.52.1, `@query-farm/vgi-rpc` 0.30.1,
and `@query-farm/apache-arrow` 21.1.1. Their starter constraints and lockfile are preserved.
Run `make template-diff` to review upstream changes before upgrading the SDK.
