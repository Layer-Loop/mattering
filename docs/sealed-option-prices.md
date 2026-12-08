# Sealed prices per option: room to move that depends on the terms

**Specification, decided 7 December 2026 (section 8).** The protocol part is built in Core ([protocol.md](protocol.md) sections 9.2 and 10.4; claim 75), and the SDK, the platform's engine and both MCP servers seal and check prices per choice. Mattering Cloud's console (products and house terms) is not yet. It follows [priced-options.md](priced-options.md), which is built: there the seller *publishes* what each option is worth. Here the seller keeps that private.

## 1. The problem

A seller often has room to move that depends on the terms: "we can go 10% lower if they pay within 14 days". That is not a published discount. It is how far the seller would go, and it is the part of a negotiation that must stay secret: a buyer who knew it would ask for all of it.

Priced options do not cover this. They publish each option's effect on the price, so the buyer sees exactly what paying early is worth before it offers. That is useful as an open frame, and the base price is still negotiated in sealed rounds, but the seller's real trade-off between options is not protected.

What this adds: **the seller seals a price for each option of one term, the buyer seals a price and its choice, and the deal uses the seller's price for the option the buyer chose.** Neither side sees the other's before committing, as today.

## 2. A worked example

Bolt sells steel bracket B-112. Its term sheet (version 2) has two payment options, net 30 and net 14, with no published adjustment, and two quantities, 500 units and 1,000 units, with 4% off at 1,000 (`basisPoints: -400`), published as today. The policy names payment as the **sealed term**.

Bolt's limits, sealed in its agent's mandate: **762p at net 30, 702p at net 14.** That is Bolt's room: it would go 8% lower for payment in 14 days, and nobody else knows.

| Step | Harrow (buyer) seals | Bolt (seller) seals | Result |
| --- | --- | --- | --- |
| 1 | 790p; net 30, 1,000 units | net 30: 820p; net 14: 760p | Bolt's price for net 30 is 820p, above 790p: no deal |
| 2 | 790p; net 14, 1,000 units | net 30: 820p; net 14: 760p | **Deal** |

At step 2 Harrow chose net 14, so Bolt's price is 760p. 790p is at least 760p: the base price is the midpoint, 775p. Then the published adjustments apply as today: 1,000 units takes 4% off, so **744p a unit, 1,000 units, payment within 14 days.**

The checks each side's software made before sealing:

- **Harrow**, one limit of 800p on the price after the published adjustments: 790p with 4% off is 758p. Within.
- **Bolt**, each of its prices against the limit for that option, after the largest published discount the buyer could add: net 30, 820p with 4% off is 787p, above 762p; net 14, 760p with 4% off is 729p, above 702p. Both within, so whatever Harrow chooses, the deal is within Bolt's room.

Under priced options alone, Bolt would have had to publish "8% off at net 14" to get this deal, and every buyer would have seen it.

## 3. The term sheet and the policy

- The **term sheet** stays version 2 ([protocol.md](protocol.md) section 10.3). The sealed term is an ordinary option term whose choices carry **no** `adjust`: its effect on the price is in the seller's sealed prices, not on the sheet.
- The **policy** gets a new rule, `"midpoint-per-option"`, and a field naming the sealed term: `sealedTerm: "payment"`. It requires a version 2 sheet with that term among its options. `minPrice` and `maxPrice` bound every sealed price and the buyer's price.

## 4. Offers

**Offer version 3**, the sealed payload:

```text
seller: { format: "mattering.offer/3", policyHash, side: "seller", signer, prices: { "net-30": 820, "net-14": 760 } }
buyer:  { format: "mattering.offer/3", policyHash, side: "buyer",  signer, price: 790, options: { "payment": "net-14", "quantity": "1000" } }
```

- The **seller** seals one whole price per choice of the sealed term. A choice it leaves out is one it will not deal on in this round (decision 3).
- The **buyer** seals one price and one choice for every option term, the sealed term included, as in offer version 2.
- Each side can change its prices and the buyer its choices from one step to the next.

## 5. Judging a step

Offers are valid as for version 2, and the seller's `prices` must name only choices of the sealed term, each a whole number in range. If both offers are valid:

1. The seller's price is its price for the buyer's choice of the sealed term. If it has none, there is no deal at this step.
2. If the buyer's price is at least the seller's, the base price is their midpoint, rounded down, as today.
3. The published adjustments of the other terms apply, and the floor, exactly as under priced options ([protocol.md](protocol.md) section 10.3). The sealed term adds nothing: its effect is already in the seller's price.

The result records the seller's price that was used, the base price, the buyer's choices and the adjusted price.

## 6. Limits

A **version 3 mandate** commits to one limit per choice of the sealed term, `{ "net-30": 762, "net-14": 702 }`, sealed as today's single limit (section 10). The buyer keeps a single limit, on the price after the published adjustments, or may instead commit to one limit per choice of the sealed term (`{ "net-30": 800, "net-14": 780 }`, decision 4); its software checks the limit for the choice it makes.

- **The seller's software**, before sealing, checks each of its prices against the limit for that choice, after the largest published discount the buyer could add with the other terms (`lowestAdjustedPrice` over those terms). The deal's base is never below the seller's price for the chosen option, so the deal is never below what was checked for it.
- **The buyer's software** checks its price after its own published adjustments, as today.
- **Judging with a disclosed opening** says whether each price was within its limit.

The venue never sees a limit.

## 7. What each side learns, and how it can be gamed

- **What opens.** With today's sealing, an offer opens whole to both parties. So once a step opens, the buyer sees the seller's price for *every* option, not only the one used. That is an offer, not a limit, as with today's single price, but across repeat deals it shows the buyer how the seller trades the options off. Opening only the price used is possible in principle (seal each price on its own and reveal one), but then the seller sees the buyer's price before deciding to reveal, and could refuse: it would lose the property that neither side sees the other's before committing. Decision 1.
- **The buyer chooses blind.** It picks one option per step without knowing which the seller prices best. Over steps it learns, as it learns the seller's price today. A buyer can change its choice from step to step.
- **Shading** works per option, as today: each side does better sealing short of its limits.
- **No new way to stall.** A deal fails only on price, or when the seller leaves an option out.

## 8. Decided 7 December 2026

1. **What opens after a step: the seller's whole price list**, to both parties, as offers open today. Opening only the price used would let the seller see the buyer's price before deciding to reveal (section 7).
2. **One sealed term per negotiation**, payment first. Several would multiply the seller's prices and move towards two-way negotiation of every term (priced-options.md, section 8).
3. **The seller may leave an option out** of a step's prices. It is how a seller says "not this round" without publishing it.
4. **A buyer limit per choice is allowed, and optional** ("up to 800p at net 30, 780p at net 14"). A buyer that gives one limit keeps today's mandate.
5. **The sealed term carries no published adjustments.** A term is either published or sealed, so the record has one explanation for each part of the price.
6. **Negotiations first.** Comparing auction bids when each bidder chose differently is Phase 4's question, as for priced options.

## 9. What changes

- **[protocol.md](protocol.md):** the rule, offer version 3, `sealedTerm`, mandate version 3, judging.
- **The SDK and the local MCP server:** sealing a price per option; the limit checks in section 6.
- **The verifier and test vectors.** Today's rules are unchanged.
- **Mattering Cloud:** products and house terms that hold the room per option, the platform and the hosted MCP server.
- **The site:** "Planned" until it ships.
