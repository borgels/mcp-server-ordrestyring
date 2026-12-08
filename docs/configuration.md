# Configuration

Credentials, client configuration, the write policy and the HTTP transport.

## Setup

Install dependencies and build the CLI:

```sh
npm install
npm run build
```

Set Ordrestyring credentials in the MCP server environment. The server sends the
token as `Authorization: Bearer ...` and never accepts credentials as tool
arguments.

```sh
export ORDRESTYRING_API_TOKEN="your-api-token"
```

Optional hardening settings:

```sh
export ORDRESTYRING_TIMEOUT_MS=30000
export ORDRESTYRING_AUDIT_LOG="/absolute/path/to/ordrestyring-audit.jsonl"
```

## Claude Or Cursor Config

Use the stdio server for local MCP clients:

```json
{
  "mcpServers": {
    "ordrestyring": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server-ordrestyring/dist/transports/stdio.js"],
      "env": {
        "ORDRESTYRING_API_TOKEN": "your-api-token",
        "ORDRESTYRING_TIMEOUT_MS": "30000"
      }
    }
  }
}
```

During development:

```json
{
  "mcpServers": {
    "ordrestyring": {
      "command": "npm",
      "args": ["run", "dev", "--prefix", "/absolute/path/to/mcp-server-ordrestyring"],
      "env": {
        "ORDRESTYRING_API_TOKEN": "your-api-token",
        "ORDRESTYRING_AUDIT_LOG": "/absolute/path/to/ordrestyring-audit.jsonl"
      }
    }
  }
}
```

## Write Policy

Mutations are blocked unless explicitly enabled:

```sh
export ORDRESTYRING_ENABLE_WRITES=true
export ORDRESTYRING_POLICY_PATH="/absolute/path/to/ordrestyring-policy.json"
export ORDRESTYRING_AUDIT_LOG="/absolute/path/to/ordrestyring-audit.jsonl"
```

Example policy:

```json
{
  "writesEnabled": true,
  "allowedMutations": ["updateUser"],
  "deniedMutationPatterns": ["^delete", "upload"],
  "maxVariableBytes": 20000
}
```

Write flow:

1. Prefer a focused direct tool such as `ordrestyring_create_offer` or
   `ordrestyring_create_case`.
2. For advanced/debug flows, call `ordrestyring_prepare_mutation` or
   `ordrestyring_prepare_operational_mutation`, inspect the returned
   `operationHash`, then call `ordrestyring_commit_prepared_mutation`.
   The `operationHash` is an HMAC-SHA256 keyed with `ORDRESTYRING_PREPARE_SECRET`
   (a random per-process key when unset), so a prepared mutation cannot be
   forged or altered by the caller. Preparations expire after 15 minutes. Set a
   shared secret if several instances (or restarts) must accept each other's
   preparations.
3. Keep `allowedMutations` narrow in the policy file, for example
   `["createOffer", "createCase"]` while testing.

`idempotencyKey` is stored only as a hash in the audit log. Ordrestyring's public
GraphQL docs do not document an idempotency header, so this server does not send
one upstream.

### Ordrestyring And e-conomic

The recommended ownership boundary is: Ordrestyring owns daily operations
(offers, cases/orders, planning, time/materials, documentation, KS, and invoice
draft readiness), while e-conomic stays the financial ledger for accounts, VAT,
booked invoices, payments, reconciliation, and accounting reports. Ordrestyring
publishes an e-conomic integration, so prefer the product integration for routine
sync and use MCP tools for governed inspection, preparation, and exception
handling.

## Optional HTTP Server

The local stdio transport is the default. A small Streamable HTTP entrypoint is
available:

```sh
PORT=3000 ORDRESTYRING_API_TOKEN="your-api-token" npm run dev:http
```

By default the HTTP server binds to `127.0.0.1`, limits request bodies to 10 MiB,
and allows browser CORS only from loopback origins. Without `MCP_HTTP_TOKEN` it
refuses to start on a non-loopback address. The token is compared in constant
time.

| Variable | Default | Meaning |
|---|---|---|
| `MCP_HTTP_HOST` (or `HOST`) | `127.0.0.1` | Bind address. |
| `PORT` | `3000` | Listen port (1-65535). |
| `MCP_HTTP_TOKEN` | unset | Bearer token required on `/mcp`; at least 32 printable ASCII characters. Required when binding to a non-loopback address or with `MCP_ALLOW_ANY_ORIGIN=true`. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Start without a token on a non-loopback bind anyway (only when access is restricted by other means). |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated exact `Origin` values allowed. Requests without `Origin` (server-to-server) are allowed. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any `Origin` (requires a token). |
| `MCP_ALLOWED_HOSTS` | see meaning | Comma-separated host names accepted in the `Host` header. By default a loopback bind only accepts localhost names and its bind address; other binds do not check `Host`. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body size. |
| `MCP_AUTH_FAILURE_LIMIT` | `20` | Failed authentication attempts per client address and window before further failures get HTTP 429; `0` disables. Requests with a valid token are never throttled. |
| `MCP_AUTH_FAILURE_WINDOW_MS` | `60000` | Window for the limit above. |

Invalid numeric or boolean values stop the server at startup with a message
naming the variable. `GET /healthz` answers `{"status":"ok"}` without
authentication, for container health checks.

The MCP endpoint is `POST http://127.0.0.1:3000/mcp`.
