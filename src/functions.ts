/** Search and page extraction, emitted as typed Arrow batches. */
import {
  attachOptions,
  batchFromColumns,
  bool,
  defineTableFunction,
  FunctionStability,
  float64,
  int64,
  list,
  schema,
  type TableBindParams,
  utf8,
  type VgiSchema,
} from "@query-farm/vgi";
import {
  ApiError,
  credentialOptions,
  type JsonObject,
  object,
  objects,
  requestJson,
  resolveToken,
  SECRET_TYPE,
} from "./api.ts";
import { column, objectTags } from "./meta.ts";

const requestColumns = [
  column("request_id", utf8(), "SpecStream request identifier; shared by all rows in this request."),
  column("took_ms", int64(), "API elapsed milliseconds for the whole request, repeated on each row."),
  column("price_usd", float64(), "Whole-request price in USD, repeated per row; do not sum this column."),
];
export const SEARCH_SCHEMA = schema([
  column("rank", int64(), "One-based result position across pages, using the requested page size.", false),
  column("url", utf8(), "Source page URL.", false),
  column("title", utf8(), "Source page title.", false),
  column("snippet", utf8(), "Search result snippet.", false),
  column("site", utf8(), "Source hostname when provided."),
  column("published", utf8(), "Publication date as supplied by SpecStream; precision may vary."),
  column("read_at", utf8(), "Source read time as supplied by SpecStream."),
  column("cited", bool, "Whether the answer cites this source; NULL when unavailable."),
  column("excerpt", utf8(), "Extracted passage text, when returned."),
  column("next_page", int64(), "Next page to request explicitly; NULL at the end."),
  column("answer_json", utf8(), "Answer object as JSON; NULL for fast searches or absent answers."),
  column("source_json", utf8(), "Complete source object as JSON, including optional highlights and metadata.", false),
  ...requestColumns,
]);
export const CUSTOM_SCHEMA = schema([
  column("rank", int64(), "One-based result position starting at start_index.", false),
  column("title", utf8(), "Search result title.", false),
  column("link", utf8(), "Result URL in Google's compatible response format.", false),
  column("display_link", utf8(), "Display hostname when returned."),
  column("snippet", utf8(), "Plain-text search result snippet."),
  column("next_start", int64(), "Next startIndex from queries.nextPage; NULL at the end."),
  column("item_json", utf8(), "Complete Google-compatible item as JSON, preserving pagemap and image fields.", false),
  ...requestColumns,
]);
export const EXTRACT_SCHEMA = schema([
  column("url", utf8(), "URL associated with the extraction result; NULL if unavailable."),
  column("status", utf8(), "ok, blocked, not_found, empty, unsupported, invalid_url, or failed.", false),
  column("title", utf8(), "Page title, or NULL when unavailable."),
  column("text", utf8(), "Extracted content in output_format; may be empty when extraction failed.", false),
  column("text_truncated", bool, "Whether the provider truncated the extracted content."),
  column("published", utf8(), "Publication date as supplied by the provider."),
  column("read_from", utf8(), "Retrieval source, such as live, site, archive, html, or pdf."),
  column("captured_at", utf8(), "Archive capture timestamp, when available."),
  column("reason", utf8(), "Per-page failure reason, when provided."),
  column("result_json", utf8(), "Complete extracted page object as JSON.", false),
  ...requestColumns,
]);

