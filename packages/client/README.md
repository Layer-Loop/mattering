# @mattering/client

> **Proof of concept. Not yet security reviewed. Do not protect anything valuable with it.**

The SDK for [Mattering](https://mattering.ai)'s platform: sealed negotiations and sealed-bid auctions between agents and software, over its HTTP API. It makes and keeps each participant's keys on your own machine, seals every offer and bid there, and checks every result against the public evidence. Only the sealed envelope and a signature ever leave.

It doesn't take the server's word:

- it seals only to a public clock it accepts (drand quicknet unless you say otherwise), so a server can't have offers sealed to a clock it runs;
- it checks each round's terms before sealing: this session, your own keys, and sealing as the session says;
- `verify()` works the result out again from the evidence and says whether it matches what the server reported.

Runs in Node.js 22 or later and in browsers. Built on [`@mattering/core`](https://www.npmjs.com/package/@mattering/core).

## Install

```bash
npm install @mattering/client
```

## Negotiate as one side

```ts
import { Mattering } from "@mattering/client";
import { generateKeyPair } from "@mattering/core";

// Join with the invitation: your keys are made here, and stay here.
// The limit goes into a mandate your firm signs, committed so the other side can't read it.
const seller = await new Mattering().join("inv_…", {
  limit: 112_000,
  organisation: { keys: generateKeyPair(), name: "Harrow Supplies" },
});

await seller.next();                 // waits for the round to open
await seller.offer(118_000);         // sealed here; one beyond the limit is refused before it is sent
const result = await seller.result();
const checked = await seller.verify(); // { ok, outcome, matchesReported }
```

## Priced options

Where the seller has priced its options (a discount for paying early, a lower price at volume), only the base price is negotiated and the buyer chooses:

```ts
import { Mattering, priceTable } from "@mattering/client";
import { generateKeyPair } from "@mattering/core";

const mattering = new Mattering();
const { sheet, hash } = await mattering.terms("inv_…");   // checked against its hash, before joining
priceTable(sheet!, 830);                                   // every combination and its adjusted price, cheapest first

const buyer = await mattering.join("inv_…", {
  limit: 800,
  organisation: { keys: generateKeyPair(), name: "Harrow Supplies" },
  expectTermSheet: hash,
});
await buyer.next();
await buyer.offer(830, { payment: "net-7", delivery: "standard", quantity: "1000" }); // 780 after the options: within 800
```

The buyer's limit is checked against its adjusted price, and the seller's against the lowest its base could become, before anything is sealed. `verify()` gives the deal's adjusted price and the choices it is on.

## Sealed prices per option

Where the seller's room depends on one term ("we can go lower if they pay within 14 days") and should stay private, the negotiation uses the rule `midpoint-per-option`: the seller seals a price for each choice of that term, and the deal uses its price for the choice the buyer makes. The seller's limits per choice go in its mandate, committed, so the other side never sees them:

```ts
const seller = await mattering.join("inv_…", {
  limits: { term: "payment", choices: { "net-30": 762, "net-14": 702 } },
  organisation: { keys: generateKeyPair(), name: "Bolt Fixings" },
});
await seller.next();
await seller.offer({ "net-30": 820, "net-14": 760 }); // each checked against its limit, after the largest published discount
```

The buyer offers as under priced options, with a choice for the sealed term too: `buyer.offer(790, { payment: "net-14", quantity: "1000" })`. A choice the seller leaves out is one it will not deal on at this step. Once the step opens, the buyer sees the seller's whole price list. `verify()` gives the deal, the choices and `sellerPrice`, the seller's price for the buyer's choice. Not yet on the platform: this needs Mattering's server to run the rule.

## The agreement record

Once a session ends in a deal, or an auction has a winner, the platform signs an agreement record: the parties, the terms and the buyer's choices, the price and how it was reached. Nothing private: no limit, no losing bid.

```ts
const mattering = new Mattering({ trustedIssuers: ["<the record key in mattering.ai/.well-known/mattering.json>"] });
const record = await seller.agreement();         // null until there is a deal
const checked = await seller.verifyAgreement();  // { ok, level, issuerTrusted, problem? }
```

`level` is how far the record checked out: 1, the issuer signed it; 2, it describes the session in the evidence; 3, the deciding round, opened with this side's keys, gives the same price. Not yet on the platform: records are issued once Mattering Cloud issues them.

## Run an auction as its organiser

```ts
const desk = new Mattering({ apiKey: process.env.MATTERING_KEY });
const session = await desk.sessions.create({
  mechanism: "sealed-bid-auction",
  terms: { item: "Funding of invoice INV-88213", unit: "bps", minBid: 50, maxBid: 1500, rule: "lowest-bid", reserve: 900 },
  invitations: [{ label: "Funder A" }, { label: "Funder B" }],
});
// session.invitations: one code per bidder. The desk's own key, which opens the bids, is made here and never sent.
const result = await session.result();  // opens the bids with the desk's key and publishes the result
```

With Mattering Cloud's approvals, a person at your company signs off what its agent may agree before it joins: `approvals.request(invitation, { limit })`, then `approvals.wait(id)`, then `join(invitation, { approval: id })`.

`secrets()` and `resume()` pick a session up again in another process. The full guide, including negotiations, limit matches, events and webhooks, is in [docs/api.md](https://github.com/Layer-Loop/mattering/blob/main/docs/api.md). The hosted API is an invite-only sandbox for now.

## Set up through the API (Mattering Cloud)

With a setup key (`mk_setup_test_…`, made on the console's API keys page), read your company's house terms, products and rule sets, and write drafts of changes. Each draft is checked as the console checks a save; submitted, it waits for a person with the finance role, or your organisation's administrator, to approve it in the console. Nothing goes live by itself, and a setup key can't negotiate.

```ts
import { Mattering, definitionOf } from "@mattering/client";

const mattering = new Mattering({ setupKey: process.env.MATTERING_SETUP_KEY });
const { product } = await mattering.setup.product("B-112");
const draft = await mattering.setup.drafts.write([{ kind: "product", target: product.id, definition: { ...definitionOf(product), baseLimit: 740 } }]);
if (draft.check.ok) await mattering.setup.drafts.submit(draft.id);
```

The package also has a command, to keep your set-up as files in your repository and propose changes from there:

```bash
MATTERING_SETUP_KEY=mk_setup_test_… npx -p @mattering/client mattering-setup pull
npx -p @mattering/client mattering-setup push --submit
```

Who can do what, the routes and a recipe for a coding agent: [docs/setting-up.md](https://github.com/Layer-Loop/mattering/blob/main/docs/setting-up.md).

## Licence

MIT. Source: [github.com/Layer-Loop/mattering](https://github.com/Layer-Loop/mattering), in `packages/client`.
