# mcp-server-ordrestyring

A [Model Context Protocol](https://modelcontextprotocol.io) server for the Ordrestyring GraphQL API. It lets Claude, or any other MCP-capable assistant, answer questions about a trades or service business run in Ordrestyring: cases, customers, time and materials, planning, documents, quality checks and invoice drafts. When changes are turned on, it can also create customers, cases, offers, materials and invoice drafts.

> **Disclaimer:** This is an independent, unofficial project. It is not
> developed, endorsed or supported by Ordrestyring. "Ordrestyring" and the
> Ordrestyring GraphQL API are referenced only to describe what this server
> talks to. You need your own Ordrestyring API token, and use of the API is
> subject to Ordrestyring's own terms.

- **Reads by default.** Changes need an explicit opt-in, a policy that allows them, a reason and an idempotency key for the audit trail.
- **Answers, not raw lists.** Overview tools combine hours, materials, documents and billing status for a case, or find the cases that are ready to invoice or have gone quiet.
- **Built to be run for others.** The token is kept out of errors, logs and results, and a host can embed the tools and act for the person asking.

## What you can ask

The answers below are shortened. The company, customers and numbers are made up.

**"Which cases are ready to invoice?"**
> 7 cases are finished with uninvoiced work: the largest is case 2417 for Harbour Housing (38 hours and 12,400.00 in materials). 2 of them still have an open quality check.

Uses `ordrestyring_find_billable_cases` and `ordrestyring_get_invoice_readiness`.

**"How are we doing on case 2390?"**
> 64 hours registered, materials 18,200.00, 14 photos and 2 documents, and the final checklist is not filled in. No invoice draft yet.

Uses `ordrestyring_get_case_health`.

**"Which cases have not been touched for three weeks?"**
> 5 cases: 2 waiting for the customer, 3 with no activity since the site visit.

Uses `ordrestyring_find_stale_cases`.

**"Who is booked on what next week?"**
> 9 entries for 4 employees. Maria is on case 2412 all week; Jonas has Tuesday and Wednesday free.

Uses `ordrestyring_list_schedule`.

**"How much uninvoiced work do we have?"**
> 212 hours and 46,800.00 in materials across 19 cases.

Uses `ordrestyring_get_unbilled_work_report`.

**"Make an offer for Bluebell Bakery: replacing the circulation pump."**
> Offer created for Bluebell Bakery with the description "Replacing the circulation pump". It can be turned into a case when accepted.

Uses `ordrestyring_create_offer`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Cases and customers | Search and read cases, customers, suppliers, products and hour types; create customers, cases and activities |
| Time and materials | Read time and material registrations and summaries per case; register materials |
| Planning | Read the schedule by date, employee or case |
| Documents and quality | Read document and photo metadata and checklist status |
| Billing | Billing readiness, uninvoiced work, invoice drafts and the pipeline; create an invoice draft (nothing is sent or booked) |
| Offers and products | Create offers and convert them to cases; create, update and delete products; hour types |
| Reports | Hours, materials, case profitability and the invoice pipeline |
| Everything else | A guarded GraphQL read for fields the focused tools do not cover |

Every tool is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 20.11 or later and an Ordrestyring API token. Build from source:

```bash
git clone https://github.com/borgels/mcp-server-ordrestyring.git
cd mcp-server-ordrestyring
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add ordrestyring \
  --env ORDRESTYRING_API_TOKEN=<token> \
  -- node /path/to/mcp-server-ordrestyring/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "ordrestyring": {
      "command": "node",
      "args": ["/path/to/mcp-server-ordrestyring/dist/transports/stdio.js"],
      "env": {
        "ORDRESTYRING_API_TOKEN": "<token>"
      }
    }
  }
}
```

Ask the assistant to call `ordrestyring_diagnostics` first to check the token. Writes, the policy file, the audit log and the HTTP transport are described in [docs/configuration.md](docs/configuration.md).

## Security in short

- Every caller acts with the rights of one Ordrestyring API token. Put per-user access control in a gateway in front of the server.
- The token is read only from the environment, never from tool arguments, is never sent to another host, and is kept out of errors, logs and results.
- Text from Ordrestyring is treated as data, not as instructions.
- Cases, customers and time registrations contain personal data, which reaches the language model your client uses.

The security model and threat model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): every tool, the GraphQL read tool, rate limits, the schema cache and API sources.
- [docs/configuration.md](docs/configuration.md): credentials, client configuration, the write policy and the HTTP transport.
- [docs/security.md](docs/security.md): audit, security model and threat model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`).
- [docs/development.md](docs/development.md): checks and live smoke tests.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.6.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
