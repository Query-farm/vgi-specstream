# SpecStream VGI worker

Search the live web and read web pages from DuckDB using [SpecStream](https://specstream.ai/).
Written in TypeScript, with Arrow batches carried by [VGI](https://query.farm/vgi/).

| SQL table function | Purpose |
| --- | --- |
| `web_search(query, num := 10, page := 1, speed := 'fast', passages := false)` | One page of ranked search sources, snippets and optional answers |
| `custom_search(query, num := 10, start_index := 1)` | One page of Google Custom Search compatible results |
| `read(url, output_format := 'markdown')` | Extract a single page or document |
| `extract_pages(urls, output_format := 'markdown')` | Extract up to twenty URLs in one request |

## Run locally

Requires Bun 1.3.14 and DuckDB 2.0.1 with the VGI extension. Development checks also require `uv`, Python and `make`.

```sh
make build
export SPECSTREAM_API_KEY='your-key'
```

Start DuckDB from that environment, then run:

```sql
SET allow_extension_repositories = 'allowed';
CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
    WITH PREFIX 'https://duckdb-extensions.query.farm';
INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'specstream' (TYPE vgi,
    LOCATION '/absolute/path/to/vgi-specstream/bin/vgi-specstream-worker');

SELECT rank, title, url
FROM specstream.main.web_search('DuckDB SQL', num := 3)
ORDER BY rank;

SELECT title, text
FROM specstream.main.read('https://example.com/')
WHERE status = 'ok';
```

Change `LOCATION` to your absolute checkout path. The launcher resolves its own directory;
DuckDB can start it from any working directory. Optional standalone builds for Linux,
macOS ARM64 and Windows are distributed through [GitHub Releases](https://github.com/Query-farm/vgi-specstream/releases).
`make package` builds a standalone
`dist/vgi-specstream-worker` for the current host, which works without Bun or `node_modules`.
Use its absolute path as `LOCATION` instead.

## API credentials

Both DuckDB secrets and per-attachment API keys are supported. To use a session secret,
attach first (which registers the `specstream` secret type), then create the secret:

```sql
CREATE SECRET specstream_credentials (TYPE specstream, API_KEY 'your-key');
```

To provide the key directly for one attachment:

```sql
ATTACH 'specstream' AS research (TYPE vgi,
    LOCATION '/absolute/path/to/vgi-specstream/bin/vgi-specstream-worker',
    API_KEY 'your-key');
SELECT rank, title, url FROM research.main.web_search('DuckDB SQL', num := 3);
```

To choose among multiple secrets, use `SECRET_NAME 'specstream_credentials'` in place
of `API_KEY`. The selected secret must exist when a query executes; it can be created
after the first attachment registers the secret type.

Credential priority is explicit `API_KEY` or `SECRET_NAME`, then a resolved DuckDB
`specstream` secret, then `SPECSTREAM_API_KEY` in the worker environment. `API_KEY` and
`SECRET_NAME` are mutually exclusive. Invalid explicit credentials and missing named
secrets fail without falling back to another account. Each query resolves its own
credentials; attachments and concurrent clients never change a global active account.

VGI encrypts secret attachment options and redacts them in catalog discovery. Keys
never enter custom function state, API URLs, or worker diagnostics. SQL statements
containing keys still require the usual care with client query history and logs; use
your secret manager to supply credentials. The launcher disables automatic `.env` loading.

## Search

```sql
-- Materialize results to reuse them without another API request.
CREATE TEMP TABLE sources AS
SELECT * FROM specstream.main.web_search('site:duckdb.org Apache Arrow', num := 10);

SELECT rank, title, url, snippet, next_page FROM sources ORDER BY rank;

-- Request a known next page explicitly; no automatic pagination.
SELECT rank, title, url
FROM specstream.main.web_search('site:duckdb.org Apache Arrow', num := 10, page := 2)
ORDER BY rank;

-- Higher-priced default tier supports answers and passages.
SELECT title, url, excerpt, answer_json, source_json
FROM specstream.main.web_search('What is DuckDB?', speed := 'default', passages := true)
ORDER BY rank;

SELECT rank, title, link, next_start
FROM specstream.main.custom_search('DuckDB SQL', num := 3)
ORDER BY rank;
```

Native search accepts `num` from 1–100, `page` from 1–10, and `speed` of `fast` or
`default`. `passages := true` requires `speed := 'default'`. Query text must be nonblank
and at most 2,000 characters. Search operators such as `site:` pass through unchanged.
The Google-compatible function accepts `num` from 1–10 and `start_index` from 1–100.
`next_page` and `next_start` are provider cursors, or NULL at the end. This connector
never follows them automatically. Results are not cached.

Native output includes `rank`, `url`, `title`, `snippet`, `site`, `published`,
`read_at`, `cited`, `excerpt`, `next_page`, `answer_json`, and `source_json`.
Google-compatible output includes `rank`, `title`, `link`, `display_link`, `snippet`,
`next_start`, and `item_json`. JSON columns preserve optional provider fields such as
highlights, pagemap and image metadata. Dates remain strings because provider precision varies.
An empty search returns zero rows, including when the Google response omits `items`.

## Read pages in batches

```sql
SELECT url, status, title, text
FROM specstream.main.extract_pages(
    ['https://example.com/', 'https://duckdb.org/'],
    output_format := 'text'
)
ORDER BY url;

SELECT title, text
FROM specstream.main.read('https://example.com/', output_format := 'html')
WHERE status = 'ok';
```

`output_format` accepts `markdown`, `text`, or `html`. The `text` column contains
content in that format. A batch must contain 1–20 HTTP(S) URLs; duplicate URLs are read
once in first-occurrence order. URLs containing embedded credentials are rejected.
For larger collections, split URLs into groups of twenty. The batch API uses one HTTP
request, not a request per row. `extract_pages` avoids the reserved SQL keyword `EXTRACT`.

Extraction output includes `url`, `status`, `title`, `text`, `text_truncated`,
`published`, `read_from`, `captured_at`, `reason`, and `result_json`. Failed reads remain
rows with statuses such as `blocked`, `not_found`, `empty`, `unsupported`, `invalid_url`,
or `failed`. Inspect `reason` and filter `status = 'ok'` for usable content.

All functions return `request_id`, `took_ms`, and `price_usd` when supplied by the API.
These describe the **whole HTTP request** and repeat on every result row. Do not sum
`price_usd` across rows. Empty searches have no result row on which to return request metadata.
Each invocation can spend credit; SQL `LIMIT` does not change `num` or reduce a batch's request.

## API contract and errors

Checked against the [OpenAPI contract](https://specstream.ai/openapi.yaml) and current
[search](https://specstream.ai/docs/search-api), [extraction](https://specstream.ai/docs/extract-api),
and [Google compatibility](https://specstream.ai/migrate/google-custom-search) documentation.

- Search uses `POST /v1/web-search` with **`q`**, `num`, `page`, `speed`, and `passages`.
- Both page-reading functions use **`POST /v1/extract`** with `urls` and `format`.
- Google-compatible search uses `GET /customsearch/v1` with `q`, `num`, and `start`.
- Every route uses `Authorization: Bearer`; the Google-compatible API supports this as an alternative to `key=`.

The original partner email mentioned a `query` search field and `/v1/read`; current
published contracts use `q` and `/v1/extract`. No automatic endpoint fallback or
unrequested Deep Search execution is performed.

NULL arguments and invalid inputs fail before making an API request. Optional response
fields become SQL NULL. Malformed responses and API-level failures raise SQL errors.
Authentication, billing and permission failures include HTTP status codes, without
reflecting provider response bodies, request text or credentials into diagnostics.

Each logical request has a 60-second deadline covering connection, response body and retries. HTTP 429 and 5xx responses receive at most two
retries with the same `Idempotency-Key`, honoring Retry-After seconds or HTTP dates.
If Retry-After exceeds thirty seconds or the remaining deadline, the error is returned instead of retrying early.
Ambiguous network failures/timeouts are not retried: the provider might already have
charged the request. HTTP 409 indicates an already-charged idempotency key and is
reported as an error. Redirects are not followed.

For an operator-controlled test service, set `SPECSTREAM_API_BASE_URL` to an HTTPS
origin or a loopback HTTP origin. This is a worker environment setting, not a SQL
argument. The normal default is `https://api.specstream.ai`.

## Verify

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

See [VALIDATION.md](VALIDATION.md) for the recorded engines, dependencies and results.

## HTTP and distribution

```sh
make run-http
# or: bin/vgi-specstream-worker --http --host 127.0.0.1 --port 8000
```

```sql
ATTACH 'specstream' (TYPE vgi, LOCATION 'http://127.0.0.1:8000');
CREATE SECRET specstream_credentials (TYPE specstream, API_KEY 'your-key');
```

For a shared deployment, the worker refuses a non-loopback listener without transport
authentication and a stable signing key. These are **separate from the SpecStream API key**:

```sh
# Generate once, store securely, and inject these variables from your deployment secrets.
export SPECSTREAM_WORKER_TOKEN="$(openssl rand -hex 32)"
export VGI_SIGNING_KEY="$(openssl rand -hex 32)"
docker build -t vgi-specstream:0.1.0 .
docker run -d --name specstream --restart unless-stopped \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --cap-drop ALL --security-opt no-new-privileges --memory 1g --cpus 2 \
  --stop-timeout 250 -p 127.0.0.1:8000:8000 \
  -e SPECSTREAM_WORKER_TOKEN -e VGI_SIGNING_KEY vgi-specstream:0.1.0
```

Put a TLS reverse proxy in front of this loopback listener for remote access. Allow
at least 255 seconds for upstream HTTP responses if using the maximum API deadline.
The image runs TypeScript with pinned Bun 1.3.14 under UID 1000 and keeps SDK transient
SQLite state under `/tmp`. A standalone compiled binary is optional.

```sql
ATTACH 'specstream' (TYPE vgi,
    LOCATION 'https://your-worker.example',
    BEARER_TOKEN 'your-worker-access-token',
    API_KEY 'your-specstream-api-key');
-- Or omit API_KEY and create a TYPE specstream secret after attaching.
```

`BEARER_TOKEN` authenticates DuckDB to the worker; `API_KEY` authenticates the worker
to SpecStream. See [VGI authentication](https://query.farm/vgi/authentication/).
For a service intentionally sharing one SpecStream account, inject `SPECSTREAM_API_KEY`
on the worker. Every authorized caller can then use that account's credit.

| Worker environment | Default / requirement |
| --- | --- |
| `SPECSTREAM_WORKER_TOKEN` | Required outside loopback; 32–4096 non-whitespace ASCII characters; generate a random value |
| `VGI_SIGNING_KEY` | Required for authenticated/shared HTTP; 64 hex characters; retain across restarts |
| `SPECSTREAM_API_KEY` | Optional fallback upstream credential |
| `SPECSTREAM_TIMEOUT_MS` | 60000; range 100–240000; covers retries and response reading |
| `SPECSTREAM_MAX_RESPONSE_BYTES` | 16777216 (16 MiB); range 1024–268435456; decoded response cap |
| `SPECSTREAM_MAX_CONCURRENT_REQUESTS` | 32 per worker process; range 1–256; excess calls fail before reaching SpecStream |
| `SPECSTREAM_API_BASE_URL` | `https://api.specstream.ai`; operator-controlled HTTPS origin, or loopback HTTP for fixtures |
| `VGI_WORKER_SQLITE_PATH` | Docker defaults to `/tmp/vgi-specstream.sqlite`; SDK transient state |

VGI request/upload bodies are capped at 4 MiB. Set response and concurrency caps to
fit the container's memory budget; limits apply per process. No result cache or global
account rate limiter is implemented. Monitor API credit and rate-limit responses.

`HEAD /health` supports liveness checks without API calls. Health indicates that the
worker serves requests, not that an upstream key has credit. SIGTERM stops accepting
connections and allows active requests to finish, with a 250-second maximum grace
period. Use a matching orchestrator stop timeout. Restarting can interrupt an active upstream request. Keep signing keys stable and
do not automatically replay an ambiguous charged failure.
Rotate worker access tokens by updating deployment secrets and reconnecting clients.
Changing the signing key invalidates existing sealed VGI state and requires reattachment.

Two independent worker processes are also verified behind a round-robin proxy with
no session affinity. They share `VGI_SIGNING_KEY` and transport authentication configuration,
while each keeps its own SQLite file. These four functions make one API request and finish;
their continuation state travels in VGI's signed cursor. They do not persist application
state through the SDK-provided `BoundStorage`, so a shared database is not required for
this implementation. Request limits remain per process.

If future functions store cross-worker state through `BoundStorage`, configure its shared
backend (for example the SDK's Cloudflare Durable Object backend). Likewise, any configured
blob externalization must be accessible to every replica. `BoundStorage` scopes state to an
execution; its backend determines whether different worker processes can access that state.
Orchard hosted mode delegates authentication to the SDK (`VGI_ORCHARD_HOSTED=1`);
use its required platform configuration and omit `SPECSTREAM_WORKER_TOKEN`. An actual
Orchard deployment is a separate deployment check. Nothing is published by local tests.

CI runs unit, metadata, all-transport SQL, stock DuckDB, and Linux container tests.
Release workflows gate publication on CI; the Docker publication workflow also tests
the built image before publishing. All automated checks use dummy fixture credentials.

## Release integrity

Each platform archive has a SHA-256 checksum and a Sigstore signature bundle. Private
releases also include a `.provenance.sigstore.json` bundle containing signed SLSA v1
build metadata: the source commit, Bun version, build target, lockfile digest and workflow
run. The release workflow verifies both signatures before uploading. These portable
bundles do not require GitHub's private-repository attestation service and do not claim
an independently assessed SLSA level. Public releases use the shared Query.Farm workflow
and GitHub build-provenance attestations.

For a private v0.1.0 release, verify the downloaded archive and provenance with Cosign:

```sh
archive=vgi-specstream-v0.1.0-osx_arm64.tar.gz
cosign verify-blob --bundle "$archive.cosign.bundle" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/Query-farm/vgi-specstream/\.github/workflows/(release|release-private)\.yml@refs/tags/v0\.1\.0$' \
  "$archive"
cosign verify-blob-attestation --type slsaprovenance1 \
  --bundle "$archive.provenance.sigstore.json" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/Query-farm/vgi-specstream/\.github/workflows/(release|release-private)\.yml@refs/tags/v0\.1\.0$' \
  "$archive"
```

## Project and provenance

`src/api.ts` implements HTTP/authentication; `src/functions.ts` defines the four SQL
functions and typed schemas. `src/catalog.ts` assembles discovery metadata from
`src/meta.ts`. `test/mock_api/specstream.py` is the offline HTTP fixture.

Initialized from [Query-farm/vgi-starter-typescript](https://github.com/Query-farm/vgi-starter-typescript),
revision `0df9d374915bde9ed9608b9cce1952443a203676` (template 1.4.1).
Resolved dependencies: `@query-farm/vgi` 0.52.1, `@query-farm/vgi-rpc` 0.30.1,
and `@query-farm/apache-arrow` 21.1.1. Their starter constraints and lockfile are preserved.
Run `make template-diff` to review upstream changes before upgrading the SDK.

## Support and license

For this connector, use its repository issue tracker once published. For API access
and responses, contact SpecStream. For VGI, see [Query.Farm](https://query.farm/vgi/).
Distributed under the [0BSD license](LICENSE).
