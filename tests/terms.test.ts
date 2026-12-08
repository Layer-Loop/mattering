/**
 * Term sheets: what is being sold, fixed before the first round. The format
 * read strictly, its hash, attachments fixed by their SHA-256, and policies
 * that carry the hash, so every offer and bid is signed against the terms.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUCTION_POLICY_FORMAT,
  NEGOTIATION_POLICY_FORMAT,
  Witness,
  attachmentDigest,
  adjustedPrice,
  attachmentProblem,
  choicesProblem,
  lowestAdjustedPrice,
  generateKeyPair,
  negotiationPolicyHash,
  policyHash,
  termSheetHash,
  termSheetProblem,
  type NegotiationPolicy,
  type SealedAuctionPolicy,
  type TermSheet,
} from "@mattering/core";
import { generateRecipientKeys } from "@mattering/core/recipients";
import { TestBeacon } from "@mattering/core/testing";

const spec = new TextEncoder().encode("Steel brackets, 40 x 40 x 3 mm, galvanised, per drawing B-112 rev C.\n");
export const SHEET: TermSheet = {
  format: "mattering.term-sheet/1",
  title: "500 galvanised steel brackets, type B-112",
  product: { name: "Steel bracket B-112", identifier: "SKU 88-112-G" },
  quantity: { amount: 500, unit: "units" },
  specification: "Galvanised steel, 40 x 40 x 3 mm, to drawing B-112 revision C.",
  delivery: "Delivered to Unit 4, Harbour Road, within 14 days of the deal.",
  payment: "30 days from delivery.",
  priceCovers: "Price per unit, delivery included, VAT excluded.",
  other: [{ label: "Warranty", text: "12 months against manufacturing defects." }],
  attachments: [{ name: "Drawing B-112 rev C.txt", sha256: attachmentDigest(spec), bytes: spec.length, mediaType: "text/plain" }],
};

test("term sheets: read strictly; any change to any term changes the hash", () => {
  const hash = termSheetHash(SHEET);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(termSheetHash(structuredClone(SHEET)), hash, "the same terms, the same hash");
  assert.equal(termSheetHash({ ...SHEET, other: [...SHEET.other!] }), hash);
  // Every field counts.
  const changed: TermSheet[] = [
    { ...SHEET, title: "500 galvanised steel brackets, type B-113" },
    { ...SHEET, product: { name: "Steel bracket B-112" } },
    { ...SHEET, quantity: { amount: 501, unit: "units" } },
    { ...SHEET, delivery: "Collected from the seller's works." },
    { ...SHEET, priceCovers: "Price for the whole order." },
    { ...SHEET, attachments: [{ ...SHEET.attachments![0]!, sha256: "00".repeat(32) }] },
  ];
  for (const c of changed) assert.notEqual(termSheetHash(c), hash);
  assert.match(termSheetHash({ format: "mattering.term-sheet/1", title: "A used van" }), /^[0-9a-f]{64}$/, "only the title is required");

  // Strict: unknown fields, malformed values and oversize sheets are refused rather than hashed.
  const bad: unknown[] = [
    { ...SHEET, colour: "blue" },
    { ...SHEET, format: "mattering.term-sheet/2" },
    { ...SHEET, title: "" },
    { ...SHEET, title: "two\nlines" },
    { ...SHEET, quantity: { amount: 2.5, unit: "tonnes" } },
    { ...SHEET, quantity: { amount: 0, unit: "units" } },
    { ...SHEET, other: [{ label: "Warranty", text: "a" }, { label: "Warranty", text: "b" }] },
    { ...SHEET, attachments: [{ name: "x", sha256: "NOT-HEX", bytes: 1 }] },
    { ...SHEET, specification: "x".repeat(4001) },
    { ...SHEET, other: Array.from({ length: 20 }, (_, i) => ({ label: `Term ${i}`, text: "x".repeat(4000) })) },
  ];
  for (const b of bad) assert.throws(() => termSheetHash(b as TermSheet), /term sheet/);
});

test("term sheets: an attachment is fixed by its SHA-256 and size", () => {
  const doc = SHEET.attachments![0]!;
  assert.equal(attachmentProblem(doc, spec), undefined);
  assert.match(attachmentProblem(doc, new TextEncoder().encode("Steel brackets, 40 x 40 x 4 mm, galvanised, per drawing B-112 rev C.\n"))!, /SHA-256 differs/);
  assert.match(attachmentProblem(doc, spec.slice(1))!, /bytes, not/);
  assert.equal(attachmentDigest(new Uint8Array()), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "the SHA-256 everyone computes, as sha256sum prints it");
});

test("term sheets: policies carry the hash, and a sheet is checked against it", async () => {
  const beacon = new TestBeacon();
  const witness = new Witness();
  const common = { beacon: beacon.info, closeRound: 10, releaseRound: 13, witness: witness.publicKey, origin: witness.origin, logFrom: 0, cosigners: [], cosignerThreshold: 0 };
  const hash = termSheetHash(SHEET);
  const auction: SealedAuctionPolicy = { format: AUCTION_POLICY_FORMAT, auctionId: "a", unit: "GBP", ...common, minBid: 1, maxBid: 100, rule: "lowest-bid", recipients: [], tieBreak: "release-round-signature" };
  const withSheet = { ...auction, termSheet: hash };
  assert.notEqual(policyHash(withSheet), policyHash(auction), "the terms are part of what every bid is signed against");
  assert.throws(() => policyHash({ ...auction, termSheet: "not-a-hash" }), /termSheet/);
  assert.equal(termSheetProblem(withSheet, SHEET), undefined);
  assert.match(termSheetProblem(withSheet, { ...SHEET, quantity: { amount: 400, unit: "units" } })!, /not the one the policy names/);
  assert.match(termSheetProblem(withSheet, undefined)!, /none was given/);
  assert.match(termSheetProblem(auction, SHEET)!, /names no term sheet/);
  assert.equal(termSheetProblem(auction, undefined), undefined);

  const party = async () => ({ signer: generateKeyPair().publicKey, recipient: (await generateRecipientKeys()).recipient });
  const negotiation: NegotiationPolicy = { format: NEGOTIATION_POLICY_FORMAT, negotiationId: "n", step: 1, previous: "", item: SHEET.title, unit: "GBP", minPrice: 1, maxPrice: 100, buyer: await party(), seller: await party(), rule: "midpoint-if-crossed", ...common, termSheet: hash };
  assert.notEqual(negotiationPolicyHash(negotiation), negotiationPolicyHash({ ...negotiation, termSheet: termSheetHash({ ...SHEET, delivery: "Collected." }) }));
  assert.throws(() => negotiationPolicyHash({ ...negotiation, termSheet: "" }), /termSheet/);
});

// --- priced options: term sheet version 2 (protocol.md, section 10.3) --------------------------------

export const PRICED: TermSheet = {
  format: "mattering.term-sheet/2",
  title: "Steel bracket B-112, repeat order",
  product: { name: "Steel bracket B-112", identifier: "SKU 88-112-G" },
  priceCovers: "Price per unit, VAT excluded.",
  options: [
    { term: "payment", default: "net-30", choices: [
      { id: "net-30", value: { netDays: 30 } },
      { id: "net-7", value: { netDays: 7 }, adjust: { basisPoints: -200 } },
      { id: "on-order", value: { netDays: 0 }, adjust: { basisPoints: -300 } },
    ] },
    { term: "delivery", default: "standard", choices: [
      { id: "standard", value: { withinDays: 14 } },
      { id: "express", value: { withinDays: 5 }, adjust: { perUnit: 25 } },
    ] },
    { term: "quantity", default: "500", choices: [
      { id: "500", value: { units: 500 } },
      { id: "1000", value: { units: 1000 }, adjust: { basisPoints: -400 } },
    ] },
  ],
  adjustedPriceAtLeast: 760,
};

test("priced options: a version 2 sheet carries the seller's options, read strictly", () => {
  const hash = termSheetHash(PRICED);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(termSheetHash({ ...PRICED, adjustedPriceAtLeast: 761 }), hash, "the floor is part of the terms");
  const repriced = structuredClone(PRICED);
  repriced.options![0]!.choices[1]!.adjust = { basisPoints: -150 };
  assert.notEqual(termSheetHash(repriced), hash, "so is every adjustment");
  const { adjustedPriceAtLeast: _floor, ...noFloor } = PRICED;
  assert.match(termSheetHash(noFloor), /^[0-9a-f]{64}$/, "the floor is optional");

  const withOptions = (options: unknown) => ({ ...PRICED, options });
  const payment = PRICED.options![0]!;
  const bad: unknown[] = [
    { ...SHEET, options: PRICED.options }, // options are version 2 only
    { ...SHEET, adjustedPriceAtLeast: 1 },
    { format: "mattering.term-sheet/2", title: "No options" }, // version 2 requires them
    withOptions([]),
    withOptions([payment, payment]),
    withOptions([{ ...payment, term: "colour" }]),
    { ...PRICED, quantity: { amount: 500, unit: "units" } }, // quantity has choices, so it is not also fixed
    { ...PRICED, payment: "30 days." },
    withOptions([{ ...payment, choices: [payment.choices[0]] }]),
    withOptions([{ ...payment, choices: [...payment.choices, ...payment.choices.slice(0, 1)] }]),
    withOptions([{ ...payment, choices: [payment.choices[0], { id: "net-30b", value: { netDays: 30 } }] }]),
    withOptions([{ ...payment, default: "net-60" }]),
    withOptions([{ ...payment, choices: [payment.choices[0], { id: "Net 7", value: { netDays: 7 } }] }]),
    withOptions([{ ...payment, choices: [payment.choices[0], { id: "net-400", value: { netDays: 400 } }] }]),
    withOptions([{ ...payment, choices: [payment.choices[0], { id: "net-7", value: { days: 7 } }] }]),
    withOptions([{ ...payment, choices: [payment.choices[0], { id: "net-7", value: { netDays: 7 }, adjust: {} }] }]),
    withOptions([{ ...payment, choices: [payment.choices[0], { id: "net-7", value: { netDays: 7 }, adjust: { basisPoints: -5001 } }] }]),
    withOptions([{ ...payment, choices: [payment.choices[0], { id: "net-7", value: { netDays: 7 }, adjust: { basisPoints: 1.5 } }] }]),
    { ...PRICED, adjustedPriceAtLeast: -1 },
  ];
  for (const b of bad) assert.throws(() => termSheetHash(b as TermSheet), /term sheet/, JSON.stringify(b).slice(0, 120));

  // Every combination stays above -100%, so the adjusted price always rises with the base price.
  const cut = (term: "payment" | "delivery", bp: number, a: string, b: string) => ({
    term, default: a, choices: [{ id: a, value: term === "payment" ? { netDays: 30 } : { withinDays: 14 } }, { id: b, value: term === "payment" ? { netDays: 0 } : { withinDays: 1 }, adjust: { basisPoints: bp } }],
  });
  assert.throws(() => termSheetHash(withOptions([cut("payment", -5000, "a", "b"), cut("delivery", -5000, "c", "d")]) as TermSheet), /above -10000/);
  assert.match(termSheetHash(withOptions([cut("payment", -5000, "a", "b"), cut("delivery", -4999, "c", "d")]) as TermSheet), /^[0-9a-f]{64}$/);
});

test("priced options: the adjusted price, as in the worked examples", () => {
  // Two discounts: net 7 (-200) and 1,000 units (-400) on a base of 825: 775.5, rounded down.
  assert.deepEqual(adjustedPrice(PRICED, 825, { payment: "net-7", delivery: "standard", quantity: "1000" }), { price: 775, basisPoints: -600, perUnit: 0, atFloor: false });
  // The floor: on order and 1,000 units (-700) on 815 is 757.95, so 757, which is below 760.
  assert.deepEqual(adjustedPrice(PRICED, 815, { payment: "on-order", delivery: "standard", quantity: "1000" }), { price: 760, basisPoints: -700, perUnit: 0, atFloor: true });
  // A per-unit surcharge: express adds 25 to 837.
  assert.deepEqual(adjustedPrice(PRICED, 837, { payment: "net-30", delivery: "express", quantity: "500" }), { price: 862, basisPoints: 0, perUnit: 25, atFloor: false });
  // The defaults leave the base as it is.
  assert.equal(adjustedPrice(PRICED, 812, { payment: "net-30", delivery: "standard", quantity: "500" }).price, 812);
  // The seller's check: 820 under the cheapest combination (on order, 1,000 units: -700) is 762.6, so 762.
  assert.deepEqual(lowestAdjustedPrice(PRICED, 820), { price: 762, basisPoints: -700, perUnit: 0, atFloor: false });

  // Choices are checked against the sheet.
  assert.equal(choicesProblem(PRICED, { payment: "net-7", delivery: "standard", quantity: "1000" }), undefined);
  assert.match(choicesProblem(PRICED, { payment: "net-7", delivery: "standard" })!, /no choice for quantity/);
  assert.match(choicesProblem(PRICED, { payment: "net-60", delivery: "standard", quantity: "500" })!, /not one of the sheet's choices/);
  assert.match(choicesProblem(PRICED, { payment: "net-7", delivery: "standard", quantity: "500", colour: "red" })!, /offers no choices/);
  assert.match(choicesProblem(SHEET, {})!, /offers no options/);
  assert.throws(() => adjustedPrice(PRICED, 825, { payment: "net-7" }), /choices: no choice/);
  assert.throws(() => adjustedPrice(PRICED, 82.5, { payment: "net-7", delivery: "standard", quantity: "500" }), /base price/);
});

test("priced options: the adjusted price rises with the base, and no combination is below the lowest", () => {
  const ids = PRICED.options!.map((o) => o.choices.map((c) => c.id));
  const combos: Record<string, string>[] = [];
  for (const payment of ids[0]!) for (const delivery of ids[1]!) for (const quantity of ids[2]!) combos.push({ payment, delivery, quantity });
  const sheets = [PRICED, { ...PRICED, adjustedPriceAtLeast: undefined }].map((s) => JSON.parse(JSON.stringify(s)) as TermSheet);
  for (const sheet of sheets) {
    for (let base = 0; base <= 1200; base += 7) {
      const lowest = lowestAdjustedPrice(sheet, base).price;
      for (const choices of combos) {
        const here = adjustedPrice(sheet, base, choices).price;
        assert.ok(here >= lowest, `base ${base}, ${JSON.stringify(choices)}: ${here} below the lowest, ${lowest}`);
        assert.ok(adjustedPrice(sheet, base + 7, choices).price >= here, "a higher base never gives a lower price");
      }
      assert.ok(combos.some((c) => adjustedPrice(sheet, base, c).price === lowest), "the lowest is a price some combination gives");
    }
  }
  // A large per-unit discount cannot take the price below zero.
  const steep = structuredClone(PRICED);
  delete steep.adjustedPriceAtLeast;
  steep.options![1]!.choices[1]!.adjust = { perUnit: -1000 };
  assert.equal(adjustedPrice(steep, 100, { payment: "net-30", delivery: "express", quantity: "500" }).price, 0);
});

test("terms: payment may be measured from the deal (withinDaysOfDeal) instead of from an invoice, one measure for the whole term", async () => {
  const { assertTermSheet, termMeasures } = await import("@mattering/core");
  const early = (choices: unknown[]) => ({ format: "mattering.term-sheet/2", title: "Pay invoice INV-2041 early", options: [{ term: "payment", default: "within-7", choices }] });
  assert.doesNotThrow(() => assertTermSheet(early([{ id: "within-7", value: { withinDaysOfDeal: 7 } }, { id: "today", value: { withinDaysOfDeal: 0 } }])));
  assert.throws(() => assertTermSheet(early([{ id: "within-7", value: { withinDaysOfDeal: 7 } }, { id: "net-30", value: { netDays: 30 } }])), /options\[0\]\.choices\[1\]\.value: want withinDaysOfDeal/);
  assert.throws(() => assertTermSheet(early([{ id: "within-7", value: { withinDaysOfDeal: 400 } }, { id: "today", value: { withinDaysOfDeal: 0 } }])), /withinDaysOfDeal: want a whole number from 0 to 365/);
  assert.throws(() => assertTermSheet({ ...early([]), options: [{ term: "delivery", default: "a", choices: [{ id: "a", value: { withinDaysOfDeal: 3 } }, { id: "b", value: { withinDaysOfDeal: 1 } }] }] }), /want withinDays/, "only payment has another measure");
  assert.deepEqual(termMeasures("payment").map((m) => m.key), ["netDays", "withinDaysOfDeal"]);
});
