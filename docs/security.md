# Security

How the server protects the API token and the data it reads, and where the responsibility of the client or host begins. Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Security And Audit

If `ORDRESTYRING_AUDIT_LOG` is set, every tool attempt writes a JSONL record with
timestamp, request id, tool, target hash, policy decision, operation hash,
idempotency-key hash, status, and redacted errors. Tokens are never logged
intentionally.

Credentials are read only from the MCP server environment and are never accepted
as tool arguments. Requests to Ordrestyring never follow redirects, so the token
is not re-sent to another location. Errors carry no text from Ordrestyring: an
HTTP error gives the status, our hint and the parsed Retry-After and rate-limit
numbers (the body is discarded unread), a GraphQL error gives the number of
errors, a redirect error does not quote the `Location`, a network error names
only a system error code, an error while reading a response is a fixed text,
schema problems do not name the schema's types or fields, and configuration
errors do not quote the rejected value. What is and is not guaranteed is in
the threat model below. Report suspected vulnerabilities privately to
<security@borgels.com>. Do not include API tokens, customer data, or other
secrets in public GitHub issues.

## Threat model

What this server guarantees about the API token, and what it does not. It is
the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one token, keeps best-effort
redaction: its errors and audit records are redacted with its token, but it
is not held to these guarantees.

**Guaranteed:**

- **(a) The token never reaches anything persisted or shared:** audit sinks
  and the audit log file, logs, error texts, export hooks or files. Errors
  are our own texts; audit records and everything a gateway instance returns
  are redacted with the instance's own token before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After, rate limits)
  and the number of GraphQL errors; never a response body, a GraphQL error
  message or path, a redirect's `Location`, a type, field or argument name
  from the schema, or the message of an error thrown while reading a
  response. A failed section of a combined read is the status or a fixed
  text as well. Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose token it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The MCP server serves one token.

**Not guaranteed (residual risk):** Ordrestyring deliberately echoing the
customer's own token back in data. Gateway results are redacted on a
best-effort basis: the exact token, its URL- and JSON-encoded forms and any
piece of it of 6 characters or more, in strings, object keys and the string
form of numbers and booleans, are replaced by `"‹redacted›"` before anything
is serialised, so the text stays valid JSON. A token that comes back
otherwise transformed (split into pieces shorter than 6 characters,
reversed, re-encoded, hashed) is not recognised. Such data reaches only the
tenant whose token it is, which already holds it. **What leaves a gateway holds no piece of the token.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that holds a piece of 6 characters of the token (or of one of
its encoded forms) is replaced by a fixed fallback. The outputs are the tool
list, every tool result as a whole (outer fields such as `isError`
included) and audit records and lines, and construction errors. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a token that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Key admission.** Every token is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the token. As a cheap first filter it also
refuses a token that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the token. The
standalone MCP server applies the same redaction to errors and audit records
on a best-effort basis; its successful results are passed on as Ordrestyring
returned them.

## Security model

- The server uses one shared Ordrestyring API token for every caller. Anyone
  who can call its tools acts with that token's access.
- `MCP_HTTP_TOKEN` is a single shared secret that authenticates callers of
  the HTTP endpoint; it does not identify individual users. Per-user
  authentication and authorization belong in an identity-aware gateway or
  proxy in front of this server.
- Access to a tool is access to the data that tool can reach with the shared
  token; the write policy limits which operations run, not which records a
  caller may see.
- The HTTP server does not terminate TLS. Run it on loopback or a private
  network, behind a TLS-terminating proxy when traffic leaves the host.
