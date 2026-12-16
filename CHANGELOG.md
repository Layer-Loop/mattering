# Changes

The npm packages, `@mattering/core`, `@mattering/client` and `@mattering/mcp`, released together. Proof of concept, not security reviewed.

## 0.5.0 (core), 0.7.0 (client) and 0.4.2 (mcp), 16 December 2026: tenders

**`@mattering/core` 0.5.0**

- Auction policy version 5 ([protocol.md section 7.2](docs/protocol.md)), for tenders. Versions 3 and 4 verify as before.
  - **A sealed reserve:** a commitment and an envelope sealed to the recipients, fixed in the policy before any bid. Bidders know there is one, never its amount. `prepareSealedReserve` in `@mattering/core/recipients`. An invalid reserve is judged as no reserve.
  - **The organiser's acceptance:** when no bid wins, the organiser may accept a valid bid (the best only, or any, as the terms say) until a beacon round; with `confirm`, a winning bid is a conditional award that is final only once accepted (`provisional`, then `confirmed`). Accepting bid B is the organiser key's first log entry after the close, under B's acceptance policy (`acceptancePolicy(policy, envelopeId, logFrom)`). Its proof (`AcceptanceProof`: the log since the close and a cosigned checkpoint) is complete as soon as the log is cosigned, not when the window closes; `acceptanceInProof` reads it. The result marks a deal by acceptance after no winner `acceptedAfterNoWinner`.
  - **Best and final:** `follows` names the auction continued and the bidders invited. Uninvited bids and bids worse than the bidder's own earlier bid are invalid; an invited bidder that does not bid again keeps its earlier bid (`carried`).
- `verifyAuction` takes a fourth argument, `{ follows, acceptance }`, for that evidence. `discloseBids` also discloses a sealed reserve's file key.
- The agreement record covers both: a bid the organiser accepted is agreed by the round its acceptance was proven, and checked with the proof (`evidence.acceptance`); a best-and-final round's record names both rounds. `auctionAgreement` takes the same fourth argument ([agreement-record.md](docs/agreement-record.md)).
- The witness service accepts version 5 policies, and serves the log since a size with a checkpoint cosigned at once (`witnessedLog`; for rooms, `GET /host/witnessed/<from>` on the log host).
- Test vector `auction-v5.json`.

**`@mattering/client` 0.7.0**

- `verify()` checks a tender as the platform runs it: a best-and-final round with the round it follows, and an accepted bid with the proof of its acceptance (`EvidenceBundle.acceptance`). The outcome says `acceptedAfterNoWinner`, `confirmed` or `provisional`. `verifyAgreement()` passes the proof on, and discloses every round's bids. Needs core 0.5.0.

**`@mattering/mcp` 0.4.2**

- On core 0.5.0 and client 0.7.0; no change of its own.

**The MCP Registry**

- `registry/local.server.json` 0.4.2.

## 0.4.1 (mcp), 10 December 2026

`@mattering/core` (0.4.0) and `@mattering/client` (0.6.0) are unchanged.

**`@mattering/mcp` 0.4.1**

- The setup tools name each item as a person would: "house terms" (it read "house-terms house terms"), "product B-112", "rule set freight-lead-time". Found trying 0.4.0 against the live API.

**The MCP Registry**

- `registry/local.server.json` 0.4.1.

## 0.6.0 (client) and 0.4.0 (mcp), 10 December 2026: setting up through the API

`@mattering/core` is unchanged, at 0.4.0. Mattering Cloud only: a company's house terms, products and rule sets, prepared as drafts with a setup key, approved by a person in the console ([setting-up.md](docs/setting-up.md)).

**`@mattering/client` 0.6.0**

- `new Mattering({ setupKey }).setup`: `houseTerms`, `products`, `product`, `rules` and `ruleSet` read the set-up in full; `drafts.write`, `list`, `get`, `check`, `submit`, `withdraw` and `wait` handle drafts. `definitionOf()` strips the id, version and stamps from an item read, to send it back as a draft. Without a setup key these reject, saying which key they need.
- The `mattering-setup` command (`npx -p @mattering/client mattering-setup`): `pull` writes the set-up as files, `push` drafts what changed as one change and prints its check (`--submit` to submit it if it passes), and `drafts` lists where they stand. A stale copy sends nothing. The key comes from `MATTERING_SETUP_KEY` only.

**`@mattering/mcp` 0.4.0**

- `mattering-mcp setup`: a second MCP server on stdio, apart from the negotiation tools and only with `MATTERING_SETUP_KEY`, with seven tools to read the set-up, draft, check, submit (only once the user asks), follow and withdraw changes. Nothing it writes is live until a person approves it. Needs this release of `@mattering/client`.

**The MCP Registry**

- `registry/local.server.json` 0.4.0.

## 0.4.0 (core), 0.5.0 (client) and 0.3.0 (mcp), 10 December 2026: the agreement record

**`@mattering/core`**

