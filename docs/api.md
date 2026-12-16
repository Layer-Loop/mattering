# The platform API, version 1

Run sealed-bid auctions, negotiations and limit matches from your own systems. Nobody, Mattering included, can read a bid before the agreed time, and every result comes with evidence you can check without trusting Mattering. The design and its assumptions are in the design notes of Mattering Cloud (private); the full description is served at `/api/v1/openapi.json`.

**Demonstration environment.** Proof of concept, not security reviewed. Results are not legally binding and no payment is made or arranged. Every response carries `Mattering-Environment: demonstration`.

Base URL: `https://mattering.ai/api/v1`. JSON in and out. Errors are `{ "error": { "code": "…", "message": "…" } }`.

## Who is calling

| `Authorization` | Who | Can |
| --- | --- | --- |
| `Bearer mk_test_…` | An integrator, by its API key | Create and run sessions, see everything in its own, manage webhooks |
| `Bearer tok_…` | A participant, by the token it got on joining | Bid, check in, disclose, cancel (negotiations), in its own session only |
| `Bearer mk_setup_test_…` | A company's setup key (Mattering Cloud) | Read its house terms, products and rule sets, and write drafts of changes for its people to approve ([setting up](setting-up.md)); nothing else |
| none | Anyone | Join with an invitation (`inv_…`), ask what an invitation is for (`GET /sessions/{id}/invitation?code=…`), read a round's policy, and see what a session shows the public |

API keys are issued through Mattering's console, which is invite-only for now; there is no sign-up. Identity stays with you: a participant is its keys and the label you give it.

Send `Idempotency-Key: <anything unique>` on any POST you might retry. The same key with the same request returns the first reply, so a retried bid is not a second bid; with a different request it is refused (`idempotency-mismatch`).

## The SDK

`@mattering/client` does all of the below from your code: it makes and keeps each participant's keys, seals on your machine, retries safely, discloses where its own keys open the bids, and checks every result against the evidence. It refuses to seal under a policy whose beacon it does not accept (drand quicknet unless you say otherwise), that names another session, or that seals bids differently from what the session says.

```ts
import { Mattering } from "@mattering/client";

// The organiser: an invoice-funding desk. Its age key is made here and never sent.
const desk = new Mattering({ apiKey: process.env.MATTERING_KEY });
const session = await desk.sessions.create({
  mechanism: "sealed-bid-auction",
  terms: { item: "Funding of invoice INV-88213", unit: "bps", minBid: 50, maxBid: 1500, rule: "lowest-bid", reserve: 900 },
  invitations: [{ label: "Funder A" }, { label: "Funder B" }],
});
save(session.secrets()); // the desk's age identity: keep it

// Each funder, on its own machine, with only its invitation.
const funder = await new Mattering().join("inv_…");
await funder.next();       // waits for bidding to open
await funder.bid(640);     // sealed here; only the envelope and a signature leave

// The desk's client opens the bids with its own key and publishes the result.
const result = await session.result();
const checked = await session.verify(); // { ok: true, matchesReported: true, outcome: … }
```

For a negotiation, `join(invitation, { limit, organisation: { keys, name } })` issues the agent's mandate locally. Add `domain` to the organisation, and the mandate names it: the platform then checks that the domain publishes the organisation key, at `https://<domain>/.well-known/mattering.json` or in DNS ([protocol §10.1](protocol.md)), refuses the join with `unverified` if it does not, and shows the check to both sides as `you.organisation` and `you.counterparty.organisation`, with when it was made. Then `next()` and `offer(price)` run round by round, and the client discloses each opened round for you. `secrets()` and `resume()` let a participant or organiser pick a session up again, in another process.

## A reverse auction, client-sealed

The organiser, an invoice-funding desk, creates the session. Under `organiser` confidentiality (the default) the bids are sealed to the desk's own age key, so only the desk can read them.

