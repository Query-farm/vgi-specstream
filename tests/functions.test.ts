import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Arguments, VgiClient } from "@query-farm/vgi";
import { subprocessConnect } from "@query-farm/vgi-rpc";
import { apiBaseUrl, requestJson, resolveToken, retryDelay } from "../src/api.ts";
import { customRows, extractRows, pageUrls, searchRows } from "../src/functions.ts";

const ROOT = join(import.meta.dir, "..");

test("credentials: secret wins over environment; missing key fails", () => {
  const saved = process.env.SPECSTREAM_API_KEY;
  try {
    process.env.SPECSTREAM_API_KEY = "from-env";
    expect(resolveToken({ secret: { type: "specstream", api_key: "from-secret" } })).toBe("from-secret");
    expect(resolveToken({})).toBe("from-env");
    delete process.env.SPECSTREAM_API_KEY;
    expect(() => resolveToken({})).toThrow("SPECSTREAM_API_KEY");
  } finally {
    if (saved === undefined) delete process.env.SPECSTREAM_API_KEY;
    else process.env.SPECSTREAM_API_KEY = saved;
  }
});

test("endpoint rejects credentials, public HTTP, query strings and paths", () => {
  const saved = process.env.SPECSTREAM_API_BASE_URL;
  try {
    for (const url of [
      "http://example.com",
      "https://user:pass@example.com",
      "https://example.com/?key=x",
      "https://example.com/path",
      "not a url",
    ]) {
      process.env.SPECSTREAM_API_BASE_URL = url;
      expect(() => apiBaseUrl()).toThrow("SPECSTREAM_API_BASE_URL");
    }
    process.env.SPECSTREAM_API_BASE_URL = "http://127.0.0.1:1234";
    expect(apiBaseUrl()).toBe("http://127.0.0.1:1234");
  } finally {
    if (saved === undefined) delete process.env.SPECSTREAM_API_BASE_URL;
    else process.env.SPECSTREAM_API_BASE_URL = saved;
  }
});

test("Retry-After supports seconds, fractions, dates and invalid values", () => {
  expect(retryDelay("2", 0)).toBe(2000);
  expect(retryDelay("0.5", 0)).toBe(500);
  expect(retryDelay("Sun, 06 Dec 2026 12:00:01 GMT", 0, Date.parse("2026-12-06T12:00:00Z"))).toBe(1000);
  expect(retryDelay("bad", 2)).toBe(1000);
});

test("response mapping preserves nulls, BIGINTs and unknown metadata", () => {
  const rows = searchRows(
    {
      data: { sources: [{ url: "https://example.com/", title: "Title", snippet: "Snippet", extra: 42 }], next_page: 3 },
    },
    2,
    10,
  );
  expect(rows[0]?.rank).toBe(11n);
  expect(rows[0]?.site).toBeNull();
  expect(rows[0]?.next_page).toBe(3n);
  expect(JSON.parse(String(rows[0]?.source_json)).extra).toBe(42);
  expect(customRows({}, 1)).toEqual([]);
  expect(searchRows({ data: { sources: [] } }, 1, 10)).toEqual([]);
  expect(
    extractRows({ data: { results: [{ url: null, status: "failed", title: null, text: "" }] } })[0]?.title,
  ).toBeNull();
});

test("malformed envelopes, fields and pagination fail visibly", () => {
  for (const body of [
    {},
    { data: null },
    { data: { sources: {} } },
    { data: { sources: [{ url: 42 }] } },
    { data: { sources: [], next_page: 1 } },
    { data: { sources: [], took_ms: 1.5 } },
  ]) {
    expect(() => searchRows(body, 1, 10)).toThrow();
  }
  expect(() => customRows({ items: null }, 1)).toThrow();
  expect(() => customRows({ items: [], queries: { nextPage: [{ startIndex: 1 }] } }, 1)).toThrow();
  expect(() => extractRows({ data: { results: [], price_usd: -1 } })).toThrow();
});