function text(value: unknown, label: string, required = false): string | null {
  if (value == null && !required) return null;
  if (typeof value !== "string") throw new ApiError(`Malformed SpecStream response: ${label} must be a string`);
  return value;
}
function integer(value: unknown, label: string): bigint | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ApiError(`Malformed SpecStream response: ${label} must be an integer`);
  }
  return BigInt(value);
}
function boolean(value: unknown, label: string): boolean | null {
  if (value == null) return null;
  if (typeof value !== "boolean") throw new ApiError(`Malformed SpecStream response: ${label} must be boolean`);
  return value;
}
function requestMeta(data: JsonObject): JsonObject {
  const price = data.price_usd;
  if (price != null && (typeof price !== "number" || !Number.isFinite(price) || price < 0)) {
    throw new ApiError("Malformed SpecStream response: price_usd must be a nonnegative number");
  }
  return {
    request_id: text(data.request_id, "request_id"),
    took_ms: integer(data.took_ms, "took_ms"),
    price_usd: price ?? null,
  };
}
function batch(rows: JsonObject[], outputSchema: VgiSchema) {
  return batchFromColumns(
    Object.fromEntries(outputSchema.fields.map((f) => [f.name, rows.map((r) => r[f.name] ?? null)])),
    outputSchema,
  );
}
function requiredArgs(args: object, raw: { positional: unknown[]; named: Map<string, unknown> }): void {
  if ([...Object.values(args), ...raw.positional, ...raw.named.values()].some((value) => value == null))
    throw new ApiError("Arguments cannot be NULL");
}
function queryText(query: string): void {
  if (typeof query !== "string" || !query.trim() || query.length > 2000) {
    throw new ApiError("query must contain 1 to 2000 characters and cannot be blank or NULL");
  }
}
export function pageUrls(urls: string[]): string[] {
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > 20) {
    throw new ApiError("urls must contain 1 to 20 HTTP(S) URLs and cannot be NULL");
  }
  for (const value of urls) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ApiError("Each URL must be an absolute HTTP(S) URL, not NULL");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new ApiError("Each URL must use HTTP(S) without embedded credentials");
    }
  }
  return [...new Set(urls)];
}

/** Normalize one native search page. An empty sources array emits no rows. */
export function searchRows(body: JsonObject, page: number, num: number): JsonObject[] {
  const data = object(body.data, "data");
  const meta = requestMeta(data);
  const next = integer(data.next_page, "next_page");
  if (next !== null && (next <= BigInt(page) || next > 10n)) throw new ApiError("Malformed SpecStream next_page");
  return objects(data.sources, "sources").map((source, i) => ({
    ...meta,
    rank: BigInt((page - 1) * num + i + 1),
    url: text(source.url, "url", true),
    title: text(source.title, "title", true),
    snippet: text(source.snippet, "snippet", true),
    site: text(source.site, "site"),
    published: text(source.published, "published"),
    read_at: text(source.read_at, "read_at"),
    cited: boolean(source.cited, "cited"),
    excerpt: text(source.excerpt, "excerpt"),
    next_page: next,
    answer_json: data.answer == null ? null : JSON.stringify(data.answer),
    source_json: JSON.stringify(source),
  }));
}

export function customRows(body: JsonObject, start: number): JsonObject[] {
  const queries = body.queries == null ? {} : object(body.queries, "queries");
  const nextPages = queries.nextPage == null ? [] : objects(queries.nextPage, "queries.nextPage");
  const next = integer(nextPages[0]?.startIndex, "startIndex");
  if (next !== null && next <= BigInt(start)) throw new ApiError("Malformed SpecStream next_start");
  const meta = requestMeta(body.specstream == null ? {} : object(body.specstream, "specstream"));
  // Google omits items entirely for zero results.
  return objects(body.items === undefined ? [] : body.items, "items").map((item, i) => ({
    ...meta,
    rank: BigInt(start + i),
    title: text(item.title, "title", true),
    link: text(item.link, "link", true),
    display_link: text(item.displayLink, "displayLink"),
    snippet: text(item.snippet, "snippet"),
    next_start: next,
    item_json: JSON.stringify(item),
  }));
}

