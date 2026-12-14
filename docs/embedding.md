# Embedding

Running the tools inside your own application through the `./gateway` export.

## Gateway Export

`mcp-server-ordrestyring/gateway` exposes a small typed adapter for host
applications that need to wrap this server without copying connector logic,
in the same shape as `mcp-server-template`. One process can run several
gateway instances, for example one per tenant.

The gateway exports:

- `ordrestyringGatewayTools`: stable unprefixed tool definitions with name,
  title, description, risk level, default enablement, and JSON input schema
  (derived from the zod schemas the calls are validated with).
- `ordrestyringToolCatalog`: the same tools as a deeply frozen catalog, with
  the GraphQL requests each tool may make (`upstream`: `query` or `mutation`
  on `POST /graphql`) and the `broad` mark. No gateway tool is broad: the free
  GraphQL read and the schema tools are not in the gateway.
- `createOrdrestyringGateway({ apiToken, baseUrl?, timeoutMs?, fetchImpl?, policy? })`:
  `apiToken` is required (printable ASCII, at least 16 characters; see "Key admission") and is never read from
  `ORDRESTYRING_API_TOKEN`; `baseUrl` defaults to
  `https://graphql.ordrestyring.dk` and is never read from
  `ORDRESTYRING_BASE_URL`.
- `callTool(name, input, { caller, requestId })`: input is validated before
  anything is sent, and unknown fields are refused. `caller` and `requestId`
  go into the audit records of the call. An error result has only its text,
  and, when Ordrestyring answered with an HTTP error (a refused redirect
  included) or with GraphQL errors,
  `failure: { httpStatus, requestId? }`: the status of the answer (for
  GraphQL errors usually 200), and Ordrestyring's request id from a response
  header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id
  of 8 to 64 characters (one run of hex digits, or groups of four or more
  joined by single hyphens, as in a UUID) and does not hold the shape of a
  personal number. A host can count failures from it without reading their
  text. Never the response body, the vendor's error code or message.

With `policy: { enableWrites, disabledTools, audit }` the host decides the
instance's policy: the instance then reads none of
`ORDRESTYRING_ENABLE_WRITES`, `ORDRESTYRING_POLICY_PATH` or
`ORDRESTYRING_AUDIT_LOG`, leaves the disabled tools out of `tools`, and sends
its audit records to `audit` (none without it). A sink that throws refuses
the call. Every call runs in a call scope of its own, so a call made from
inside another instance's call never inherits that instance's policy, sink or
redactor. There is no process-wide registry of tokens.

Each instance redacts its own token, best-effort, from every result it
returns (text and structured data, object keys included, numbers and
booleans by their string form), from every audit record, and from errors
about its options: the exact value, its URL- and JSON-encoded forms, and any
piece of it of 6 characters or more. Structured data is redacted before it
is serialised and the handler's text is rebuilt from it, so the text stays
valid JSON; responses are depth-limited when they are parsed.
`test/gateway-leaks.test.ts` and `test/gateway-threat.test.ts` prove this
through every channel. See the [threat model](security.md#threat-model) for the residual risk.

Under a host policy with `timeoutMs` given, an instance reads nothing from
the environment: prepared-mutation hashes use a random key of the instance
(not `ORDRESTYRING_PREPARE_SECRET`). Without `timeoutMs` the timeout is read
from `ORDRESTYRING_TIMEOUT_MS`; it is a limit, not a credential or policy.

Gateway tools:

- `check_connection`
- `search_cases`
- `get_case_health`
- `find_billable_cases` (answer in a fixed form: `outputSchema`)
- `get_invoice_readiness`
- `search_customers`, `search_products`, `search_hour_types`
- `list_case_time_entries`, `list_case_materials`
- `create_customer` (disabled by default)
- `create_case`, `create_case_activity` (a note on a case), `create_offer`,
  `convert_offer_to_case`, `create_case_material` (disabled by default;
  writes, none of them deletes anything)
- `delete_products` (disabled by default, destructive)

Registering hours is not in the gateway: the API's mutations as this server
knows them (`createHourType`, `updateHourType`) set up hour types, and none
registers hours on a case. Hours are read with `list_case_time_entries`.

The gateway reads credentials only from the factory options, never from the
environment or from tool arguments. Without a host policy, write tools remain
disabled unless `ORDRESTYRING_ENABLE_WRITES=true` and the write policy allows
the underlying mutation; under a host policy, unless `enableWrites` is true.
The gateway keeps the same safety model as the full MCP server.