describe("actual worker subprocess against SpecStream fixtures", () => {
  let client: VgiClient;
  let mock: ReturnType<typeof Bun.spawn>;
  let baseUrl: string;
  beforeAll(async () => {
    mock = Bun.spawn([process.env.PYTHON ?? "python3", join(ROOT, "test/mock_api/specstream.py")], {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, MOCK_API_FLAKY: "0" },
    });
    const reader = (mock.stdout as ReadableStream<Uint8Array>).getReader();
    let output = "";
    while (!output.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      output += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const port = output.match(/^PORT:(\d+)/)?.[1];
    if (!port) throw new Error("Fixture did not start");
    baseUrl = `http://127.0.0.1:${port}`;
    client = new VgiClient(
      subprocessConnect([process.execPath, "run", join(ROOT, "src/worker.ts")], {
        env: { SPECSTREAM_API_BASE_URL: baseUrl, SPECSTREAM_API_KEY: "test-token" },
      }),
    );
  });
  afterAll(() => {
    client?.close();
    mock?.kill();
  });

  async function table(name: string, positional: unknown[], named: Record<string, unknown> = {}) {
    const rows: Record<string, unknown>[] = [];
    for await (const page of client.tableFunctionRows({
      functionName: name,
      arguments: new Arguments(positional, new Map(Object.entries(named))),
      int64: "bigint",
    }))
      rows.push(...page);
    return rows;
  }
  async function stats() {
    return (await (await fetch(`${baseUrl}/stats`)).json()) as { path: string; body: Record<string, unknown> }[];
  }

  test("search uses q, defaults to fast, requests only one page, preserves optional NULL", async () => {
    const before = (await stats()).length;
    const rows = await table("web_search", ["DuckDB"], { num: 3n });
    expect(rows.map((r) => r.rank)).toEqual([1n, 2n, 3n]);
    expect(rows[1]?.site).toBeNull();
    expect(rows[0]?.next_page).toBe(2n);
    expect(rows[0]?.price_usd).toBe(0.001);
    expect((await stats()).slice(before)).toEqual([
      expect.objectContaining({
        path: "/v1/web-search",
        body: { q: "DuckDB", num: 3, page: 1, speed: "fast", passages: false },
      }),
    ]);
  });
  test("explicit pagination, larger result batches, and repeated invocations", async () => {
    expect((await table("web_search", ["DuckDB"], { page: 2n, num: 10n }))[0]?.rank).toBe(11n);
    const last = await table("web_search", ["DuckDB"], { page: 3n });
    expect(last).toHaveLength(5);
    expect(last[4]?.next_page).toBeNull();
    expect(await table("web_search", ["DuckDB"], { num: 100n })).toHaveLength(25);
    expect(await table("web_search", ["empty"])).toEqual([]);
    expect((await table("web_search", ["DuckDB"], { speed: "default", passages: true }))[0]?.answer_json).toContain(
      "DuckDB",
    );
  });
  test("custom search maps items, start index and absent items", async () => {
    const rows = await table("custom_search", ["DuckDB"], { num: 3n, start_index: 4n });
    expect(rows.map((r) => r.rank)).toEqual([4n, 5n, 6n]);
    expect(rows[0]?.link).toBe("https://example.com/4");
    expect(rows[0]?.next_start).toBe(7n);
    expect(await table("custom_search", ["empty"])).toEqual([]);
  });
  test("read uses current extract route; text/markdown/html map correctly", async () => {
    expect((await table("read", ["https://example.com/"]))[0]?.text).toStartWith("# Example");
    expect((await table("read", ["https://example.com/"], { output_format: "text" }))[0]?.text).toStartWith("Example");
    expect((await table("read", ["https://example.com/"], { output_format: "html" }))[0]?.text).toStartWith("<h1>");
  });
  test("extraction batches and deduplicates URLs, keeps failed pages", async () => {
    const before = (await stats()).length;
    const urls = ["https://example.com/", "https://example.com/blocked", "https://example.com/"];
    // SDK 0.52.1's client serializes JS array arguments as VARCHAR. SQL array
    // binding is exercised in test/sql and ci/verify-duckdb.py instead.
    const rows = extractRows(
      await requestJson("/v1/extract", "test-token", { urls: pageUrls(urls), format: "markdown" }, { baseUrl }),
    );
    expect(rows.map((r) => r.status)).toEqual(["ok", "blocked"]);
    expect(rows[1]?.title).toBeNull();
    expect(rows[1]?.text).toBe("");
    expect((await stats()).slice(before)).toEqual([
      expect.objectContaining({ path: "/v1/extract", body: { urls: urls.slice(0, 2), format: "markdown" } }),
    ]);
    expect(pageUrls(Array.from({ length: 20 }, (_, i) => `https://example.com/${i}`))).toHaveLength(20);
  });
  test("invalid arguments fail before any HTTP requests", async () => {
    const before = (await stats()).length;
    for (const query of ["", " ", "x".repeat(2001), null]) await expect(table("web_search", [query])).rejects.toThrow();
    for (const named of [
      { num: 0n },
      { num: 101n },
      { page: 11n },
      { speed: "slow" },
      { passages: true },
      { num: null },
      { passages: null },
    ]) {
      await expect(table("web_search", ["DuckDB"], named)).rejects.toThrow();
    }
    await expect(table("custom_search", ["DuckDB"], { num: 11n })).rejects.toThrow();
    await expect(table("read", ["ftp://example.com/"])).rejects.toThrow();
    await expect(table("read", [null])).rejects.toThrow();
    await expect(table("read", ["https://user:pass@example.com/"])).rejects.toThrow();
    expect(() => pageUrls([])).toThrow();
    expect(() => pageUrls(Array(21).fill("https://example.com/"))).toThrow();
    expect((await stats()).length).toBe(before);
  });
  test("HTTP authorization and billing errors reach the SQL caller", async () => {
    for (const status of [401, 402, 403, 409, 422])
      await expect(table("web_search", [`error:${status}`])).rejects.toThrow(`HTTP ${status}`);
  });
});

