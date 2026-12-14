# Tools

Every tool the server offers, how the schema-aware tools work, and the API they call. Writes are configured in [configuration.md](configuration.md#write-policy).

## Scope

The server exposes Ordrestyring through three layers:

- Curated MCP tools for connection checks, schema discovery, cases, customers,
  time, materials, planning, documents, quality checks, invoice drafts, and
  read-only reporting.
- A guarded GraphQL read tool for long-tail query coverage.
- A dry-run + commit flow for mutations, disabled by default and gated by policy.

Default install mode is read-only. Mutations require explicit environment opt-in,
a prepared operation hash, a reason, an idempotency key for the audit trail, and
optional policy-file approval.

## Start Here

Ask the MCP client to call:

- `ordrestyring_diagnostics` to verify credentials and live schema coverage.
- `ordrestyring_search_capabilities` to find tools and examples.
- `ordrestyring_get_capability` to inspect one tool before using it.
- `ordrestyring_check_connection` to verify credentials.
- `ordrestyring_search_schema` to find API fields before using a focused tool.

## Tools

All read tools are registered with MCP tool annotations (`readOnlyHint`,
`destructiveHint`, `idempotentHint`, and `openWorldHint`) so clients can reason
about safety. The domain tools are schema-aware: they use authenticated
introspection, send only arguments exposed by the live schema, and fail clearly
when the API does not expose a required workflow field.

### Discovery

- `ordrestyring_search_capabilities` — search this MCP server's capabilities.
- `ordrestyring_get_capability` — inspect one discovered capability.
- `ordrestyring_check_connection` — verify the configured API token.
- `ordrestyring_diagnostics` — check auth, schema counts, and workflow field
  availability.
- `ordrestyring_introspect_schema` — fetch top-level Query and Mutation fields.
- `ordrestyring_search_schema` — search GraphQL types, fields, and arguments.
- `ordrestyring_get_schema_type` — inspect one GraphQL type by exact name.
- `ordrestyring_refresh_schema` — clear and refetch the per-process schema cache.

```json
{
  "query": "case customer",
  "limit": 10
}
```

### Cases And Customers

- `ordrestyring_list_cases` — stable documented `cases` query selecting `id` and
  `caseNumber`.
- `ordrestyring_get_case` — stable documented `caseById` query selecting `id`
  and `caseNumber`.
- `ordrestyring_search_cases` — schema-aware case search/filter by query,
  status, customer, update range, cursor, and order when supported.
- `ordrestyring_get_case_overview` — schema-aware case details with common
  scalar fields and related customer/user fields where available.
- `ordrestyring_search_customers` — schema-aware customer list/search.
- `ordrestyring_get_customer_overview` — schema-aware customer detail by id.
- `ordrestyring_search_creditors` — schema-aware supplier/creditor
  list/search by name, number, or VAT number.
- `ordrestyring_get_creditor` — supplier/creditor detail by creditor number.
- `ordrestyring_search_products` — product/item list/search by number,
  description, and product type.
- `ordrestyring_get_product` — product/item detail by id.
- `ordrestyring_search_hour_types` — hour types with linked time products.

```json
{
  "query": "service",
  "customerId": 456,
  "statusId": 7,
  "limit": 20
}
```

### Operations

- `ordrestyring_list_case_time_entries` — time registrations by case, date range,
  user, or employee when supported.
- `ordrestyring_summarize_time` — local aggregate of numeric time fields from
  returned registrations.
- `ordrestyring_list_case_materials` — material registrations by case and date
  range when supported.
- `ordrestyring_get_case_financials` — case economy/profitability fields where
  exposed by the schema.
- `ordrestyring_list_schedule` — planning/calendar entries by date range,
  employee, or case when supported.
- `ordrestyring_list_case_documents` — document/photo/attachment metadata only.
- `ordrestyring_list_case_quality_checks` — KS/checklist/form status by case.
- `ordrestyring_list_invoice_drafts` — invoice draft/pipeline records only; no
  send, book, export, or accounting mutation.
- `ordrestyring_get_case_activity` — case activities and status history.
- `ordrestyring_find_billable_cases` — the cases ready for billing review
  (hours pending, no invoice sent), each with the billable hours and the sales
  value of hours and materials that are neither invoiced nor on a draft,
  largest amount first, and the date work was last registered. Reads every
  billable case (up to 1,000; `complete` and `nextCursor` say when there are
  more) and lists `limit` of them. In the gateway the answer has a fixed form
  (`outputSchema`).
- `ordrestyring_get_case_work_summary` — combined hours/materials summary for a
  case.
- `ordrestyring_get_case_health` — case overview, activity, work, documents,
  quality checks, and billing readiness in one response.
- `ordrestyring_find_stale_cases` — find cases not updated for a configurable
  number of days.
- `ordrestyring_get_invoice_readiness` — case overview, uninvoiced work,
  existing drafts, and financials for billing review.
- `ordrestyring_get_billing_pipeline` — sales invoice drafts and invoices for
  pipeline review.
- `ordrestyring_get_unbilled_work_report` — summarize uninvoiced hours and
  materials.
- `ordrestyring_get_operational_model` — show the recommended
  Ordrestyring/e-conomic ownership boundary and live mutation coverage.
- `ordrestyring_get_business_report` — report wrapper for `hours`, `materials`,
  `case_profitability`, and `invoice_pipeline`.

Example:

```json
{
  "caseId": 123,
  "dateFrom": "2026-01-01",
  "dateTo": "2026-01-31",
  "limit": 100
}
```

### Operational Writes

These tools create or convert operational records directly when writes are
enabled and policy allows the underlying mutation:

- `ordrestyring_create_customer`
- `ordrestyring_create_case`
- `ordrestyring_create_case_activity`
- `ordrestyring_create_offer`
- `ordrestyring_convert_offer_to_case`
- `ordrestyring_create_product`
- `ordrestyring_update_product`
- `ordrestyring_delete_products`
- `ordrestyring_create_hour_type`
- `ordrestyring_update_hour_type`
- `ordrestyring_create_case_material`
- `ordrestyring_create_sales_invoice_draft`
- `ordrestyring_create_creditor`

Example:

```json
{
  "input": {
    "customerId": 123,
    "description": "Udskiftning af pumpe"
  },
  "reason": "Customer requested an offer.",
  "idempotencyKey": "offer-123"
}
```

### Long-Tail Reads

`ordrestyring_graphql_read` runs a validated GraphQL query operation for
long-tail read coverage.

```json
{
  "query": "query($cursor: String) { cases(pagination: {cursor: $cursor, limit: 10}, orderBy: {field: \"updatedAt\", direction: DESC}) { items { id caseNumber } nextCursor previousCursor } }",
  "variables": {
    "cursor": null
  }
}
```

Mutation and subscription documents are rejected before any network call.

## Rate Limits

Ordrestyring documents GraphQL rate limiting with `Retry-After`,
`X-RateLimit-Limit`, and `X-RateLimit-Remaining` headers. HTTP failures include
those values in formatted errors when Ordrestyring returns them. GraphQL
responses with an `errors` array are treated as tool errors even when HTTP status
is 2xx, matching Ordrestyring's documented error model.

## Schema Cache

Schema-aware tools cache authenticated introspection for the lifetime of the
server process. Use `ordrestyring_refresh_schema` after Ordrestyring changes the
schema or after enabling new API access on a token. Restarting the MCP server
also clears the cache.

## API Sources

- GraphQL docs: <https://graphql.ordrestyring.dk/docs>
- GraphiQL UI: <https://graphql.ordrestyring.dk/graphiql>
- Ordrestyring e-conomic integration: <https://ordrestyring.dk/integrationspartnere/e-conomic/>
- e-conomic app listing for Ordrestyring: <https://www.e-conomic.dk/apps-og-udvidelser/ordrestyringdk>
- Legacy REST API notice: <https://api.ordrestyring.dk/>
