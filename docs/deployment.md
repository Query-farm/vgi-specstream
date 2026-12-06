# Deployment

[Back to README](../README.md)

## Local HTTP

```sh
make run-http
# or: bin/vgi-specstream-worker --http --host 127.0.0.1 --port 8000
```

```sql
ATTACH 'specstream' (TYPE vgi,
    LOCATION 'http://127.0.0.1:8000',
    API_KEY 'your-specstream-api-key');
```

## Shared HTTP and Docker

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

## Configuration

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

## Multiple replicas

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

## Orchard

Orchard hosted mode delegates authentication to the SDK (`VGI_ORCHARD_HOSTED=1`);
use its required platform configuration and omit `SPECSTREAM_WORKER_TOKEN`. An actual
Orchard deployment is a separate deployment check. Nothing is published by local tests.

## Verification

CI runs unit, metadata, all-transport SQL, stock DuckDB, and Linux container tests.
Release workflows gate publication on CI; the Docker publication workflow also tests
the built image before publishing. All automated checks use dummy fixture credentials.