test("retries preserve idempotency and never expose credentials or error bodies", async () => {
  const requests: { headers: { get(name: string): string | null }; url: string }[] = [];
  const delays: number[] = [];
  let code = 503;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      requests.push(request.clone());
      return new Response("secret-token and private query", { status: code, headers: { "Retry-After": "0" } });
    },
  });
  try {
    const options = {
      baseUrl: server.url.origin,
      sleep: async (ms: number) => {
        delays.push(ms);
      },
    };
    await expect(requestJson("/v1/web-search", "secret-token", { q: "private query" }, options)).rejects.toThrow(
      "HTTP 503",
    );
    expect(requests).toHaveLength(3);
    expect(new Set(requests.map((r) => r.headers.get("Idempotency-Key"))).size).toBe(1);
    expect(delays).toEqual([0, 0]);
    expect(requests[0]?.headers.get("Authorization")).toBe("Bearer secret-token");
    code = 401;
    try {
      await requestJson("/customsearch/v1", "secret-token", { q: "private query" }, options);
    } catch (error) {
      expect(String(error)).toContain("HTTP 401");
      expect(String(error)).not.toContain("secret-token");
      expect(String(error)).not.toContain("private query");
    }
    expect(requests).toHaveLength(4);
    expect(requests[3]?.url).not.toContain("secret-token");
  } finally {
    server.stop(true);
  }
});

test("redirects and invalid JSON fail; timeout is not retried", async () => {
  let mode = "redirect";
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    async fetch() {
      requests++;
      if (mode === "redirect")
        return new Response(null, { status: 302, headers: { Location: "https://example.com/" } });
      if (mode === "json") return new Response("not json");
      await Bun.sleep(50);
      return Response.json({});
    },
  });
  try {
    const options = { baseUrl: server.url.origin };
    await expect(requestJson("/v1/web-search", "test", {}, options)).rejects.toThrow("HTTP 302");
    mode = "json";
    await expect(requestJson("/v1/web-search", "test", {}, options)).rejects.toThrow("invalid JSON");
    mode = "timeout";
    await expect(requestJson("/v1/web-search", "test", {}, { ...options, timeoutMs: 10 })).rejects.toThrow("timeout");
    expect(requests).toBe(3);
  } finally {
    server.stop(true);
  }
});
