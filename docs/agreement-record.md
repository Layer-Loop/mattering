# The agreement record: what was agreed, in one signed, checkable format

**Decided 9 December 2026 (section 10).** Built, and released in `@mattering/core` 0.4.0 and `@mattering/client` 0.5.0. In Core: the format, hash, signatures and checking are in `@mattering/core/agreement`, specified in [protocol.md, section 12](protocol.md#12-agreement-records). Mattering's platform issues them: a session that ends in a deal has a record, read with `GET /sessions/{id}/agreement`, given by both MCP servers and by the Zapier and n8n integrations ([api.md](api.md#agreement-records)).

## 1. What it is, and why

A session ends with evidence: policies, sealed offers or bids, the witness's log, cosignatures and the beacon's signatures. That evidence proves what happened, but only to someone who can run a verifier over it. Everything that comes after the deal (paying, delivering, keeping score, settling a dispute) needs something simpler: **one record that says what was agreed, by whom, on what terms, at what price, and how to check it.**

The agreement record is that record. It brings together three things the roadmap had kept apart:

- Phase 3's **deal record**: the term sheet, the buyer's choices, the base and adjusted price;
- Phase 5's **signed results**;
- Phase 6's **input to checkout and payment** (AP2 and others).

The parts are split as for the rest of Mattering:

- **Open, in Core:** the format, its hash, the signature scheme and the verifier, so anyone can read and check a record without Mattering.
- **Mattering Cloud's part:** issuing signed records for its sessions, keeping them, and the audit pack.

**It is a non-binding record.** It says what the parties' agents agreed, under rules both accepted, with evidence that the rules were followed. Whether that becomes an obligation is for the parties, through their own contract or the payment that carries the record. Mattering can't see a delivery or a payment, and the record doesn't claim either.

## 2. What a reader can check

| Question | Answered by | Strength |
| --- | --- | --- |
| **Who agreed?** | Each party's agent key, and the organisation key that signed its mandate. Where the mandate names a domain, the domain and when it was checked. | Cryptographic for the keys. For the domain, as strong as the check at that time (protocol section 10.1). |
| **What was agreed?** | The term sheet: its hash, and the sheet itself. The buyer's choices, where the sheet has options. | Cryptographic. Every round's signed rules name the same sheet hash. |
| **At what price?** | The deal price, and how it was reached: the base price, the seller's price for the chosen option (sealed prices per option), the adjustments added up, and whether the seller's floor applied. | Re-derived from the opened offers, where the reader holds them (section 6). |
| **When?** | The round that produced the deal, and its beacon round's scheduled time. | Bounded by the beacon and the cosigned log. |
| **Under what rules?** | The mechanism, the settlement rule, and each round's policy hash. | Cryptographic. |
| **Within authority?** | Each side's mandate, by hash, and, where an opening was disclosed to the issuer, whether the agreed price was within it. | Within or beyond, only with a disclosed opening; otherwise "undisclosed" (protocol section 10). |
| **Nothing shifted?** | The term sheet and the price are bound into one hash, which the issuer signs. | Cryptographic. |

**What it never contains:**
- a party's **limit** or a mandate's **opening**;
- the seller's **room to move per option**;
- the **content of a rule set**;
- a losing bid.

## 3. The format

A JSON object, read strictly: unknown fields are refused, as for term sheets, since they would change the hash unseen. Canonical JSON and labelled hashes are as in protocol section 2.

```text
{
  format: "mattering.agreement/1",
  session: { id, mechanism, rule, rounds: [policyHash, …], origin },
  terms: { termSheet, sheet, choices? },
  price: { unit, price, base?, sellerPrice?, basisPoints?, perUnit?, atFloor? },
  parties: [ { role, label, signer, mandate?, organisation?, authority? }, … ],
  agreedAt: { round, beaconRound, time },
  rules?: [ { by, hash }, … ],
  references?: [ { by, kind, id }, … ],
  supersedes?,
  issuer: { key, name },
  signature,
  acceptances?: [ { role, organisation, signature }, … ]
}
```

| Field | Meaning |
| --- | --- |
| `session.id` | The session the agreement came from. |
| `session.mechanism` | `negotiation` or `sealed-bid-auction`. |
| `session.rule` | The settlement rule: `midpoint-if-crossed`, `midpoint-then-options` or `midpoint-per-option` for negotiations; `highest-bid` or `lowest-bid` for auctions. |
| `session.rounds` | Each round's policy hash, in order. The last one produced the agreement. |
| `session.origin` | The witness log's origin. |
| `terms.termSheet` | The term sheet's hash (protocol section 10.2). |
| `terms.sheet` | The term sheet itself, at most 32 KiB, so the record can be read on its own. The reader checks it against the hash (decision D2). |
| `terms.choices` | The buyer's choice for each option term, where the sheet has options. |
| `price.unit` | The sheet's price unit, for example `GBP` or `GBP pence`. |
| `price.price` | The agreed unit price: the adjusted price where the sheet has options. |
| `price.base` | The base price under priced options: the midpoint. |
| `price.sellerPrice` | Under `midpoint-per-option`, the seller's price for the buyer's choice of the sealed term. |
| `price.basisPoints`, `price.perUnit`, `price.atFloor` | How the base price became the price (protocol section 10.3). |
| `parties[].role` | `buyer` or `seller` in a negotiation. In an auction: the `organiser`, and the `winner`, whose role is buyer or seller depending on the auction's rule. |
| `parties[].label` | The name the party gave, in its own words. |
| `parties[].signer` | The agent key that signed its offers or bids. An auction's organiser signs none, so has none. |
| `parties[].mandate` | The hash of the public mandate the party carried, if it carried one. |
| `parties[].organisation` | `{ key, name, domain?, check? }`: the organisation key and name from the mandate. With a domain, `check` is `{ foundIn: "well-known" \| "dns", at }`: the platform's record of the domain check. |
| `parties[].authority` | `within`, `beyond` or `undisclosed`, as protocol section 10 judges it, and only what the issuer could judge: server-sealed sessions say within or beyond, client-sealed sessions undisclosed (decision D5). |
| `agreedAt.round` | The round number, counting from 1. |
| `agreedAt.beaconRound` | The release round that opened the deciding offers or bids. For an auction whose organiser accepted a bid (policy version 5: after no winner, or confirming a conditional award), the round by which the acceptance was proven: the first beacon round at or after the cosignatures that count, and never before the release round. |
| `agreedAt.time` | That round's scheduled time, as an ISO 8601 UTC timestamp, derived from the beacon's published schedule. |
| `rules` | Optional. One `{ by: "seller" \| "buyer", hash }` per side that turned it on: the hash of the rule set version that set that side's range and limits. Only a hash: the rules stay private. Off by default; a side turns it on for itself (decision D6). |
| `references` | Optional. Up to 10 of the parties' own references, such as a purchase order or a product identifier: `{ by: <role>, kind, id }`. They're the party's own words, not checked. |
| `supersedes` | Optional. The hash of an earlier agreement record this one replaces (section 8). |
| `issuer` | Who issued the record: an Ed25519 key and a name, for example Mattering Cloud's record key, one per environment, published in `https://mattering.ai/.well-known/mattering.json` (decision D9). |
| `signature` | The issuer's Ed25519 signature over the record's hash. |
| `acceptances` | Optional, added after issuing. A party's organisation key's signature over `agreementHash`, with its role (decision D4). Not part of the hash, so adding one doesn't change the record. |

**Hash.** `agreementHash = H("mattering/agreement/v1", canonical(record without signature and acceptances))`. It's the record's identifier, and the value a payment or a contract cites.

**Signature.** The issuer signs `agreementHash`, as every signature in the protocol signs a labelled hash (protocol section 6). Each party may also add an acceptance: its organisation key's signature over `agreementHash` (decision D4).

**Size.** At most 64 KiB in canonical form, sheet included.

## 4. Auctions

An auction's record names the organiser and the winner, and the winning amount as `price.price`. It names no other bidder, and carries no losing bid. Auctions have no priced options yet, so `terms.choices` and the price breakdown are absent.

An auction without a winner, including one whose reserve wasn't met, has no agreement record. Under auction policy version 5 ([protocol.md section 7.2](protocol.md)) two cases have one:

- **A bid the organiser accepted.** After no winner, or confirming a winner under `confirm`, the record is that bid's, agreed by the round the acceptance was proven (protocol section 7.2), so it can be issued as soon as the log is cosigned after the acceptance. Checking it needs the proof of the acceptance as well, `evidence.acceptance`: at level 2 the proof must hold and name the winner's bid, and at level 3 the auction is re-judged with it. Under `confirm`, a record without the proof does not check.
- **A best-and-final round.** `session.rounds` names the auction it follows, then its own policy; `agreedAt.round` is 2. The evidence has both rounds, and at level 3 the second is judged with the first, as `follows` requires.

## 5. Who issues a record, and when

A record is issued **once a deal is final**: the deciding round has opened and the result is judged.

- **On the platform:** the session issues it, signed with Cloud's record key, and makes it available to both parties (for a negotiation) or to the organiser and the winner (for an auction): through `GET /sessions/{id}/agreement`, the console, the SDK, the MCP servers, and in the `session.finished` webhook as its hash. The record itself is fetched with the key, since deliveries carry no amounts.
- **Anywhere else:** anyone who has judged a session can build a record with Core and sign it with their own key, for example one party for its own files. What a reader trusts is the issuer's key, so a reader sees who issued it.

A record that a reader can't check against the evidence is an issuer's statement, not proof (section 6).

## 6. Checking a record

There are three levels. A reader states which one it reached; the verifier reports it.

1. **Signed.** The format is valid, `agreementHash` is right, and the issuer's signature holds. This shows the issuer stated it, and nothing more.
2. **Consistent.** As level 1, plus the evidence bundle for the session:
   - every policy hash in `session.rounds` is in it;
   - the evidence checks out (log, closing checkpoints, cosigners, beacon);
   - every policy names `terms.termSheet`, and `terms.sheet` hashes to it;
   - the parties' signers and mandates are those in the policies;
   - the deciding round is the last, and it is after every earlier round.

   This shows the record describes a real session on those terms, between those parties, without opening anything.
3. **Re-judged.** As level 2, plus the means to open the deciding round's offers or bids, such as their file keys. The verifier judges the round itself and requires the same price, choices and breakdown as the record. This shows the price is what the rule gives.

**Why level 3 needs more than the record.** Negotiation offers are sealed to the two parties only. Opening the deciding round shows each side's final offer, not just the midpoint: something the parties may not want every reader of the record to see. So the record itself doesn't carry the file keys. The audit pack (Phase 5) carries them, and a party chooses whom to give it to (decision D1).

**Domains are checked as of then.** The record carries the platform's check of each domain, with its time. A reader may check the domain again today, but a key withdrawn since doesn't make the record wrong (protocol section 10.1).

## 7. What stays private

| Kept out of the record | Why |
| --- | --- |
| Limits and mandate openings | They're the walk-away prices. The mandate's commitment is public, through its hash; the opening isn't. |
| The seller's room per option | Under `midpoint-per-option`, only the price for the chosen option is used, as `sellerPrice`. The seller's other prices stay in the evidence, sealed to the parties. |
| Rule sets | Only an optional hash, so a party can later show which rules set its limits without publishing them. |
| Losing bids, other bidders | An auction's record names only the winner. |
| Final offers in a negotiation | Only the price, base and breakdown. Re-judging needs the audit pack (section 6). |

## 8. Changes, cancellation and amendments

A record is never edited.

- **A change is a new deal** (Phase 3, decided 30 November): a new session, with fresh mandates. Its record names the old record in `supersedes`.
- **A cancellation** after the deal is between the parties. Mattering records nothing about it in version 1 (decision D7).
- **An issuer's mistake** is corrected with a new record that supersedes the old one, signed by the same issuer.

## 9. Hand-offs

The record is the input to what comes next. Each hand-off is a mapping note first, written when a partner asks (Phase 6):

- **Checkout and payment (AP2, ACP, x402, MPP):** the price, unit, quantity and payment terms come from the record. The payment carries `agreementHash`, so the payee can show what the payment was for.
- **The parties' own systems:** a purchase order or an invoice cites `agreementHash`. The `references` field carries the party's own identifiers the other way.
- **Reputation and disputes:** read the record and its level (section 6). A dispute starts from a level 3 check, with the audit pack.

## 10. Decisions

All nine were decided on 9 December 2026, each as recommended: the option marked **(decided)**.

**D1. Can a record alone be re-judged?**
- (a) **(decided)** No. The record carries no file keys; the audit pack does, and parties share it.
- (b) The record carries the deciding round's file keys, so anyone holding it reaches level 3.

(b) is simpler for readers, but it shows both final offers to anyone the record is forwarded to: a payment provider, an auditor, a marketplace.

**D2. Does the record carry the term sheet itself, or only its hash?**
- (a) **(decided)** The sheet, so a payment system or an accounts team can read the terms without fetching anything. It's at most 32 KiB.
- (b) Only the hash; the sheet travels alongside.

**D3. Does the record state a total?**
- (a) **(decided)** No: only the unit price, and the quantity is on the sheet or in the choices. A total needs rules for tax, rounding and partial delivery that belong to the invoice.
- (b) A `total` of unit price × units, where the quantity is known.

**D4. Who signs?**
- (a) **(decided)** The issuer signs. Each party *may* add an acceptance: its organisation key's signature over `agreementHash`, collected by the platform after the deal and shown when present.
- (b) The issuer only.
- (c) Both parties must sign before there's a record.

(c) holds the record hostage to the slower party. (a) gives the strongest record when both sides want it, without making it a condition.

**D5. Does the record state whether each side was within its authority?**
- (a) **(decided)** Yes, as `authority`, but only what the issuer could judge. For server-sealed sessions the platform holds the openings, so `within` or `beyond`; for client-sealed sessions, `undisclosed`.
- (b) No. Leave it to the audit pack.

It never reveals the limit either way.

**D6. Does the record name a rule set's hash?**
- (a) **(decided)** Optionally, per side, set by the side's own platform account: off by default. Built 10 December 2026: on Mattering's platform, a company setting names the hash of the rule set version that set the seller's limits, when a negotiation started from its product.
- (b) Always, when a rule set applied.
- (c) Never in version 1.

A hash lets a company later prove which rules set its limits. Even a hash tells the other side that rules were used.

**D7. Cancellation.**
- (a) **(decided)** Not in version 1. The record states what was agreed, not what happened after.
- (b) A signed `mattering.agreement-cancellation/1`, from both parties, naming the record.

**D8. Records for no deal?**
- (a) **(decided)** No. Only deals and auction winners get an agreement record; a no-deal result stays a session result, in the evidence.
- (b) A record with `agreed: false`, for reputation ("they negotiate in good faith").

**D9. Cloud's record key.**
- (a) **(decided)** One Ed25519 key per environment (sandbox, live), published at `https://mattering.ai/.well-known/mattering.json` like an organisation key, so readers can check the issuer the same way they check a party.
- (b) A key per company.

## 11. Building it

1. **Core:** the format, `agreementHash`, signing and checking (levels 1 to 3), test vectors, protocol section 12, and the SDK reading a record (`session.agreement()`, `verifyAgreement`).
2. **Cloud:**
   - issuing on finish;
   - `GET /sessions/{id}/agreement`;
   - the hash in `session.finished`;
   - the console's session page;
   - the record key;
   - acceptances (D4);
   - the rule set's hash, as a per-side setting (D6).
3. **The MCP servers and the Zapier and n8n integrations:** the record as the result of a deal.
4. **The site:** the agreement record as a feature. It moves to Built only when shipped.
