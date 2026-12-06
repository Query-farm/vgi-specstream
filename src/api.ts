/** SpecStream HTTP transport. Credentials never enter continuation state or URLs. */
import { field, type SecretTypeDescriptor, schema, secretByName, secretsOfType, utf8 } from "@query-farm/vgi";
import { VERSION } from "./meta.ts";

export const SECRET_TYPE = "specstream";
export const API_SECRET_TYPE: SecretTypeDescriptor = {
  name: SECRET_TYPE,
  description: "SpecStream API key used for web search and page extraction.",
  schema: schema(
    [
      field(
        "api_key",
        utf8(),
        true,
        new Map([
          ["redact", "true"],
          ["vgi_doc", "SpecStream bearer API key."],
        ]),
      ),
    ],
    new Map([["vgi_doc_url", "https://specstream.ai/docs/search-api"]]),
  ),
};

export type JsonObject = Record<string, unknown>;
export class ApiError extends Error {}

export function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(`Malformed SpecStream response: ${label} must be an object`);
  }
  return value as JsonObject;
}

export function objects(value: unknown, label: string): JsonObject[] {
  if (!Array.isArray(value)) throw new ApiError(`Malformed SpecStream response: ${label} must be an array`);
  return value.map((row) => object(row, label));
}

export interface CredentialOptions {
  api_key?: unknown;
  secret_name?: unknown;
}

/** Normalize only known options; DuckDB option names are case-insensitive. */
export function credentialOptions(options: Readonly<Record<string, unknown>>): CredentialOptions {
  const normalized = Object.fromEntries(Object.entries(options).map(([name, value]) => [name.toLowerCase(), value]));
  if (normalized.api_key != null && normalized.secret_name != null) {
    throw new ApiError("Specify either API_KEY or SECRET_NAME at ATTACH, not both");
  }
  if (normalized.api_key != null) validateKey(normalized.api_key);
  if (
    normalized.secret_name != null &&
    (typeof normalized.secret_name !== "string" || !normalized.secret_name.trim())
  ) {
    throw new ApiError("SECRET_NAME must be a nonblank DuckDB secret name");
  }
  return normalized;
}

function validateKey(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(value)) {
    throw new ApiError("SpecStream API key must be nonblank ASCII without whitespace or control characters");
  }
  return value;
}

/** Explicit attachment credentials, then an unambiguous DuckDB secret, then environment. */
export function resolveToken(
  secrets: Record<string, Record<string, unknown>>,
  options: CredentialOptions = {},
): string {
  if (options.api_key != null) return validateKey(options.api_key);
  if (typeof options.secret_name === "string") {
    // DuckDB identifiers are ASCII case-insensitive, while SDK dictionary lookup is exact.
    const fold = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const name = Object.keys(secrets).find((name) => fold(name) === fold(options.secret_name as string));
    const chosen = name === undefined ? undefined : secretByName(secrets, name, SECRET_TYPE);
    if (!chosen)
      throw new ApiError("The requested SpecStream SECRET_NAME was not found; no fallback credential was used");
    return validateKey(chosen.api_key);
  }
  const candidates = secretsOfType(secrets, SECRET_TYPE);
  if (candidates.length > 1)
    throw new ApiError("Multiple SpecStream secrets resolved; choose one with ATTACH SECRET_NAME");
  if (candidates[0]) return validateKey(candidates[0].api_key);
  const token = process.env.SPECSTREAM_API_KEY;
  if (!token)
    throw new ApiError("Set ATTACH API_KEY, SPECSTREAM_API_KEY or CREATE SECRET (TYPE specstream, API_KEY '...')");
  return validateKey(token);
}

/** Endpoint configuration belongs to the worker operator, not a SQL caller. */
export function apiBaseUrl(): string {
  const value = process.env.SPECSTREAM_API_BASE_URL || "https://api.specstream.ai";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ApiError("SPECSTREAM_API_BASE_URL must be an absolute URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new ApiError("SPECSTREAM_API_BASE_URL must be an HTTPS origin (HTTP loopback is allowed for tests)");
  }
  return url.origin;
}

/** Retry-After supports both seconds and an HTTP date. */
export function retryDelay(value: string | null, attempt: number, now = Date.now()): number {
  if (value && /^\d+(\.\d+)?$/.test(value.trim())) return Number(value) * 1000;
  if (value) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  return 250 * 2 ** attempt;
}

