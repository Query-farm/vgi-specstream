<p align="center">
  <a href="https://query.farm">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/logo/wordmark-dark.svg">
      <img src="https://query.farm/media-kit/logo/wordmark-light.svg" alt="Query.Farm" width="300">
    </picture>
  </a>
</p>

<h1 align="center">Search the Web and Read Pages with SpecStream in DuckDB</h1>

<p align="center">
  <a href="https://github.com/Query-farm/vgi-specstream/actions/workflows/ci.yml"><img src="https://github.com/Query-farm/vgi-specstream/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Query-farm/vgi-specstream/releases/latest"><img src="https://img.shields.io/github/v/release/Query-farm/vgi-specstream?sort=semver&color=45632F" alt="Latest release"></a>
  <a href="https://query.farm/products/orchard/connectors/specstream/"><img src="https://img.shields.io/badge/docs-Orchard-D9A441" alt="Documentation on Orchard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-blue" alt="License: 0BSD"></a>
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/shields/vgi-worker.svg" alt="vgi worker: query.farm" height="20"></a>
</p>

<p align="center"><b>vgi-specstream</b> · a <a href="https://query.farm/vgi/">VGI</a> worker by <a href="https://query.farm">Query.Farm</a></p>

[SpecStream](https://specstream.ai/) web search and page extraction as SQL. Search for
ranked sources, read pages as Markdown, text or HTML, and join the results with your
own data in DuckDB. Written in TypeScript and powered by [VGI](https://query.farm/vgi/).

<p align="center">
  <a href="https://query.farm/products/orchard/connectors/specstream/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/products/orchard/orchard-banner-dark.png">
      <img src="https://query.farm/media-kit/products/orchard/orchard-banner-light.png" alt="SpecStream documentation on Orchard: functions, credentials and runnable SQL examples" width="640">
    </picture>
  </a>
</p>

## Quick start

Requires **DuckDB 2.0.1** and **Bun 1.3.14**. From this checkout, install dependencies:

```sh
make build
```

Then, in DuckDB, pass your SpecStream API key directly in `ATTACH`:

```sql
SET allow_extension_repositories = 'allowed';

CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
    WITH PREFIX 'https://duckdb-extensions.query.farm';

INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'specstream' AS specstream (
  TYPE vgi,
  LOCATION '/absolute/path/to/vgi-specstream/bin/vgi-specstream-worker',
  API_KEY 'your-specstream-api-key'
);

-- Find sources on the web.
SELECT rank, title, url, snippet
FROM specstream.main.web_search('DuckDB SQL', num := 3)
ORDER BY rank;

-- Read a page as Markdown.
SELECT title, text
FROM specstream.main.read('https://example.com/')
WHERE status = 'ok';

-- Extract several pages in one request.
SELECT url, title, text
FROM specstream.main.extract_pages(
  ['https://example.com/', 'https://duckdb.org/'],
  output_format := 'text'
)
WHERE status = 'ok'
ORDER BY url;
```

Replace `LOCATION` with your checkout's absolute path. The launcher runs the TypeScript
with Bun. Optional [release executables](https://github.com/Query-farm/vgi-specstream/releases)
run without Bun; use the executable's absolute path as `LOCATION`.
For HTTP and Docker, see [Deployment](docs/deployment.md).

## Credentials

`API_KEY` sets the SpecStream credential for that attachment. VGI encrypts this
secret option and redacts it in catalog discovery. The worker does not log keys;
SQL containing a key can still appear in your client's query history.

To use a **DuckDB secret** instead, omit `API_KEY` and select a named secret:

```sql
ATTACH 'specstream' AS research (
  TYPE vgi,
  LOCATION '/absolute/path/to/vgi-specstream/bin/vgi-specstream-worker',
  SECRET_NAME 'specstream_credentials'
);

-- ATTACH registers the specstream secret type. Create the secret before querying.
CREATE SECRET specstream_credentials (
  TYPE specstream,
  API_KEY 'your-specstream-api-key'
);

SELECT rank, title, url
FROM research.main.web_search('DuckDB SQL', num := 3)
ORDER BY rank;
```

| Credential source | Behavior |
| --- | --- |
| `ATTACH ... API_KEY` | Uses that key for this attachment. |
| `ATTACH ... SECRET_NAME` | Uses the named DuckDB secret of type `specstream`. Mutually exclusive with `API_KEY`. |
| A resolved `specstream` secret | Used when neither attach option is supplied. Multiple matches require `SECRET_NAME`. |
| `SPECSTREAM_API_KEY` | Optional worker environment fallback when no attach credential or secret is supplied. |

Invalid explicit credentials and missing named secrets fail without falling back to
another account. Credentials are resolved per query and isolated between attachments.
For an authenticated HTTP worker, `BEARER_TOKEN` grants access to the worker;
`API_KEY` remains your SpecStream credential.

## Functions

All functions are in `specstream.main` and return typed SQL rows.

| Function | Purpose |
| --- | --- |
| `web_search(query, num := 10, page := 1, speed := 'fast', passages := false)` | Ranked sources, snippets and optional answers. |
| `custom_search(query, num := 10, start_index := 1)` | Google Custom Search compatible results. |
| `read(url, output_format := 'markdown')` | Extract one page or document. |
| `extract_pages(urls, output_format := 'markdown')` | Extract up to twenty URLs in one request. |

Each invocation can spend SpecStream credit. Pagination is explicit and results are
not cached; save results in a table to reuse them. `price_usd`, when provided, is the
whole request's price repeated on each row—do not sum it across rows. SQL `LIMIT`
does not reduce the upstream request. See the [SQL reference](docs/reference.md)
for arguments, result columns, pagination, extraction statuses and error handling.

## Documentation

- **[Orchard: Search the Web and Read Pages with SpecStream](https://query.farm/products/orchard/connectors/specstream/)**: setup, credentials and the complete SQL catalog.
- [SQL reference](docs/reference.md): functions, arguments, columns and examples.
- [Deployment](docs/deployment.md): HTTP, Docker, configuration and multiple replicas.
- [Release integrity](docs/releases.md): checksums, signatures and build provenance.
- [Development](docs/development.md) and [validation results](VALIDATION.md): checks and recorded results.
- [SpecStream API documentation](https://specstream.ai/docs) and [connector issues](https://github.com/Query-farm/vgi-specstream/issues).
- [What is VGI?](https://query.farm/vgi/): the protocol connecting this worker to DuckDB.

<p align="center">
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="VGI: Vector Gateway Interface" width="160"></a>
</p>

## Development

```sh
make test-unit               # Bun unit tests
make test-sql                # SQL tests through Haybarn (stdio)
make test-sql TRANSPORT=http # HTTP SQL tests; launch is also supported
make test-duckdb             # Stock DuckDB 2.0.1 with offline fixtures
make check                   # Formatting, types, unit, SQL and metadata checks
make check-production        # Full release gate, including replicas and Linux Docker
```

These checks use dummy credentials. `make test-live` separately runs four production
API calls and spends credit. See [Development](docs/development.md) for prerequisites
and additional commands.

## License

0BSD, see [LICENSE](LICENSE). Written by [Query.Farm](https://query.farm).

Copyright 2026 Query Farm LLC - https://query.farm
