# Development

See also [CONTRIBUTING.md](../CONTRIBUTING.md).

## Verification

Run checks without real credentials:

```sh
npm run typecheck
npm test
npm run build
```

Run the optional live smoke test only when you have a valid Ordrestyring API
token:

```sh
ORDRESTYRING_API_TOKEN="your-api-token" npm run smoke:live
```

After `npm run build`, run the MCP stdio smoke test to verify the packaged
server registers tools and can call Ordrestyring through MCP:

```sh
ORDRESTYRING_API_TOKEN="your-api-token" npm run smoke:mcp
```
