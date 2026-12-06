# SQL reference

[Back to README](../README.md)

All four table functions are in `specstream.main`.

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
