/**
 * Discovery metadata: the one file to edit when you rename or extend the worker.
 *
 * DuckDB, coding agents and the `vgi-lint` metadata checker all read these
 * tags. Keep every object documented and `make lint-explain` stays at 100.
 *
 * - Catalog-level tags (title, license, author, links, long description) live in
 *   `CATALOG_TAGS` below.
 * - Every function carries `objectTags(...)`: a title, a category from
 *   `SCHEMA_CATEGORIES`, search keywords, and LLM- and human-facing docs.
 */

import { field, type VgiDataType, type VgiField } from "@query-farm/vgi";

export const CATALOG_NAME = "specstream";
export const VERSION = "0.1.0";

export const SOURCE_URL = "https://github.com/Query-farm/vgi-specstream";

/**
 * Categories group functions in docs and agent tools. Every object's
 * `vgi.category` must name one of these.
 */
export const SCHEMA_CATEGORIES = [
  { name: "search", title: "Web Search", description: "Ranked sources from live web searches." },
  { name: "extract", title: "Page Extraction", description: "Read web pages and documents as clean content." },
] as const;

export type Category = (typeof SCHEMA_CATEGORIES)[number]["name"];

/** Turn `"a, b, c"` into the JSON array string `vgi.keywords` requires. */
export function keywordsArray(keywords: string): string {
  return JSON.stringify(
    keywords
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  );
}

/** Build the standard per-object discovery tags. */
export function objectTags(opts: {
  title: string;
  category: Category;
  keywords: string;
  docLlm: string;
  docMd: string;
}): Record<string, string> {
  return {
    "vgi.title": opts.title,
    "vgi.category": opts.category,
    "vgi.keywords": keywordsArray(opts.keywords),
    "vgi.doc_llm": opts.docLlm,
    "vgi.doc_md": opts.docMd,
  };
}

/** Build an Arrow field whose `comment` shows up in DuckDB's `DESCRIBE` and agent tools. */
export function column(name: string, type: VgiDataType, comment: string, nullable = true): VgiField {
  return field(name, type, nullable, new Map([["comment", comment]]));
}

export const CATALOG_DOC_LLM =
  "Search the live web and extract page content from SpecStream directly in DuckDB SQL. " +
  "Ranked sources carry titles, snippets, URLs and request metadata. Page reads return clean Markdown, " +
  "plain text or HTML, with a status for each URL. Authentication accepts ATTACH API_KEY or SECRET_NAME, a specstream DuckDB secret " +
  "with API_KEY or the worker environment SPECSTREAM_API_KEY. Calls use paid account credit. " +
  "Search defaults to the fast tier and never follows pagination automatically. Materialize results " +
  "to reuse them. Empty searches return zero rows; invalid or NULL arguments fail before HTTP. " +
  "Missing optional output fields become SQL NULL. Batch extraction reads up to twenty URLs per call.";
export const CATALOG_DOC_MD =
  "# SpecStream for DuckDB\n\n" +
  CATALOG_DOC_LLM +
  "\n\nSearch uses POST /v1/web-search with q; reading uses POST /v1/extract. " +
  "The Google-compatible route is GET /customsearch/v1. All calls authenticate with bearer headers. " +
  "Per-page extraction failures are returned as status rows. API errors fail the SQL query. " +
  "Request identifiers and whole-request prices accompany each result; do not sum repeated prices. " +
  "Use Arrow batches over stdio, Unix sockets or HTTP.\n\n" +
  "See [SpecStream](https://specstream.ai/docs) and [VGI](https://query.farm/vgi/docs/).";
export const CATALOG_COMMENT =
  "Search the live web and read pages through SpecStream from DuckDB, with ranked search sources, " +
  "Google-compatible results and batch extraction into Markdown, plain text or HTML.";
export const SCHEMA_COMMENT = "SpecStream web search and page extraction with typed rows and explicit pagination.";
export const SCHEMA_DOC_LLM = CATALOG_DOC_LLM;
export const SCHEMA_DOC_MD =
  "## Search and read the web\n\n" +
  "Use this schema to discover relevant sources, collect evidence and load web content into analytical tables. " +
  "Search returns ranked sources; extraction returns content with a per-page status.\n\n" +
  "Pagination is explicit, so each invocation makes one logical API request. " +
  "Materialize data before joining or reusing it to control repeat calls. " +
  "Authenticate with ATTACH API_KEY or SECRET_NAME, a SpecStream DuckDB secret, or SPECSTREAM_API_KEY. " +
  "Whole-request cost is repeated on result rows and must not be summed.";
export const AGENT_TEST_TASKS = [
  {
    name: "ranked_sources",
    prompt: "Find the titles and URLs of five fast web search results for DuckDB VGI, ordered by rank.",
  },
  {
    name: "compatible_search",
    prompt: "Find three Google-compatible results for DuckDB SQL, returning rank, title and link.",
  },
  { name: "read_page", prompt: "Read https://duckdb.org/ as Markdown and return title and text for successful pages." },
  {
    name: "batch_extract",
    prompt: "Read https://duckdb.org/ and https://arrow.apache.org/ together; count pages by extraction status.",
  },
];

export const CATALOG_TAGS: Record<string, string> = {
  "vgi.title": "SpecStream Web Search",
  "vgi.subtitle": "Live web search and page extraction as DuckDB tables.",
  "vgi.doc_llm": CATALOG_DOC_LLM,
  "vgi.doc_md": CATALOG_DOC_MD,
  "vgi.source_url": SOURCE_URL,
  "vgi.icon_url": "https://query.farm/media-kit/products/vgi/vgi-logo.png",
  "vgi.license": "0BSD",
  "vgi.author": "Query.Farm",
  "vgi.copyright": "Copyright 2026 Query.Farm LLC",
  "vgi.keywords": keywordsArray("specstream, duckdb, web search, page extraction, markdown, google custom search"),
  "vgi.support_contact": `${SOURCE_URL}/issues`,
  "vgi.support_policy_url": `${SOURCE_URL}#support`,
  // Public analyst tasks for `vgi-lint simulate`; private graders live in vgi-agent-tests.yaml.
  "vgi.agent_test_tasks": JSON.stringify(AGENT_TEST_TASKS),
  "vgi.executable_examples": JSON.stringify([
    {
      name: "bind_search_schema",
      description: "Bind the search output schema with LIMIT 0, without API calls or credentials",
      sql: [
        {
          sql: "SELECT rank, title, url FROM specstream.main.web_search('DuckDB SQL', num := 1) ORDER BY rank LIMIT 0",
          expected_result: [],
        },
      ],
    },
  ]),
};

export const SCHEMA_TAGS: Record<string, string> = {
  "vgi.title": "SpecStream Functions",
  domain: "web",
  "vgi.keywords": keywordsArray("specstream, search, extraction, markdown, pagination"),
  "vgi.doc_llm": SCHEMA_DOC_LLM,
  "vgi.doc_md": SCHEMA_DOC_MD,
  "vgi.categories": JSON.stringify(SCHEMA_CATEGORIES),
};
