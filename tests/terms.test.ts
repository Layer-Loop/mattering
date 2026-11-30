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
  attachmentProblem,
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