```bash
curl -s https://mattering.ai/api/v1/sessions \
  -H "authorization: Bearer $MATTERING_KEY" -H "idempotency-key: inv-88213" \
  -d '{
    "mechanism": "sealed-bid-auction",
    "terms": { "item": "Funding of invoice INV-88213", "unit": "bps", "minBid": 50, "maxBid": 1500, "rule": "lowest-bid", "reserve": 900 },
    "timing": { "biddingSeconds": 600 },
    "organiserRecipient": "age1…",
    "invitations": [{ "label": "Funder A" }, { "label": "Funder B" }]
  }'
```

To fix what is being sold, give `terms.sheet`, a term sheet ([protocol §10.2](protocol.md)), in place of `terms.item`: the item is its title, and every round's policy carries its hash, so every bid and offer is signed against those exact terms. Given only `terms.item`, the session's sheet is the item alone, so every session opens with a term sheet. Views show `terms.sheet` and `terms.sheetHash`, and the evidence includes the sheet. The SDK checks the sheet on joining, refuses unless it is the one expected with `join(code, { expectTermSheet })`, and refuses to seal in any round whose policy names other terms.

**Priced options** ([protocol §9.1](protocol.md)). Where the seller has priced its options in a version 2 sheet and the rule is `midpoint-then-options`, only the base price is negotiated, and the buyer chooses. Before joining, `mattering.terms(invitation)` returns the session's sheet, checked against its hash, and `priceTable(sheet, basePrice)` lists every combination of choices with its adjusted price, cheapest first. The buyer offers with `offer(basePrice, choices)`, naming one choice for every option term (`defaultChoices(sheet)` gives the ones the base assumes); the seller offers with `offer(basePrice)` and names none. The client checks the buyer's limit against its adjusted price, and the seller's against the lowest adjusted price of its base, before sealing; the choices leave only sealed. `verify()` gives the deal's adjusted `price`, with its `basePrice`, `options`, the adjustments added up and whether the seller's floor set the price. In a server-sealed session the choices go to the server with the price, `{ price, options }`, and the server checks the limits the same way before sealing.

The reply holds the session `id` and an invitation code for each funder. A funder joins with its code and its own Ed25519 public key, and keeps the token:

```bash
curl -s https://mattering.ai/api/v1/join -d '{ "invitation": "inv_…", "publicKey": "…" }'
```

Once two have joined, the organiser opens bidding (`POST /sessions/{id}/open`), or it opens at `timing.opensAt`. Each funder fetches the round's policy (`GET /sessions/{id}/round`), seals its bid on its own machine with `@mattering/core` (`prepareBidTo`), and sends only the envelope and the signed submission:

```bash
curl -s https://mattering.ai/api/v1/sessions/$ID/bids -H "authorization: Bearer $TOKEN" -H "idempotency-key: bid-1" -d @sealed-bid.json
```

When the drand round named in the policy comes, the bids open, to the desk alone. It reads them with its age identity (`verifyAuction` with `bidOpenerAs`), and publishes the result by disclosing the bids' file keys (`discloseBids`), which the engine checks against the evidence:

```bash
curl -s https://mattering.ai/api/v1/sessions/$ID/disclose -H "authorization: Bearer $MATTERING_KEY" -d '{ "fileKeys": { … } }'
curl -s https://mattering.ai/api/v1/sessions/$ID/result -H "authorization: Bearer $MATTERING_KEY"
```

### A private reserve, deciding after no winner, and confirming the winner

For a tender, where the organiser is buying, `terms.reserveVisibility: "private"` keeps the reserve's amount from the bidders: they know there is one. It is sealed to the organiser in the round's policy (auction policy version 5), so it can't change once bidding opens, and anyone with the file keys can check the result against it. It needs `confidentiality: "organiser"`.

