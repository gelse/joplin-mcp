# Security

Reader: an operator hardening a `joplin-mcp` deployment — how credentials are handled, what is exposed where, and which defences sit between your MCP client and your notes.

## Token management

The Data API uses two layers of token authentication:

1. **API token** — a static token appended as a `?token=` query parameter by `appendToken()` in [`src/data-client.ts`](../src/data-client.ts). It is auto-extracted from the Joplin CLI config at startup, or pre-set via `JOPLIN_API_TOKEN`.
2. **Session token** — a short-lived token (~55 minutes) obtained automatically via `POST /auth` in `authenticate()` and sent as a `Bearer` `Authorization` header built by `getAuthHeaders()` (both in [`src/data-client.ts`](../src/data-client.ts)).

The session token lifecycle is handled in the same client:

- Proactive refresh 60 seconds before expiry
- Automatic re-authentication and retry on a 401 response

## Secret redaction with `GuardedString`

`JOPLIN_PASSWORD` is wrapped in a [`GuardedString`](../src/guarded-string.ts) by the `joplinPassword` schema transform in [`src/config.ts`](../src/config.ts). The wrapper stores the raw value in a private `#value` field accessible only through the explicit `.value` property; `toString()`, `toJSON()`, and template-literal coercion all return `'[REDACTED]'`. This prevents accidental leakage of the server password through logging, serialisation, or error messages.

## TLS for production

- Traffic between the MCP server and the Data API never leaves the container (loopback `127.0.0.1:41184`), so TLS is unnecessary on that hop.
- **`JOPLIN_SERVER_URL` is not scheme-restricted** — the config schema validates URL shape but enforces no protocol ([`src/config.ts`](../src/config.ts)), and `NODE_ENV` is not read by the config. Use `https://` for your Joplin Server; if you expose the MCP endpoint beyond loopback, front it with a TLS-terminating reverse proxy yourself.
- Joplin CLI sync traffic to Joplin Server is plain HTTP by default — deploy Joplin Server behind a TLS-terminating reverse proxy.

## Localhost-only defaults

- The Data API binds to `127.0.0.1:41184` inside the container and is never exposed to the Docker network or the host.
- Only port 3000 (MCP) is published, and the compose file binds it to the host's loopback interface: `127.0.0.1:${MCP_HOST_PORT:-3000}:3000` ([`docker-compose.yml`](../docker-compose.yml)).
- Container topology details: [`docs/architecture.md`](architecture.md).

## Token rotation

- The Data API issues session tokens with a server-controlled expiry (default ~55 minutes); the client refreshes them automatically before expiry and on 401 responses.
- If credential compromise is suspected, rotate the Joplin Server password (`JOPLIN_PASSWORD`) and restart the container — a fresh session token is issued on the next `POST /auth` call, and the entrypoint re-applies the new password to the CLI config at startup.

## CLI argument sanitization

Joplin CLI invocations are protected by layered defences ([`src/cli-executor.ts`](../src/cli-executor.ts)):

1. **Subcommand whitelist** — only the 22 entries in `ALLOWED_SUBCOMMANDS` (`sync`, `config`, `ls`, `cat`, `e2ee`, …) are accepted; anything else is rejected before execution.
2. **Shell metacharacter blocking** — arguments matching `SHELL_METACHARACTERS` (`;`, `|`, `&`, `$`, backtick, parentheses, braces, `<`, `>`, newlines) are rejected.
3. **No shell** — commands execute via Node's `execFile`, which never spawns a shell.

The first two are defence-in-depth on top of the third.

## Error class hierarchy

All typed errors derive from `Error` ([`src/errors.ts`](../src/errors.ts); `CliError` lives in [`src/cli-executor.ts`](../src/cli-executor.ts)):

```
Error
├── ConfigError              # Missing/invalid environment variables
├── CliError                 # Joplin CLI subprocess failure
│   └── Properties: result { stdout, stderr, exitCode }
├── DataApiError             # Joplin Data API HTTP error
│   ├── statusCode: number
│   ├── NotFoundError (404)  # Resource not found
│   ├── ConflictError (409)  # Resource modified since fetch
│   ├── ValidationError (400) # Invalid input
│   └── AuthError (401)      # Authentication failed
└── FatalError               # Fatal/unexpected error
    ├── cause?: unknown
    └── exitCode: number (default 1)
```

How these surface to MCP clients: [`docs/tools.md#error-response-format`](tools.md#error-response-format).

## Note content hygiene in errors and logs

No tool error response and no log line may contain actual note content, including note bodies, titles, or caller-supplied text fields (`body`, `content`, `old_text`, `new_text`, `title`, `searchtext`, `pattern`, etc.):

- **MCP input logging** — `createMCPServer()` logs only the tool name and the input field names, never raw input values. Zod validation warnings log issue paths and codes only, not values.
- **Data API error scrubbing** — `DataApiError` carries only a message and status code, not the upstream response body. The Data API client drains response bodies without echoing them, logs only the path without the query string, and returns messages such as `Bad request (400) accessing notes` or `Forbidden (403) accessing notes`. Its debug logs omit response bodies and search query text.
- **Content-free tool errors** — errors reference identifiers and metadata only (note IDs, section paths, field or replacement indices, counts, lengths, timestamps).

See [`docs/tools.md#error-response-format`](tools.md#error-response-format) for what MCP clients receive.

## Rate limiting

The internal Data API HTTP client enforces a concurrency limit to avoid overwhelming the Data API process (see the request queue in [`src/data-client.ts`](../src/data-client.ts)):

- Default maximum: **5 concurrent requests** (constructor parameter `maxConcurrency`)
- Additional requests are queued and executed as slots free up — they wait, they do not fail
- All Data API calls share one pool; individual tool calls issue a single request each, so the limit only binds under parallel MCP requests

## Where to read next

- Which ports and bindings exist by design: [`docs/architecture.md`](architecture.md)
- Diagnosing auth failures and syncing errors: [`docs/troubleshooting.md`](troubleshooting.md)