interface RequestOptions {
  baseUrl?: string;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  maxResponseBytes?: number;
}

function integerSetting(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < minimum || n > maximum) {
    throw new ApiError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return n;
}

/** Enforce a decoded byte cap even for chunked or compressed responses. */
async function boundedJson(response: Response, maxBytes: number, signal: AbortSignal): Promise<JsonObject> {
  const length = Number(response.headers.get("Content-Length"));
  if (length > maxBytes) {
    await response.body?.cancel();
    throw new ApiError("SpecStream response exceeds SPECSTREAM_MAX_RESPONSE_BYTES");
  }
  if (!response.body) throw new ApiError("SpecStream returned an empty response body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new ApiError("SpecStream response exceeds SPECSTREAM_MAX_RESPONSE_BYTES");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      signal.aborted
        ? "SpecStream response timed out; charge status is unknown"
        : "SpecStream response stream failed; charge status is unknown",
    );
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError("SpecStream returned invalid JSON");
  }
  return object(decoded, "body");
}

/** One logical request; retries reuse the idempotency key to prevent duplicate charges. */
let activeRequests = 0;
export async function requestJson(
  path: "/v1/web-search" | "/v1/extract" | "/customsearch/v1",
  token: string,
  body: JsonObject,
  options: RequestOptions = {},
): Promise<JsonObject> {
  const limit = integerSetting("SPECSTREAM_MAX_CONCURRENT_REQUESTS", 32, 1, 256);
  if (activeRequests >= limit)
    throw new ApiError("SpecStream worker is busy; concurrent request limit reached before sending to the API");
  activeRequests++;
  try {
    return await performRequestJson(path, token, body, options);
  } finally {
    activeRequests--;
  }
}

async function performRequestJson(
  path: "/v1/web-search" | "/v1/extract" | "/customsearch/v1",
  token: string,
  body: JsonObject,
  options: RequestOptions,
): Promise<JsonObject> {
  validateKey(token);
  const timeoutMs = options.timeoutMs ?? integerSetting("SPECSTREAM_TIMEOUT_MS", 60_000, 100, 240_000);
  const maxBytes =
    options.maxResponseBytes ??
    integerSetting("SPECSTREAM_MAX_RESPONSE_BYTES", 16 * 1024 * 1024, 1024, 256 * 1024 * 1024);
  const method = path === "/customsearch/v1" ? "GET" : "POST";
  const url = new URL(path, options.baseUrl ?? apiBaseUrl());
  if (method === "GET") for (const [key, value] of Object.entries(body)) url.searchParams.set(key, String(value));
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": `vgi-specstream-worker/${VERSION}`,
    "Idempotency-Key": crypto.randomUUID(),
  };
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 0; attempt < 3; attempt++) {
    const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(body) : undefined,
        signal,
        redirect: "manual",
      });
    } catch (error) {
      // A timeout may have occurred after billing. Do not replay an ambiguous request.
      const code = (error as { code?: unknown })?.code;
      const known = [
        "ECONNREFUSED",
        "ECONNRESET",
        "EPIPE",
        "ETIMEDOUT",
        "ENOTFOUND",
        "ConnectionRefused",
        "ConnectionClosed",
      ];
      const detail = signal.aborted
        ? "timeout"
        : typeof code === "string" && known.includes(code)
          ? code
          : "network error";
      throw new ApiError(
        `SpecStream ${method} ${path} failed: network error or timeout (${detail}); charge status is unknown`,
      );
    }
    if (response.ok) {
      return boundedJson(response, maxBytes, signal);
    }
    await response.body?.cancel();
    const retryable = response.status === 429 || response.status >= 500;
    const delay = retryDelay(response.headers.get("Retry-After"), attempt);
    if (retryable && attempt < 2 && delay <= 30_000 && delay < deadline - performance.now()) {
      await sleep(delay);
      continue;
    }
    const hints: Record<number, string> = {
      401: "check the API key",
      402: "insufficient credit or spending limit reached",
      403: "key permissions or spending limit denied the request",
      409: "idempotency key was already charged; the request was not replayed",
      429: "rate limited",
      503: "service busy or rate limited",
    };
    const hint = hints[response.status] ?? "request rejected";
    // Never echo remote bodies, headers, URLs or query text: they may contain credentials.
    throw new ApiError(`SpecStream ${method} ${path} failed with HTTP ${response.status}: ${hint}`);
  }
  throw new ApiError("SpecStream request exhausted retries");
}