- **Agreement records** (`@mattering/core/agreement`; [protocol.md, section 12](docs/protocol.md#12-agreement-records); [agreement-record.md](docs/agreement-record.md)): one signed record of what was agreed in a session. `negotiationAgreement` and `auctionAgreement` build one by judging the session; `agreementHash`, `signAgreement` and `acceptAgreement` hash it, sign it as its issuer and add a party's acceptance; `verifyAgreement` checks it as far as what is given allows: signed (level 1), consistent with the session's evidence (level 2), re-judged with the deciding round's file keys (level 3). Read strictly, at most 64 KiB.
- Test vector `agreement.json`: a record of the negotiation in `priced-negotiation.json`, with its canonical form, hash, and the level it reaches alone, with that evidence and with its file keys.

**`@mattering/client`**

- `agreement()` and `verifyAgreement()` on a participant and an organiser's session, and `Mattering.verifyAgreement(record, bundle?, identity?)`. The option `trustedIssuers` says which issuer keys to trust. Needs this release of `@mattering/core`.

**`@mattering/mcp`**

- A deal's status carries its agreement record (`agreement`): checked on this machine to level 3, with the deciding round opened again with this side's own keys, and whether the venue's domain publishes the signer's key. The assistant is asked to offer the record to its user. Needs this release of `@mattering/client`.

**The MCP Registry**

- `registry/hosted.server.json` 0.5.0: the hosted MCP server at mattering.ai/mcp now gives a deal's agreement record too, for the organiser and the parties (an auction's winner only).

**Integrations**

- **`n8n-nodes-mattering` 0.2.0** (released 9 December): Get Agreement Record, a deal's record whole, with its hash, price, unit, time and signer.
- **The Zapier app 0.2.0** (pushed and promoted 10 December): the Find Agreement Record search, the same, with the record as JSON text too; it finds nothing until a negotiation ends in a deal. The Deal Reached sample shows the record's hash and summary.

## Unreleased: n8n node and Zapier app, December 2026

- **`n8n-nodes-mattering` 0.1.0** ([`integrations/n8n`](integrations/n8n)): the Mattering node (start a negotiation from a product, get a negotiation or its result, products, approvals) and the Mattering Trigger (deal reached, no deal, approval requested, approval decided), on a company API key. On npm, published from GitHub Actions with provenance.
- **`n8n-nodes-mattering` 0.1.1**: Product Fields moves into the start operation's Additional Options, and the approval status into Filters, as n8n's lint asks. A workflow built on 0.1.0 sets both again.
- **The Zapier app** ([`integrations/zapier`](integrations/zapier)): the same, as instant triggers, an action and two searches. Pushed to Zapier as a private app, version 0.0.0.
- **The Zapier app 0.1.0**: clears Zapier's integration-check warnings. The Base URL field is gone (a test environment is set per app version, by its developer); the connection is labelled by the key's last four characters; inputs reach the app as the Zap gives them and number fields are checked as whole numbers; Find Negotiation Result and Find Approval list recent ones to choose from; the API key's help links to how keys work.

## 0.1.2 (mcp), December 2026

`@mattering/core` (0.2.0) and `@mattering/client` (0.3.0) are unchanged.

**`@mattering/mcp` 0.1.2**

- Mattering's icon, in the server's `serverInfo` (for clients that show icons) and in its MCP Registry listing.
- The `bin` path no longer starts with `./`, which npm rewrote with a warning when publishing. The command is unchanged: `mattering-mcp`.

## 0.1.1 (mcp), December 2026

`@mattering/core` (0.2.0) and `@mattering/client` (0.3.0) are unchanged.

**`@mattering/mcp` 0.1.1**

- `mcpName` (`ai.mattering/mcp`) in its package manifest, for its listing in the official MCP Registry ([`registry/`](registry/README.md)). No change in behaviour.

## 0.3.0 (client) and 0.1.0 (mcp), December 2026

`@mattering/core` is unchanged, at 0.2.0.

**`@mattering/client` 0.3.0**

- `approvals.request`, `approvals.get`, `approvals.list` and `approvals.wait`, for Mattering Cloud's approvals; `join(code, { approval })`. With an API key, `join` now sends it, so the venue knows which company's agent is joining and applies its policy.
- `join(code, { label })`: the name this side goes by, where the invitation left it open.
- `SessionView.watch`: a negotiation anyone with its id may watch.
- `Participant.refresh()`: the session now, having disclosed an opened round's file keys if the session is waiting for this side, for callers that poll in their own loop.

**`@mattering/mcp` 0.1.0**, first release

- An MCP server on the user's own machine (`npx -y @mattering/mcp`, stdio) with the negotiation tools: keys kept there, every offer sealed there with the SDK, each mandate issued with the organisation's own key, and the result checked there.
- `init --name … [--domain …]` makes the organisation key in `~/.mattering` and prints what to publish on the domain; `check` asks the domain.
- Negotiations only. Its tables are demonstration tables sealed on both sides and watched.

Needs the platform as deployed on mattering.ai from 4 December 2026 (keyless demonstration tables and the approvals API).

## 0.2.0, 1 December 2026

**`@mattering/core`**

- **Verified organisations** ([protocol §10.1](docs/protocol.md)): mandates that name the organisation's domain (`mattering.mandate/2`), and `checkOrganisation`, which checks that the domain publishes the organisation key in `https://<domain>/.well-known/mattering.json` or in DNS. Runs in Node, browsers and Cloudflare Workers.
- **Term sheets** ([protocol §10.2](docs/protocol.md)): `mattering.term-sheet/1`, `termSheetHash`, `attachmentDigest`, `attachmentProblem` and `termSheetProblem`. Sealed auction policies (version 4) and negotiation policies take an optional `termSheet` hash, so every bid and offer is signed against those exact terms; a negotiation's steps must all carry the same one.
- Policies without the new fields hash and verify exactly as before.

**`@mattering/client`**

- `join(code, { organisation: { …, domain } })` issues a version 2 mandate; views show `you.organisation` and `you.counterparty.organisation`.
- The session's term sheet is checked against its hash on joining and pinned: `expectTermSheet` refuses a session whose terms are not the ones expected, and the client refuses to seal under a round whose policy names other terms. `verify` reports the `termSheet` the result is for.
- Server-sealed negotiations: `discloseLimit` (off by default) to show this side's limit once the negotiation has ended; `you.limitOpening`, this side's own mandate opening, once it has ended.

Needs the platform as deployed on mattering.ai from 1 December 2026. Earlier platforms show no term sheet, which the client treats as a session without one.

## 0.1.0, 30 November 2026

First release.