With `terms.decisionDays` (1 to 30), no bid reaching the reserve doesn't end the auction. The session becomes `deciding` (event `session.no_deal`), every valid bid is binding until `decision.decideBy`, and the organiser chooses with `POST /sessions/{id}/decision`:

- `{ "choice": "accept" }`, or `"participant"` for a bid other than the best. The deal stands at once (phase `accepted`, event `session.accepted`), and so does its agreement record: the acceptance is proven as soon as the log is cosigned after it, usually within seconds.
- `{ "choice": "best-and-final", "bidders": [...], "reserve": 345000 }`: one more sealed round for the bidders named (by default, all with a valid bid; event `session.best_and_final`). They learn only that no bid was within the reserve. A bid worse than the bidder's own before is refused, and an invited bidder that doesn't bid keeps its bid.
- `{ "choice": "walk-away" }`: no winner. Not deciding in time is the same.

With `terms.confirmationDays` (1 to 30), the award is subject to the organiser's confirmation, as the bidders are told with the terms. When bidding closes the session becomes `deciding` (event `session.awaiting_confirmation`, `decision.awaitingConfirmation` and, for the organiser, `decision.provisional`), and the winning bid alone is binding until `decision.decideBy`: its bidder sees `decision.youAreProvisionalWinner`, and every other bidder `decision.yourBidReleased`, since no other bid can be confirmed. `{ "choice": "accept" }` confirms it: the deal and its record stand at once. `{ "choice": "walk-away" }`, or not confirming in time, lets the award lapse: no winner, and the result says `awardLapsed`. Only the winning bid can be confirmed. With `decisionDays` as well, one window serves both, the longer. No acceptance is taken in a window's last minute, so it can be cosigned in time.

