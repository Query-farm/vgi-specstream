/** HTTP deployment policy; independent of the SpecStream upstream API credential. */
import { AuthContext, bearerAuthenticateStatic } from "@query-farm/vgi-rpc";

export function httpSecurity(host: string, env: Record<string, string | undefined> = process.env) {
  const hosted = env.VGI_ORCHARD_HOSTED === "1";
  const token = env.SPECSTREAM_WORKER_TOKEN;
  const local = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
  if (hosted && token) throw new Error("Orchard mode uses Orchard authentication; omit SPECSTREAM_WORKER_TOKEN");
  if (!hosted && !local && !token) {
    throw new Error("Public HTTP binding requires SPECSTREAM_WORKER_TOKEN or Orchard hosted mode");
  }
  if (token && !/^[\x21-\x7e]{32,4096}$/.test(token)) {
    throw new Error("SPECSTREAM_WORKER_TOKEN must contain at least 32 ASCII characters without whitespace");
  }
  if ((!local || token || hosted) && !/^[a-fA-F0-9]{64}$/.test(env.VGI_SIGNING_KEY ?? "")) {
    throw new Error(
      "Production HTTP requires VGI_SIGNING_KEY: 64 hexadecimal characters, stable across restarts and replicas",
    );
  }
  return {
    ...(token
      ? {
          authenticate: bearerAuthenticateStatic({
            tokens: new Map([[token, new AuthContext("specstream-worker", true, "worker-client")]]),
          }),
        }
      : {}),
    // Small calls (query strings and URL lists) do not need arbitrary upload sizes.
    maxRequestBytes: 4 * 1024 * 1024,
    maxUploadBytes: 4 * 1024 * 1024,
    corsOrigins: null,
  };
}
