# Priced options: terms the seller has already priced

**Decided 7 December 2026 (section 7).** Nothing here is built yet. It replaces the plan for multi-term negotiation (both sides moving on price, quantity, delivery and payment at once) as the next step after term sheets, for the reasons in section 1.

## 1. Why this, and not multi-term negotiation

Negotiating every term in both directions suits large one-off B2B orders. Those are usually negotiated by people, and they need rules for settling terms that neither side proposed, which have no natural answer (a midpoint between net 30 and net 60 is a term nobody offered).

Mattering is stronger in smaller and repeat deals. There the seller is not reopening its terms, but it already prices them: "2% off for payment within 7 days", a lower unit price at 1,000 units, a surcharge for express delivery. What is open is the price, and which of the seller's options the buyer takes. A buyer's agent with a view of the company's cash can decide well: take the early-payment discount when cash is cheap, wait when it is not.

So, in version 1, **only the price is negotiated, as today, and the buyer chooses from options the seller has priced in the term sheet.** Two-way negotiation of every term stays possible later, for large deals (section 8).

## 2. The term sheet carries the options

Term sheet version 2 (`mattering.term-sheet/2`) is version 1 ([protocol.md](protocol.md) section 10.2) plus two fields: `options`, which a version 2 sheet must have, and the optional `adjustedPriceAtLeast`. The full definition is in [protocol.md](protocol.md) section 10.3.

```json
{
  "format": "mattering.term-sheet/2",
  "title": "Steel bracket B-112, repeat order",
  "product": { "name": "Steel bracket B-112", "identifier": "SKU 88-112-G" },
  "priceCovers": "Price per unit, VAT excluded.",
  "options": [
    { "term": "payment", "default": "net-30", "choices": [
      { "id": "net-30", "value": { "netDays": 30 } },
      { "id": "net-7", "value": { "netDays": 7 }, "adjust": { "basisPoints": -200 } },
      { "id": "on-order", "value": { "netDays": 0 }, "adjust": { "basisPoints": -300 } }
    ] },
    { "term": "delivery", "default": "standard", "choices": [
      { "id": "standard", "value": { "withinDays": 14 } },
      { "id": "express", "value": { "withinDays": 5 }, "adjust": { "perUnit": 25 } }
    ] },
    { "term": "quantity", "default": "500", "choices": [
      { "id": "500", "value": { "units": 500 } },
      { "id": "1000", "value": { "units": 1000 }, "adjust": { "basisPoints": -400 } }
    ] }
  ],
  "adjustedPriceAtLeast": 760
}
```

- **`term`** names a clause in the open **term library**, which defines what each value means. Version 1 has three: `payment` (`netDays`: payment due that many days after invoice; or, for every choice of the term, `withinDaysOfDeal`: paid at most that many days after the deal, added 8 December 2026 for paying an invoice early), `delivery` (`withinDays`: delivered at most that many days after the deal; earlier is allowed) and `quantity` (`units`). Each term appears at most once. A term with options must not also be fixed elsewhere in the sheet: `quantity` options replace `quantity.amount`, and the free-text `payment` and `delivery` fields must be absent for a term that has options.
- **`choices`**: two to six per term, each with a unique `id` and a `value` valid for the term. `default` names one of them. It is the choice the base price assumes, and the one shown first.
- **`adjust`**, optional, changes the unit price when that choice is taken: `basisPoints` (a whole number from −5000 to 5000; −200 is 2% off) or `perUnit` (a whole number of minor units, positive or negative), or both. A choice without `adjust` leaves the price as it is. A sheet is refused if any combination of choices adds up to −10000 basis points or less, so that the adjusted price always rises with the base price.
- **`adjustedPriceAtLeast`**, optional: the seller's floor. However options combine, the adjusted unit price is never below it.

The sheet is fixed by its hash before round 1, as now, so the schedule cannot change during a negotiation. Both sides, and anyone checking afterwards, see the same options.

## 3. Offers and the rule

The negotiation policy is unchanged except for a new rule value, `"midpoint-then-options"`, which requires the policy's `termSheet` to be a version 2 sheet with at least one option term. `minPrice` and `maxPrice` apply to base prices, as they apply to prices today.

**Offer version 2**, the sealed payload:

```text
{ format: "mattering.offer/2", policyHash, side, signer, price, options }
```

- The **buyer's** `options` maps every option term in the sheet to one of its choice ids, for example `{ "payment": "net-7", "delivery": "standard", "quantity": "1000" }`. Naming every term, rather than leaving some to defaults, makes the buyer's choice explicit in the record.
- The **seller's** offer has no `options`: the seller accepted every choice in the sheet when it wrote it.
- `price` is a **base price**: the price before adjustment. A buyer can change its choices from one step to the next.

**Judging a step.** Offers are valid as today, and the buyer's options must name one valid choice for every option term. If both offers are valid and the buyer's base price is at least the seller's, there is a deal:

1. The base price is the midpoint of the two base prices, rounded down, as today.
2. The adjusted price is **base × (10000 + sum of the chosen basis points) ÷ 10000 + sum of the chosen per-unit amounts**, computed exactly and rounded down once.
3. If the sheet has `adjustedPriceAtLeast` and the result is below it, the adjusted price is the floor.