The result gives the outcome, the receipt (with each round's evidence on the public log) and the file keys. Anyone you hand them to can check the result with `verifyAuction` and `bidOpenerWithFileKeys`, or `mattering check-demo`. A funder sees the winner and its own bid; an outsider sees neither.

## Approvals (Mattering Cloud)

Before a company's agent joins a negotiation, a person at the company approves what it may agree: the negotiation, the side, the terms and the limit. Mattering never approves anything itself. The company's policy, set in the console, says whether approvals are required, caps what anyone may approve, approves small requests on its own, and asks for two people above a threshold.

- `POST /approvals`, with the company's API key: `{ "invitation": "inv_…", "limit": 95 }` for a server-sealed negotiation, or `{ "invitation": "inv_…", "mandate": {…}, "opening": {…} }` for one sealed on the company's side (the opening lets the approver see the true limit). The side and the terms come from the negotiation itself. Returns the approval, `pending` or, within the policy's automatic range, `approved`. Refused with `beyond-policy` beyond its caps.
- `GET /approvals` (`?status=pending`) and `GET /approvals/{id}`: the company's own approvals.
- Each approval made since 14 December 2026 says why it needs the people it does, in `reason`, as the console's Approvals page does in one line:
  - `{ "by": "limits", "kind", "side", "unit", "value", "deal", "threshold" }`: the company's approval limits decided. `value` is what was checked, a deal's value (`deal: true`: the price times the quantity) or a price, and `threshold` the limit it was measured against. `kind` is `auto` (an agent may agree it on its own), `over-auto` (past that, so one person), `two-above` or `two-below` (past the two-people limit), `two-deal` (a sale worth more than the two-people limit), `no-auto` (no automatic range, so one person) or `no-limits` (no limits for this unit, so one person).
  - `{ "by": "rule", "rule": { "id", "identifier", "version", "row" }, "needed" }`: a pricing rule's row asked for more people (`needed`, 1 or 2) than the limits did.

  Approvals made before then have no `reason`.
- Join with the company's API key and `"approval": "apr_…"`. A company that requires approvals has its agent refused without one (`approval-required`), or with one for another negotiation, side, terms, a looser limit or a different mandate (`approval-mismatch`). An approval is used once.

The approver sees the limit, in the console; the other side never does. A company with no policy is unaffected, and joining with only an invitation works as before. In the SDK: `mattering.approvals.request(invitation, { limit })`, `approvals.wait(id)`, then `join(invitation, { limit, approval: id })`; with an API key, `join` sends it.

### Decisions after bidding

The same people approve what the organiser's agent decides after an auction: accepting a bid after no bid reached the reserve, confirming a provisional winner, or asking for a best-and-final round. Where the company's approval limits ask for it (the console's "Decisions after bidding need approval", `decisions` in the policy; by default, as approvals for joining), `POST /sessions/{id}/decision` with `accept` or `best-and-final` is not carried out at once:

- The reply's `decision.awaitingApproval` gives the approval's id, what was asked, `approveBy` and `approvalUrl`, where a person approves it in the console (event `session.awaiting_approval`; the company's webhooks get `approval.requested`). The approver sees every bid.
- The approval limits apply as to a limit: to the bid accepted, or to the new round's reserve. The company sells where the highest bid wins and buys where the lowest does. Within the automatic range it happens at once and is recorded; past a cap it is refused (`beyond-policy`).
- Approved, the decision happens at once, and the session goes on as without approvals. Refused, or not approved by `approveBy`, nothing happens: `decision.notApproved` says so (event `session.decision_not_approved`), and the agent may ask for something else while the window lasts.
- One decision waits at a time (`409`). `walk-away` needs no approval, and withdraws a decision waiting for one.
- While one waits, the company's webhooks get `approval.reminder` half way through the decision window and 12 hours before it closes.

Bidders see none of this: only that the organiser is deciding, and until when.

## Setting up (Mattering Cloud)

A company's house terms, products and rule sets can be prepared through the API with a setup key, as drafts that a person approves in the console before they go live: `GET /house-terms`, `/products`, `/rules`, and `POST /drafts`, `/drafts/{id}/check`, `/drafts/{id}/submit`. The company's API key can't write drafts, and a setup key can't negotiate. In the SDK: `new Mattering({ setupKey }).setup`; from a repository: `mattering-setup pull` and `push`. All of it, with who can do what: [setting-up.md](setting-up.md).

## Negotiations and limit matches

`"mechanism": "negotiation"` runs rounds between one buyer and one seller (`invitations` with `"role": "buyer"` and `"role": "seller"`): each seals one offer per round; if the buyer's is at least the seller's, the deal is at the midpoint; otherwise the next round, up to `terms.rounds`. `"limit-match"` is one round in which each side seals only its limit.

- Each side joins with its public key, its age recipient and, optionally, its firm's signed mandate (`issueMandate`), whose limit is a commitment.
- Round 1 begins once both are present: the second to join is, by joining; the first says so with `POST /sessions/{id}/check-in`.
- Offers open to the two parties only. After each round, either side discloses its file keys (`discloseStep`), and the engine checks them before going on.
- Either side may walk away with `POST /sessions/{id}/cancel`.

## Server sealing

For callers that cannot run code, such as a chat assistant, `"sealing": "server"` has Mattering hold the participants' keys and seal for them. Bids are then `{ "amount": 640 }`, offers `{ "price": 113500 }`, and a negotiation side joins with its `limit`, which becomes a mandate: offers beyond it are refused (`beyond-mandate`). Mattering could read or forge such bids, and every response says so in `trust`. A server-sealed side's limit is never shown to anyone else, during the negotiation or after it, unless it joins with `"discloseLimit": true`; once the negotiation has ended, its own view carries `you.limitOpening`, the opening of its mandate's commitment, for it to show an auditor or use in a dispute. A server-sealed limit match needs no bids at all.

## Events

`GET /sessions/{id}/events?after=N` lists events as JSON; with `Accept: text/event-stream` the same events come as a stream that resumes from `Last-Event-ID`. The organiser sees every event; a participant sees them without the other participants' names.

Webhooks send an integrator's events as they happen:

```bash
curl -s https://mattering.ai/api/v1/webhooks -H "authorization: Bearer $MATTERING_KEY" -d '{ "url": "https://desk.example/hooks/mattering" }'
```

The reply's `secret` is shown once. Each delivery is a POST of one event, with `Mattering-Signature: t=<unix seconds>,v1=<hex>`, the HMAC-SHA256 of `<t>.<body>` under the secret; `verifyDelivery` in `@mattering/platform/hosted` checks it. A failed delivery is retried with backoff, up to eight times, in order.

Events: `session.created`, `participant.joined`, `round.opened`, `bid.sealed` (who, not how much), `round.closed`, `round.released`, `round.result`, `session.finished`, `session.cancelled`, `session.expired`, `session.no_deal`, `session.accepted`, `session.best_and_final`, `agreement.accepted`; the company's approvals (Mattering Cloud): `approval.requested` and `approval.decided`; and its setup changes: `draft.submitted` and `draft.decided`.

`session.finished` says whether there was a deal (`data.deal`, with the round, or the auction's winner), so a workflow can branch on the event alone, and carries the agreement record's hash (`data.agreement`) where one was issued. No delivery carries an amount, a limit or a term sheet, as deliveries may pass through others' systems: read them with the key (`GET /sessions/{id}/result`, `GET /approvals/{id}`).

## Agreement records

A session that ends in a deal, or an auction with a winner, has an agreement record: the price, the terms and the parties in one document, signed by Mattering, in the format of [protocol section 12](protocol.md#12-agreement-records). The signing key is published at `https://mattering.ai/.well-known/mattering.json`, in the organisation format, so a reader checks the issuer as it checks any organisation's key.

- `GET /sessions/{id}/agreement`: the record, to the organiser and both parties; of an auction's bidders, only the winner (others get 403). 404 until the session ends in a deal, with the reason. The result and the session view carry its hash, issuer and time (`agreement`).
- `POST /sessions/{id}/agreement/acceptances` with `{ "organisation": <key>, "signature": <hex> }`: a party adds its organisation's signature over the record, as `acceptAgreement` in `@mattering/core/agreement` makes it; its role comes from its token. Its signature is checked first; the event `agreement.accepted` follows. Not in server-sealed sessions, where the organisation key is one Mattering made for the session.
- `references` on joining: up to five of the party's own, such as `{ "kind": "purchase-order", "id": "PO-5521" }`, carried in the record.

In server-sealed sessions Mattering holds both limits, so the record says whether each side dealt within its own (`authority`); client-sealed, it says `undisclosed`. `participant.agreement()` and `participant.verifyAgreement()` in `@mattering/client` read and check it, to level 3 with the side's own keys.

## From Zapier and n8n

[`integrations/n8n`](../integrations/n8n) (the community node `n8n-nodes-mattering`) and [`integrations/zapier`](../integrations/zapier) make Mattering one step in a workflow, with a company API key: start a negotiation from a product, with its fields; read a negotiation's result and a deal's agreement record; and start a workflow when a deal is reached, there is no deal, or an approval is requested or decided. They subscribe webhooks as above and check each delivery's signature. The negotiating stays with the agents, and approving with people in the console.

## Your records

With its API key, an integrator can read its own records:

- `GET /sessions`: its sessions, newest first, 50 at a time (`?limit=`, and `?before=` with the `next` value for the next page).
- `GET /webhooks/deliveries`: its recent webhook deliveries, newest first, failed attempts and retries included (`?webhook=` for one webhook).
- `GET /usage`: per day, sessions created, bids sealed, deliveries made and delivery attempts that failed (`?days=`, up to 60). A bid retried with the same `Idempotency-Key` counts once.

## Limits

100 new sessions per integrator per day, 50 participants per session, 10 rounds per negotiation, rounds of 30 seconds to 7 days, 10 webhooks per integrator.