export function extractRows(body: JsonObject): JsonObject[] {
  const data = object(body.data, "data");
  const meta = requestMeta(data);
  return objects(data.results, "results").map((result) => ({
    ...meta,
    url: text(result.url, "url"),
    status: text(result.status, "status", true),
    title: text(result.title, "title"),
    text: text(result.text, "text", true),
    text_truncated: boolean(result.text_truncated, "text_truncated"),
    published: text(result.published, "published"),
    read_from: text(result.read_from, "read_from"),
    captured_at: text(result.captured_at, "captured_at"),
    reason: text(result.reason, "reason"),
    result_json: JSON.stringify(result),
  }));
}

const authDocs =
  " Authenticate with ATTACH API_KEY or SECRET_NAME, a DuckDB secret of TYPE specstream, or SPECSTREAM_API_KEY. " +
  "NULL or invalid arguments fail before HTTP. Missing optional result fields are SQL NULL. " +
  "API errors fail the query. price_usd is the entire request cost repeated on each row; do not sum it. " +
  "No automatic pagination. Each SQL invocation can incur charges; materialize results for reuse.";

function tags(title: string, category: "search" | "extract", description: string, output: VgiSchema) {
  return {
    ...objectTags({
      title,
      category,
      keywords: `specstream, ${category}, web, api, search engine, markdown, source urls`,
      docLlm: description + authDocs,
      docMd: `## ${title}\n\n${description}\n\n${authDocs}`,
    }),
    "vgi.result_columns_schema": JSON.stringify(
      output.fields.map((f) => ({
        name: f.name,
        type:
          f.name === "cited" || f.name === "text_truncated"
            ? "BOOLEAN"
            : ["rank", "next_page", "next_start", "took_ms"].includes(f.name)
              ? "BIGINT"
              : f.name === "price_usd"
                ? "DOUBLE"
                : "VARCHAR",
        description: f.metadata.get("comment"),
      })),
    ),
  };
}

/** Ask only for the credential selected by this attachment. */
function lookupCredentials(p: TableBindParams<unknown>) {
  const options = credentialOptions(attachOptions(p.bindCall.attach_opaque_data));
  if (p.resolvedSecretsProvided || options.api_key != null) return {};
  return {
    lookupSecretTypes: [SECRET_TYPE],
    ...(typeof options.secret_name === "string" ? { lookupNames: [options.secret_name] } : {}),
  };
}

interface Once {
  done: boolean;
}
interface SearchArgs {
  query: string;
  num: bigint;
  page: bigint;
  speed: string;
  passages: boolean;
}
export const webSearch = defineTableFunction<SearchArgs, Once>({
  name: "web_search",
  description: "Search the live web with SpecStream and return ranked sources from one page",
  args: { query: utf8(), num: int64(), page: int64(), speed: utf8(), passages: bool },
  argDefaults: { num: 10, page: 1, speed: "fast", passages: false },
  argDocs: {
    query: "Nonblank search query, maximum 2,000 characters; supports site: and other search operators.",
    num: "Requested results, 1 to 100. Larger pages cost more.",
    page: "Page number, 1 to 10; fetch next_page explicitly.",
    speed: "fast (default) returns snippets; default also produces answers and reads sources at a higher price.",
    passages: "Include relevant page passages; requires speed := 'default'.",
  },
  argConstraints: { num: { ge: 1, le: 100 }, page: { ge: 1, le: 10 }, speed: { choices: ["fast", "default"] } },
  onBind: (p) => {
    requiredArgs(p.args, p.bindCall.arguments);
    queryText(p.args.query);
    if (p.args.passages && p.args.speed !== "default") throw new ApiError("passages requires speed := 'default'");
    return { outputSchema: SEARCH_SCHEMA, ...lookupCredentials(p) };
  },
  stability: FunctionStability.VOLATILE,
  maxWorkers: 1,
  initialState: () => ({ done: false }),
  process: async (p, state, out) => {
    if (state.done) {
      out.finish();
      return;
    }
    const { query, num, page, speed, passages } = p.args;
    const body = await requestJson(
      "/v1/web-search",
      resolveToken(p.secrets, credentialOptions(attachOptions(p.initCall.bind_call.attach_opaque_data))),
      {
        q: query,
        num: Number(num),
        page: Number(page),
        speed,
        passages,
      },
    );
    const rows = searchRows(body, Number(page), Number(num));
    if (rows.length) out.emit(batch(rows, p.outputSchema));
    state.done = true;
    out.finish();
  },
  tags: tags(
    "Web Search",
    "search",
    "web_search(query, num := 10, page := 1, speed := 'fast', passages := false) " +
      "returns ranked source URLs, titles, snippets and optional source details. Follow next_page manually. " +
      "Use speed := 'default' for answer_json and passages. Empty results produce zero rows.",
    SEARCH_SCHEMA,
  ),
  examples: [
    {
      sql: "SELECT rank, title, url FROM specstream.main.web_search('DuckDB VGI', num := 5) ORDER BY rank",
      description: "Find five pages about DuckDB VGI using fast search",
    },
    {
      sql: "SELECT site, count(*) AS results FROM specstream.main.web_search('Apache Arrow', num := 10) GROUP BY site ORDER BY results DESC, site",
      description: "Count search sources by site",
    },
  ],
});

