# Changelog

## 0.7.0 (2026-12-14)

- `find_billable_cases` answers in a fixed form, and in the gateway it declares
  that form as `outputSchema` (the data is also the result's
  `structuredContent`), so a host can show it as a card. The name and the input
  are unchanged. The answer reads every billable case (hours pending, no
  invoice sent; up to 1,000 per call) and the
  work on them that is neither invoiced nor on an invoice draft, and gives
  `currency`, `asOf` (today in Denmark), `complete`, `nextCursor`,
  `totals {caseCount, billableAmount, hoursAmount, materialsAmount, hours}` and
  `cases[]` with `caseId`, `caseNumber`, `name`, `description`, status,
  customer, `billableAmount` (sales value of hours and materials), `hours`
  (billable hours), `lastActivityDate` and `daysSinceActivity`, largest amount
  first, `limit` of them. `nextCursor`, given as `cursor`, lists the next
  ones: first the rest of the cases read, then the next 1,000, so every case
  comes once without anything kept between the calls. The cursor carries the
  cases listed in earlier batches (as runs of case numbers, up to 50,000) and
  fingerprints of the cursors read with, so a list that comes round again ends
  as `complete: false` instead of giving a case twice. A broken
  cursor of the tool's own is an error; a cursor from Ordrestyring itself (as
  the tool gave before) still goes on from there. The first page is asked for
  as page 1. In the gateway an answer that redaction would put out of its form
  (a number holding a piece of the key) is withheld as an error. Materials are material lines, other expenses and
  allowances or charges. An amount a line does not give makes the sum null,
  never 0, and pages Ordrestyring says exist but gives no new cursor for make
  the answer `complete: false`. Amounts are rounded to two decimals, dates are
  YYYY-MM-DD, ids are strings, and a missing value is null. `includeReadiness`
  still adds invoice readiness for the first 10 cases, now under `readiness`.
  The MCP server (stdio and HTTP) advertises the same `outputSchema` and gives
  the answer as `structuredContent` too.
  The answer no longer carries the raw query details (`queryField`,
  `selection`, `argumentsUsed`). Nothing is kept between calls.

## 0.6.2 (2026-11-30)

- CI and publish workflows check out the code with `persist-credentials: false`,
  so the GitHub token is not left in the checkout. No change to the server itself.

## 0.6.1 (2026-11-21)

- Licensor and copyright holder corrected to Borgels Services ApS in `LICENSE`,
  `NOTICE` and `CONTRIBUTING.md`. The license is unchanged (FSL-1.1-ALv2).

## 0.6.0 (2026-11-21)

- License changed from Apache-2.0 to the Functional Source License, Version 1.1,
  ALv2 Future License (FSL-1.1-ALv2). You may read, run, modify and use the code
  internally and contribute changes; offering it as a competing commercial
  product or service is not allowed. Each version becomes Apache-2.0 two years
  after its release. Versions released before 0.6.0 remain under Apache-2.0
  (see `NOTICE`).

## 0.5.0 (2026-11-21)

- Gateway error results carry failure metadata: when Ordrestyring answered
  with an HTTP error (a refused redirect included), or with GraphQL errors,
  the result has `failure: {
  httpStatus, requestId? }`, so a host can count failures by status without
  reading their text. For GraphQL errors `httpStatus` is the status of the
  answer that carried them (usually 200). `requestId` is the vendor's own id
  from a response header (`REQUEST_ID_HEADERS`; Ordrestyring documents none,
  so the common list), kept only when it is a hex id of 8 to 64 characters
  (one run of hex digits, or groups of four or more joined by single hyphens,
  as in a UUID) and does not hold the shape of a personal number. It is
  checked again after redaction, so an id that shared a piece with the token
  is dropped. Never the body, the vendor's error code or message. The shared
  helpers are in `src/errors.ts` (`vendorRequestId`, `requestIdFrom`,
  `failureMetadata`).

## 0.4.0 (2026-11-20)

- Gateway (`./gateway`): the project manager's everyday work (#48). New
  write tools, disabled by default and run only under `enableWrites`:
  `create_case`, `create_case_activity` (a note on a case), `create_offer`,
  `convert_offer_to_case` and `create_case_material`. None deletes. New reads
  they need: `search_customers`, `search_products`, `search_hour_types`,
  `list_case_time_entries` and `list_case_materials`. No tool is broad.
- Registering hours is not added: no mutation that registers hours on a case
  is known (only hour types can be created and updated).

