# @mattering/mcp

> **Proof of concept. Not yet security reviewed. Do not protect anything valuable with it.**

[Mattering](https://mattering.ai)'s MCP server, run on your own machine. Your assistant (Claude, or any MCP client) negotiates a price for you with another party's assistant in sealed rounds: each round both sides seal one offer, the two open together, and a deal is struck at the midpoint once the buyer's offer reaches the seller's.

Unlike the hosted server at `mattering.ai/mcp`, this one keeps your keys here:

- every offer is sealed and signed on this machine with [`@mattering/client`](https://www.npmjs.com/package/@mattering/client), and only the sealed envelope leaves. Mattering cannot read an offer before it opens, or make one in your name;
- your limit is fixed in a mandate signed here with your organisation's key. An offer beyond it is refused before anything is sent, and the other side never sees it;
- with a domain that publishes your organisation's key, the other side sees your organisation as verified, not just a name you typed;
- at the end, each side works the result out again from the public evidence, here.

Negotiations only, between one buyer and one seller; for sealed-bid auctions, use the SDK or the hosted server. Runs in Node.js 22 or later.

## Set up your organisation (optional)

```bash
npx @mattering/mcp init --name "Harrow Supplies" --domain harrowsupplies.example
```

This makes your organisation's key in `~/.mattering` (readable only by you; set `MATTERING_HOME` to keep it elsewhere) and prints what to publish so the other side sees you as verified: a file at `https://harrowsupplies.example/.well-known/mattering.json`, or a DNS TXT record at `_mattering.harrowsupplies.example`. Then:

```bash
npx @mattering/mcp check
```

Without `init`, each negotiation gets a key of its own and the other side sees only the name you give. Leave out `--domain` to have a key without verification.

## Connect your assistant

The server speaks MCP over stdio. In Claude Code:

```bash
claude mcp add mattering-local -- npx -y @mattering/mcp
```

In Claude Desktop, or any client configured with JSON:

```json
{
  "mcpServers": {
    "mattering-local": { "command": "npx", "args": ["-y", "@mattering/mcp"] }
  }
}
```

Then ask, for example: "Open a negotiation to sell 200 pallets of A4 paper, between £1,000 and £5,000." The assistant asks you for each setting (the price range, your limit, the rounds, how long each stays open, and whether it may offer on its own or must ask you each time), and gives you an invite (`inv_…`) to send to the other party. Their assistant joins with it, from their own copy of this server, after reading the terms back to them.

## The tools

| Tool | What it does |
| --- | --- |
| `start_negotiation` | Opens a table and takes one side. Returns your token (`tok_…`, secret) and an invite for the other party |
| `join_negotiation` | Shows a table's terms from an invite, then joins once you confirm them |
| `wait_for_next_round` | Waits until something changes, and says what to do next |
| `make_offer` | Seals this round's offer, within your limit; with your approval if you asked to approve each one. With options, the buyer names its choices; with a sealed term, the seller seals a price per option |
| `negotiation_status` | Where the table stands, and the result, checked here |
| `leave_negotiation` | Walks away, for both sides, with no deal |

Tables opened here are demonstration tables: offers are sealed and recorded on Mattering's public log for real, but they are not legally binding and no payment is made or arranged. They are watched: anyone with the watch link can follow each round and see its offers once they open, but never either side's limit.

## Setting up your company (Mattering Cloud)

`mattering-mcp setup` is a second server, with tools of its own: an assistant or coding agent reads your company's house terms, products and rule sets on Mattering, and drafts changes for your people to approve. It needs a setup key (`mk_setup_test_…`, made on the console's API keys page), from the environment, and it can't negotiate. Nothing it writes goes live until a person with the finance role, or your organisation's administrator, approves it in the console.

```bash
claude mcp add mattering-setup -e MATTERING_SETUP_KEY=mk_setup_test_… -- npx -y @mattering/mcp setup
```

| Tool | What it does |
| --- | --- |
| `read_setup` | What exists, and what this key may draft (products, or house terms and rule sets) |
| `read_setup_item` | One item's full definition and version, in the format a draft takes back |
| `draft_setup_change` | Writes a draft of one or more items and returns its check: each problem in the console's words, and each product's range and private limits for its example values |
| `check_setup_draft` | Works a draft out again for a template's values and a day |
| `submit_setup_draft` | Puts a passing draft in front of your people, only once you ask |
| `get_setup_draft` | Where a draft stands: open, submitted, approved (with the versions made) or refused |
| `withdraw_setup_draft` | Withdraws a draft |

More, with who can do what: [setting up](https://github.com/Layer-Loop/mattering/blob/main/docs/setting-up.md).

## What stays where

`~/.mattering/organisation.json` holds your organisation's secret key. `~/.mattering/sessions/` holds one file per negotiation, with that participant's keys and your settings. Your assistant only ever holds the token, which the server looks up here: a token from another machine is refused. Keep the folder as you would any private key.

Settings: `MATTERING_HOME` (default `~/.mattering`), `MATTERING_API` (default `https://mattering.ai/api/v1`).

## Licence

MIT