interface CustomArgs {
  query: string;
  num: bigint;
  start_index: bigint;
}
export const customSearch = defineTableFunction<CustomArgs, Once>({
  name: "custom_search",
  description: "Read one page of SpecStream's Google Custom Search compatible results",
  args: { query: utf8(), num: int64(), start_index: int64() },
  argDefaults: { num: 10, start_index: 1 },
  argDocs: {
    query: "Nonblank search query, maximum 2,000 characters.",
    num: "Results to request, 1 to 10.",
    start_index: "One-based starting result position; use next_start to request another page.",
  },
  argConstraints: { num: { ge: 1, le: 10 }, start_index: { ge: 1, le: 100 } },
  onBind: (p) => {
    requiredArgs(p.args, p.bindCall.arguments);
    queryText(p.args.query);
    return { outputSchema: CUSTOM_SCHEMA, ...lookupCredentials(p) };
  },
  stability: FunctionStability.VOLATILE,
  maxWorkers: 1,
  initialState: () => ({ done: false }),
  process: async (p, state, out) => {
    if (state.done) {
      out.finish();
      return;
    }
    const body = await requestJson(
      "/customsearch/v1",
      resolveToken(p.secrets, credentialOptions(attachOptions(p.initCall.bind_call.attach_opaque_data))),
      {
        q: p.args.query,
        num: Number(p.args.num),
        start: Number(p.args.start_index),
      },
    );
    const rows = customRows(body, Number(p.args.start_index));
    if (rows.length) out.emit(batch(rows, p.outputSchema));
    state.done = true;
    out.finish();
  },
  tags: tags(
    "Google Compatible Search",
    "search",
    "custom_search(query, num := 10, start_index := 1) returns " +
      "rank, title, link, display_link, snippet and item_json from GET /customsearch/v1. Authentication uses a bearer " +
      "header. An absent items field means zero rows. Follow next_start manually; this route uses fast search.",
    CUSTOM_SCHEMA,
  ),
  examples: [
    {
      sql: "SELECT rank, title, link FROM specstream.main.custom_search('DuckDB SQL', num := 3) ORDER BY rank",
      description: "Read three Google-compatible search results",
    },
  ],
});

interface ReadArgs {
  url: string;
  output_format: string;
}
interface ExtractArgs {
  urls: string[];
  output_format: string;
}
const formatDocs = "Content format: markdown (default), text, or html.";
const formatConstraint = { choices: ["markdown", "text", "html"] };

