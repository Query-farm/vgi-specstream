import { expect, test } from "bun:test";
import { credentialOptions, requestJson, resolveToken } from "../src/api.ts";
import { httpSecurity } from "../src/security.ts";

test("attachment credentials override defaults; explicit missing or invalid credentials never fall back", () => {
  const secrets = {
    first: { type: "specstream", api_key: "first-token" },
    second: { type: "specstream", api_key: "second-token" },
  };
  expect(resolveToken(secrets, credentialOptions({ API_KEY: "explicit-token" }))).toBe("explicit-token");
  expect(resolveToken(secrets, { secret_name: "second" })).toBe("second-token");
  expect(resolveToken(secrets, { secret_name: "SECOND" })).toBe("second-token");
  expect(() => resolveToken(secrets, { secret_name: "missing" })).toThrow("no fallback");
  expect(() => resolveToken(secrets)).toThrow("Multiple");
  expect(() => credentialOptions({ API_KEY: "key", SECRET_NAME: "first" })).toThrow("not both");
  for (const key of ["", "  ", "secret\nvalue", "secret\rvalue", "κλειδί", "x".repeat(4097)]) {
    expect(() => resolveToken(secrets, { api_key: key })).toThrow("API key");
  }
  expect(() => credentialOptions({ secret_name: "" })).toThrow("SECRET_NAME");
});

test("public HTTP requires authentication and stable signing; Orchard never gets a second authenticator", async () => {
  expect(httpSecurity("127.0.0.1", {}).authenticate).toBeUndefined();
  expect(() => httpSecurity("0.0.0.0", {})).toThrow("requires SPECSTREAM_WORKER_TOKEN");
  expect(() => httpSecurity("0.0.0.0", { SPECSTREAM_WORKER_TOKEN: "short" })).toThrow("at least 32");
  expect(() => httpSecurity("0.0.0.0", { SPECSTREAM_WORKER_TOKEN: "x".repeat(32) })).toThrow("VGI_SIGNING_KEY");
  expect(() => httpSecurity("0.0.0.0", { VGI_ORCHARD_HOSTED: "1", SPECSTREAM_WORKER_TOKEN: "x".repeat(32) })).toThrow(
    "Orchard",
  );
  const config = httpSecurity("0.0.0.0", { SPECSTREAM_WORKER_TOKEN: "x".repeat(32), VGI_SIGNING_KEY: "a".repeat(64) });
  const authenticate = config.authenticate;
  if (!authenticate) throw new Error("No authenticator");
  await expect(authenticate(new Request("http://localhost/"))).rejects.toThrow("Missing Authorization");
  await expect(
    authenticate(new Request("http://localhost/", { headers: { Authorization: "Bearer wrong" } })),
  ).rejects.toThrow("Unknown bearer");
  const context = await authenticate(
    new Request("http://localhost/", { headers: { Authorization: `Bearer ${"x".repeat(32)}` } }),
  );
  expect(context.authenticated).toBe(true);
});

test("response cap covers content-length and chunked bodies; a slow response body times out", async () => {
  let mode = "length";
  const server = Bun.serve({
    port: 0,
    fetch() {
      if (mode === "length") return new Response(`"${"x".repeat(2048)}"`);
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('{"value":"'));
          if (mode === "slow") await Bun.sleep(50);
          try {
            controller.enqueue(new TextEncoder().encode(`${"x".repeat(2048)}"}`));
            controller.close();
          } catch {}
        },
      });
      return new Response(stream);
    },
  });
  try {
    const options = { baseUrl: server.url.origin, maxResponseBytes: 1024 };
    await expect(requestJson("/v1/web-search", "test-token", {}, options)).rejects.toThrow("MAX_RESPONSE_BYTES");
    mode = "chunked";
    await expect(requestJson("/v1/web-search", "test-token", {}, options)).rejects.toThrow("MAX_RESPONSE_BYTES");
    mode = "slow";
    await expect(requestJson("/v1/web-search", "test-token", {}, { ...options, timeoutMs: 10 })).rejects.toThrow(
      "timed out",
    );
  } finally {
    server.stop(true);
  }
});

test("Retry-After beyond the retry budget fails without retrying or sleeping", async () => {
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      requests++;
      return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
    },
  });
  try {
    await expect(
      requestJson(
        "/v1/web-search",
        "test-token",
        {},
        {
          baseUrl: server.url.origin,
          sleep: async () => {
            throw new Error("must not sleep");
          },
        },
      ),
    ).rejects.toThrow("HTTP 429");
    expect(requests).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("transient failure recovery uses one idempotency key and independent keys for separate calls", async () => {
  const seen = new Map<string, number>();
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const key = request.headers.get("Idempotency-Key") ?? "";
      seen.set(key, (seen.get(key) ?? 0) + 1);
      return seen.get(key) === 1
        ? new Response(null, { status: 503, headers: { "Retry-After": "0" } })
        : Response.json({ data: {} });
    },
  });
  try {
    const calls = Array.from({ length: 8 }, () =>
      requestJson("/v1/web-search", "test-token", {}, { baseUrl: server.url.origin }),
    );
    await Promise.all(calls);
    expect(seen.size).toBe(8);
    expect([...seen.values()]).toEqual(Array(8).fill(2));
  } finally {
    server.stop(true);
  }
});

test("concurrent request limit rejects excess before HTTP and releases capacity after failure", async () => {
  const previous = process.env.SPECSTREAM_MAX_CONCURRENT_REQUESTS;
  process.env.SPECSTREAM_MAX_CONCURRENT_REQUESTS = "1";
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    async fetch() {
      requests++;
      await gate;
      return new Response(null, { status: 401 });
    },
  });
  try {
    const first = requestJson("/v1/web-search", "test-token", {}, { baseUrl: server.url.origin });
    const rejected = first.catch((error: Error) => error);
    await expect(requestJson("/v1/web-search", "test-token", {}, { baseUrl: server.url.origin })).rejects.toThrow(
      "worker is busy",
    );
    release();
    expect(((await rejected) as Error).message).toContain("HTTP 401");
    await expect(requestJson("/v1/web-search", "test-token", {}, { baseUrl: server.url.origin })).rejects.toThrow(
      "HTTP 401",
    );
    expect(requests).toBe(2);
  } finally {
    release();
    server.stop(true);
    if (previous === undefined) delete process.env.SPECSTREAM_MAX_CONCURRENT_REQUESTS;
    else process.env.SPECSTREAM_MAX_CONCURRENT_REQUESTS = previous;
  }
});