The deal is the adjusted unit price, on the buyer's choices. The step result records the base price, each choice and its adjustment, and the adjusted price, so the arithmetic can be checked from the sheet and the two opened offers.

Adjustments add rather than compound: 2% off and 4% off is 6% off. That is easier to read on the sheet, and the floor stops stacked discounts from going further than the seller allows.

## 4. Worked examples

The sheet in section 2: base price in pence per unit; the floor is 760p.

**A deal with two discounts.** Harrow (buyer) wants 1,000 units and can pay within 7 days.

| Step | Harrow seals | Bolt seals | Result |
| --- | --- | --- | --- |
| 1 | 790p; net 7, standard, 1,000 | 860p | Prices do not cross: no deal |
| 2 | 830p; net 7, standard, 1,000 | 820p | **Deal** |

Base price: the midpoint of 830 and 820 is 825. Adjustments: −200 for net 7, −400 for 1,000 units, so −600 basis points. Adjusted: 825 × 9400 ÷ 10000 = 775.5, rounded down to **775p a unit, 1,000 units, payment within 7 days, delivery within 14 days.**

**The floor.** Harrow takes payment on order and 1,000 units (−700 basis points); the base prices are 820 and 810, so the midpoint is 815. 815 × 9300 ÷ 10000 = 757.95, rounded down to 757, which is below the floor: the deal is at **760p**.

**A per-unit surcharge.** Harrow needs express delivery, pays at net 30 and takes 500 units; the base prices are 840 and 835, so the midpoint is 837. Express adds 25p: **862p a unit.**

## 5. Limits stay safe without the venue seeing them

The mandate's limit, committed and sealed as today ([protocol.md](protocol.md) section 10), applies to the **adjusted** price:

- **The buyer's** software computes the adjusted price of its own base price with its own choices, and refuses to seal if that is above its limit. In the first example, 830 with −600 basis points is 780; with a limit of 800, Harrow can seal it. The deal's base price is never above the buyer's own, and every adjustment and the floor move with the base price, so the deal's adjusted price is never above what the buyer checked.
- **The seller** does not know the buyer's choices when it seals. Its software checks its base price against the **cheapest combination** the sheet allows (the largest total discount, after the floor), and refuses to seal if even that is below its limit. In the example, 820 with on-order payment and 1,000 units (−700) is 762; with a limit of 750, Bolt can seal it. The deal's base price is never below the seller's own, so the adjusted price is never below what the seller checked.
- **Judging with a disclosed limit** says, as today, whether the side's offer was within or beyond its mandate: for the buyer, its own base price with its own choices; for the seller, its base price under the choices actually made.

The venue never sees a limit. Nothing is settled that a side's software did not check.

## 6. What each side learns, and how it can be gamed

- **The schedule is public to both sides** before round 1. That is how sellers publish such terms today; it is an offer, not a secret.
- **The buyer's choices open with its offer**, every step. The seller learns what the buyer values (paying early, volume), as it learns the buyer's price direction today. A buyer that does not want to show this early can keep the defaults until the step it means to deal on.
- **Shading** under the midpoint is unchanged: both sides do better by sealing short of their limits.
- **A seller can set a high base and generous discounts.** The base is negotiated and the schedule is visible, so the buyer can see the adjusted prices it would pay, and negotiate the base with that in view.
- **No matching problem.** The seller accepted every choice when it wrote the sheet, so a deal fails only on price, as today.

## 7. Decisions

All decided 7 December 2026:

- **Both kinds of adjustment:** basis points and fixed amounts per unit.
- **Adjustments add up**, rather than compounding: 2% off and 4% off is 6% off.
- **The seller may set a floor** (`adjustedPriceAtLeast`), so stacked discounts never take a deal below it.
- **Auctions later:** priced options for negotiations first; the same sheet in sealed-bid auctions, comparing bids by adjusted price, with Phase 4.
- **Seller-written schedules only**, in version 1. A buyer posting a schedule (paying faster for a lower price, in procurement) is the same mechanism with the sides swapped, added when someone asks.
- **One limit on the adjusted price**, in version 1, rather than a limit per choice ("net 7 only if the adjusted price is at most 800p"). Per-choice limits are a small extension of the mandate, added when someone needs them.

## 8. Later: two-way negotiation of every term

For large deals where both sides move on every term, two rules were considered:

- **The terms must match, and the price meets in the middle.** Settles only on terms both sides sealed, but stalls whenever they seal different terms.
- **Every term is a bound, and each settles between the two**, as price does today. Agrees more often, but settles values neither side offered, and every term can be shaded.

Neither is planned. If large deals come to Mattering, they are the starting point, and the term library and mandates built for priced options carry over.

## 9. What changes once decided

- **[protocol.md](protocol.md):** term sheet version 2, offer version 2, the `midpoint-then-options` rule and its judging.
- **The term library:** `payment`, `delivery` and `quantity`, with their meanings.
- **The SDK:** choosing options, the limit checks in section 5, and showing a sheet's adjusted prices before joining.
- **The verifier and test vectors** for the new rule; today's rule is unchanged.
- **Cloud:** templates for repeat orders in the console (payment discounts, volume tiers, express delivery), reused from one negotiation to the next; the approvals policy applied to the adjusted price.
- **The site:** "Planned" until it ships.