## 0.3.1 (2026-11-18)

- Gateway results: a result built from a handler answer that is not an MCP
  result (the summary path, `Ordrestyring gateway result.`) now has its
  `structuredContent` as compact JSON in the text block after the summary
  (`summary\n\n{...}`), as the MCP specification recommends for tools that
  return structured content. Before, that text held only the summary, so a
  client that reads only the text got no data. The JSON is the redacted
  data, exactly `structuredContent`, and the sink check covers it.
- Unchanged: the usual path, where the handler answers with JSON text,
  already returned the redacted data as JSON text equal to
  `structuredContent`. Error results are unchanged.

## 0.3.0 (2026-11-17)

The gateway entry point (`./gateway`) in the shape of `mcp-server-template`,
so one process can serve several tenants. The MCP server (stdio and HTTP)
still reads its configuration from the environment; its errors change as
described below (no Ordrestyring text). The README has a threat model: what
is guaranteed about the token and the residual risk.

- Errors leave in final form: every error a gateway throws is a fresh
  error with no `cause`, a `stack` of just `name: message` (no frames,
  paths or function names), and name, message and stack masked against the
  secret; the sink check runs on the finished object, its non-enumerable
  fields included.
- Every element of a failure list (`failures`, `failure`, `errors`,
  `error`, `warnings`), at any depth and whatever its fields, becomes
  `{ status?, message }` with our own text; a failure context such as
  `metadata` or `amount` holds through wrappers such as `data`.
- Network, timeout and redirect errors name the method only, not the
  configured address.
- The sink check: every output of a gateway (the tool list, results, audit records and lines, construction errors) is checked in its
  final form, and one that holds a piece of 6 characters of the token is
  replaced by a fixed fallback (`src/fallbacks.ts`): a withheld result, a
  fixed audit record or line, or the fixed refusal. A token that shares a
  piece with a fallback or with the tool list is refused at creation.
- Key admission: printable ASCII (0x21-0x7E) of at least 16 characters,
  checked before anything is built from the token; the corpus of our own
  string literals stays as a cheap first filter.
- A text in a failure list of a successful answer (`failures`, `errors`,
  `warnings` and the like) is replaced by our own text, like a failure
  object.
- `createOrdrestyringGateway` requires `apiToken` and never reads
  `ORDRESTYRING_API_TOKEN` or `ORDRESTYRING_BASE_URL`; the base URL defaults
  to `https://graphql.ordrestyring.dk`. A token shorter than 16 characters,
  or one that shares a piece of 6 characters with any of this server's own
  texts (`src/fixed-corpus.generated.ts`), is refused with a fixed text that
  never repeats it. Breaking for hosts that relied on the environment
  fallback.
- Every string leaving the gateway passes the instance's redactor as the
  last step: results, construction errors and whole stderr lines.
- A failure reported inside the data of a successful call (a `status` of
  400 or more, an `error` field, or a message in `errors`, `metadata` and
  the like) keeps only its status and our own text.
- Per-instance secret redaction replaces the process-wide registry: a
  gateway instance's token is redacted only in that instance's calls and is
  never kept by the process.
- `ordrestyringToolCatalog`: a deeply frozen catalog with each tool's
  definition, the GraphQL requests it may make (`query` or `mutation`) and a
  `broad` mark (false for every gateway tool).
- Input is validated with the MCP server's zod schemas before a handler
  runs; unknown fields are refused. The gateway's JSON schemas are derived
  from the same zod schemas.
- Host policy: `policy: { enableWrites, disabledTools, audit }`. Under it the
  instance reads none of `ORDRESTYRING_ENABLE_WRITES`,
  `ORDRESTYRING_POLICY_PATH` or `ORDRESTYRING_AUDIT_LOG`, disabled tools are
  left out of `tools` and refused, and refusals are worded for the host.
- Every gateway call runs in its own call scope (AsyncLocalStorage), with or
  without a policy, so a call from inside another instance's call never
  inherits its policy, sink, redactor or caller.
- No Ordrestyring text in errors (also for the MCP server): an HTTP error
  gives the status, our hint and the parsed Retry-After and rate-limit numbers
  (the body is discarded unread, `payload` is gone); a GraphQL error gives the
  number of errors (`errors` and `data` are gone, `count` is new); a redirect
  error does not quote the `Location`; a network error names only a system
  error code; configuration errors do not quote the rejected value. Failed
  sections of a combined read (`get_case_health` and the like) use the same
  texts.