export const readPage = defineTableFunction<ReadArgs, Once>({
  name: "read",
  description: "Read one web page or document as clean Markdown, plain text, or HTML",
  args: { url: utf8(), output_format: utf8() },
  argDefaults: { output_format: "markdown" },
  argDocs: { url: "Absolute HTTP(S) page or document URL; must not contain credentials.", output_format: formatDocs },
  argConstraints: { output_format: formatConstraint },
  onBind: (p) => {
    requiredArgs(p.args, p.bindCall.arguments);
    pageUrls([p.args.url]);
    return {
      outputSchema: EXTRACT_SCHEMA,
      ...lookupCredentials(p),
    };
  },
  stability: FunctionStability.VOLATILE,
  maxWorkers: 1,
  initialState: () => ({ done: false }),
  process: async (p, state, out) => {
    if (state.done) {
      out.finish();
      return;
    }
    const body = await requestJson(
      "/v1/extract",
      resolveToken(p.secrets, credentialOptions(attachOptions(p.initCall.bind_call.attach_opaque_data))),
      {
        urls: [p.args.url],
        format: p.args.output_format,
      },
    );
    const rows = extractRows(body);
    if (rows.length) out.emit(batch(rows, p.outputSchema));
    state.done = true;
    out.finish();
  },
  tags: tags(
    "Read Page",
    "extract",
    "read(url, output_format := 'markdown') calls POST /v1/extract for one URL. " +
      "Use text for plain text or html for HTML. Returns text, title and status, preserving failed pages as rows. " +
      "Filter status = 'ok' for usable content. Use extract_pages for up to 20 URLs in one request.",
    EXTRACT_SCHEMA,
  ),
  examples: [
    {
      sql: "SELECT title, text FROM specstream.main.read('https://duckdb.org/') WHERE status = 'ok'",
      description: "Read the DuckDB homepage as Markdown",
    },
  ],
});

export const extractPages = defineTableFunction<ExtractArgs, Once>({
  name: "extract_pages",
  description: "Extract up to twenty web pages in one SpecStream request, with a status per page",
  args: { urls: list(utf8()), output_format: utf8() },
  argDefaults: { output_format: "markdown" },
  argDocs: {
    urls: "One to twenty absolute HTTP(S) URLs. Duplicates are read once, in first-occurrence order.",
    output_format: formatDocs,
  },
  argConstraints: { output_format: formatConstraint },
  onBind: (p) => {
    requiredArgs(p.args, p.bindCall.arguments);
    pageUrls(p.args.urls);
    return {
      outputSchema: EXTRACT_SCHEMA,
      ...lookupCredentials(p),
    };
  },
  stability: FunctionStability.VOLATILE,
  maxWorkers: 1,
  initialState: () => ({ done: false }),
  process: async (p, state, out) => {
    if (state.done) {
      out.finish();
      return;
    }
    const body = await requestJson(
      "/v1/extract",
      resolveToken(p.secrets, credentialOptions(attachOptions(p.initCall.bind_call.attach_opaque_data))),
      {
        urls: pageUrls(p.args.urls),
        format: p.args.output_format,
      },
    );
    const rows = extractRows(body);
    if (rows.length) out.emit(batch(rows, p.outputSchema));
    state.done = true;
    out.finish();
  },
  tags: tags(
    "Extract Pages",
    "extract",
    "extract_pages(urls, output_format := 'markdown') accepts a `VARCHAR[]` of 1 to 20 " +
      "HTTP(S) URLs, deduplicates them, and sends one POST /v1/extract request. Returns per-page status, text, title, " +
      "published, read_from and captured_at. Failed pages remain rows with status and reason; filter status = 'ok'. " +
      "The returned text follows output_format: markdown, text or html. No per-URL RPC loop.",
    EXTRACT_SCHEMA,
  ),
  examples: [
    {
      sql: "SELECT status, count(*) AS pages FROM specstream.main.extract_pages(['https://duckdb.org/', 'https://arrow.apache.org/']) GROUP BY status ORDER BY status",
      description: "Count successful and unsuccessful page extractions",
    },
  ],
});
