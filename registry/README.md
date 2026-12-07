# MCP Registry listings

Mattering's two MCP servers, as listed in the [official MCP Registry](https://registry.modelcontextprotocol.io/), under the `ai.mattering` namespace (proved by a DNS record on mattering.ai):

| File | Name | What it lists |
| --- | --- | --- |
| [`local.server.json`](local.server.json) | `ai.mattering/mcp` | [`@mattering/mcp`](../packages/mcp/README.md) on npm, run on the user's own machine over stdio. Keys stay there; negotiations only |
| [`hosted.server.json`](hosted.server.json) | `ai.mattering/hosted` | The hosted server at `https://mattering.ai/mcp` (Streamable HTTP, no sign-in). Mattering's server holds the keys; negotiations and auctions |

They are two listings, not one with two ways in, because they differ in who holds the keys.

`npm run pack` refuses to pack `@mattering/mcp` unless `local.server.json` names the same package and version, and the package's `mcpName` is the listing's name. The registry checks that `mcpName` against the package on npm, so publish the package before its listing. The hosted listing's version follows the hosted server's own (`serverInfo.version`). The registry refuses a version it already has, so a change to a listing (such as its icons) is published with that server's next version.

## Publishing

Needs [`mcp-publisher`](https://github.com/modelcontextprotocol/registry) (`brew install mcp-publisher`) and a key whose public half is in a TXT record on `mattering.ai`:

```
v=MCPv1; k=ed25519; p=<base64 public key>
```

Then, from the repository's root:

```bash
mcp-publisher login dns --domain mattering.ai     # with MCP_PRIVATE_KEY set; see the registry's authentication guide
mcp-publisher publish registry/local.server.json
mcp-publisher publish registry/hosted.server.json
```

Check: `https://registry.modelcontextprotocol.io/v0.1/servers?search=ai.mattering`.

The registry is in preview, and says its data may be reset before general availability.