- The threat model's guarantees apply to the gateway (`./gateway`); the
  standalone MCP server keeps best-effort redaction. Audit records are
  redacted with the shared `redactDeep` (numbers and depth included); the
  separate audit implementation is gone.
- The redaction marker is `‹redacted›` (non-ASCII brackets). A gateway
  refuses a token that contains it or shares a 6-character piece with it.
  A successful result's JSON text is built from the redacted data and not
  redacted again as text, so it stays valid JSON.
- A network error names a system error code only from a fixed list.
- No Ordrestyring text in other errors either (also for the MCP server): an
  error while reading a response is a fixed text, and schema problems no
  longer name the schema's types, fields or arguments.
- Every result a gateway instance returns is redacted, best-effort, with its
  token after parsing and before serialising: the handler's text is rebuilt
  from the redacted data, keys included, and numbers and booleans whose
  string form matches become the string `"‹redacted›"`, so the text stays
  valid JSON. Responses are depth-limited when they are parsed. The redactor removes the exact token, its
  URL- and JSON-encoded forms and any piece of it of 6 characters or more.
  A policy that is an array is refused.
- A gateway instance hashes prepared mutations with its own random key and
  never reads `ORDRESTYRING_PREPARE_SECRET`.
- `callTool(name, input, { caller, requestId })`: the call context is
  written to every audit record of the call. Every string in an audit
  record, keys included, is redacted before it reaches the sink or the file;
  unknown tool names and the call context are redacted before they are cut
  short. Unsupported and invalid calls are audited as `rejected`.

## 0.2.0 (2026-11-16)

HTTP transport hardening, upstream client hardening and dependency updates.

- The HTTP transport refuses to start on a non-loopback bind address, or with
  `MCP_ALLOW_ANY_ORIGIN=true`, unless `MCP_HTTP_TOKEN` is set.
  `MCP_HTTP_ALLOW_UNAUTHENTICATED=true` overrides this explicitly.
- `MCP_HTTP_TOKEN` must be at least 32 printable ASCII characters.
- `PORT`, `MCP_MAX_BODY_BYTES`, `ORDRESTYRING_TIMEOUT_MS` and boolean flags are
  validated at startup; invalid values stop the server instead of silently
  disabling a limit.
- Failed authentication is throttled per client address (HTTP 429 with
  `Retry-After`); valid tokens are never throttled. New variables
  `MCP_AUTH_FAILURE_LIMIT` (default 20, `0` disables) and
  `MCP_AUTH_FAILURE_WINDOW_MS` (default 60000).
- `Host` header check on loopback binds; new variable `MCP_ALLOWED_HOSTS`.
- HTTP 401 carries `WWW-Authenticate: Bearer`; invalid JSON gets HTTP 400
  (JSON-RPC parse error) instead of 500; oversized bodies get 413 before
  being read.
- New unauthenticated `GET /healthz`; graceful shutdown on SIGTERM/SIGINT.
- Requests to Ordrestyring use `redirect: 'manual'`: a redirect is reported as
  an error and the token and request body are never re-sent to another location.
- Error bodies are read up to 64 KB; upstream text in errors is redacted
  (including the configured token by value) before it is shortened, and error
  URLs no longer include the query string.
- The server reports the package version.
- Dependency updates (`@modelcontextprotocol/sdk` 1.32, `zod` 4.6) and
  overrides for patched transitive packages.

Upgrade notes: deployments that bind to `0.0.0.0` must set `MCP_HTTP_TOKEN`
(32+ characters) or the server exits at startup. Check that numeric variables
hold plain integers.

## 0.1.0

- Initial Ordrestyring GraphQL MCP server.
- Added read-first tools for capability discovery, connection checks, schema
  introspection, case listing, case lookup, and guarded GraphQL reads.
- Added schema-aware v1 domain tools for case/customer search, case and customer
  overview, time, materials, case financials, schedule, documents, quality
  checks, invoice drafts, and read-only business reports.
- Added schema cache refresh tooling and documented rate-limit handling.
- Added dry-run mutation preparation and policy-gated commit flow.
- Added credential-safe client, audit logging, tests, stdio transport, and
  Streamable HTTP transport.
- Included Apache-2.0 licensing, `SECURITY.md`, CI, Dependabot, package publish
  allowlisting, and hardened HTTP defaults from the initial release.
