/**
 * Priced options (protocol.md, section 9.1): only the base price is
 * negotiated, in sealed rounds; the buyer's offer also names its choices from
 * the seller's priced options in a version 2 term sheet, and the deal is the
 * midpoint base price adjusted by those choices. Limits apply to the adjusted
 * price, and the venue never sees them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Cosigner,
  NEGOTIATION_POLICY_FORMAT,
  closeTime,
  generateKeyPair,
  issueMandate,
  scheduleClock,
  termSheetHash,
  type KeyPair,
  type Mandate,
  type NegotiationPolicy,
  type TermChoices,
  type TermSheet,
} from "@mattering/core";
import { asParty, discloseStep, negotiationPolicyHash, prepareOffer, verifyNegotiationStep, withFileKeys, type StepInputs } from "@mattering/core/negotiation";
import { generateRecipientKeys, sealTo, type RecipientKeys } from "@mattering/core/recipients";
import { TestBeacon, TestClock } from "@mattering/core/testing";
import { WitnessService, memoryStore } from "@mattering/witness";
import { canonicalBytes } from "../packages/core/src/canonical.ts";
import { envelopeId } from "../packages/core/src/envelope.ts";
import { signSubmission } from "../packages/core/src/witness.ts";

const UNIT = "GBP pence";

const SHEET: TermSheet = {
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
const V1_SHEET: TermSheet = { format: "mattering.term-sheet/1", title: "Steel bracket B-112, repeat order" };
const EARLY_VOLUME: TermChoices = { payment: "net-7", delivery: "standard", quantity: "1000" };

interface Party {
  org: KeyPair;
  agent: KeyPair;
  box: RecipientKeys;
}

async function setup() {
  const beacon = new TestBeacon();
  const clock = new TestClock(beacon, 10);
  const cosigner = new Cosigner({ name: "cosigner.example", logs: [], clock: scheduleClock(clock.source()) });
  const service = await WitnessService.open({
    store: memoryStore(),
    source: clock.source(),
    origin: "priced.example/log",
    now: () => clock.now * 1000,
    cosign: async (_v, body) => {
      const r = await cosigner.addCheckpoint(body);
      return { status: r.status, body: r.body };
    },
  });
  cosigner.addLog(service.vkey);
  const party = async (): Promise<Party> => ({ org: generateKeyPair(), agent: generateKeyPair(), box: await generateRecipientKeys() });
  const [buyer, seller] = await Promise.all([party(), party()]);
  const expires = closeTime(beacon.info, 100) + 3600;
  // Harrow may pay at most 800p a unit after the options; Bolt accepts no less than 750p.
  const buyerMandate = issueMandate(buyer.org, { organisationName: "Harrow Supplies", agent: buyer.agent.publicKey, side: "buyer", unit: UNIT, limit: 800, expires });
  const sellerMandate = issueMandate(seller.org, { organisationName: "Bolt Fixings", agent: seller.agent.publicKey, side: "seller", unit: UNIT, limit: 750, expires });
  const policy = (options: { rule?: NegotiationPolicy["rule"]; sheet?: TermSheet | undefined; mandates?: { buyer?: Mandate; seller?: Mandate } } = {}): NegotiationPolicy => {
    const sheet = "sheet" in options ? options.sheet : SHEET;
    return {
      format: NEGOTIATION_POLICY_FORMAT,
      negotiationId: "B-112-repeat",
      step: 1,
      previous: "",
      item: SHEET.title,
      unit: UNIT,
      minPrice: 600,
      maxPrice: 1000,
      buyer: { signer: buyer.agent.publicKey, recipient: buyer.box.recipient, ...(options.mandates?.buyer ? { mandate: options.mandates.buyer } : {}) },
      seller: { signer: seller.agent.publicKey, recipient: seller.box.recipient, ...(options.mandates?.seller ? { mandate: options.mandates.seller } : {}) },
      rule: options.rule ?? "midpoint-then-options",
      beacon: beacon.info,
      closeRound: 100,
      releaseRound: 110,
      witness: service.publicKey,
      origin: service.origin,
      logFrom: service.size,
      cosigners: [cosigner.vkey],
      cosignerThreshold: 1,
      ...(sheet ? { termSheet: termSheetHash(sheet) } : {}),
    };
  };
  const finish = async (p: NegotiationPolicy, sheet: TermSheet | undefined = SHEET): Promise<StepInputs> => {
    clock.advanceTo(p.closeRound);
    await service.tick();
    clock.advanceTo(p.releaseRound);
    await service.tick();
    const evidence = (await service.evidence(negotiationPolicyHash(p))) as unknown as StepInputs;
    return sheet ? { ...evidence, termSheet: sheet } : evidence;
  };
  /** Both sides seal and submit; returns the step's evidence with the sheet. */
  const run = async (p: NegotiationPolicy, bid: number, choices: TermChoices, ask: number, openings: { buyer?: Parameters<typeof prepareOffer>[4]; seller?: Parameters<typeof prepareOffer>[4] } = {}) => {
    await service.registerPolicy(p);
    const b = await prepareOffer(p, "buyer", bid, buyer.agent, openings.buyer, { termSheet: SHEET, choices });
    const s = await prepareOffer(p, "seller", ask, seller.agent, openings.seller, { termSheet: SHEET });
    await service.submit(b.submission, b.envelope);
    await service.submit(s.submission, s.envelope);
    return finish(p);
  };
  return { beacon, service, buyer, seller, buyerMandate, sellerMandate, policy, finish, run, verifier: { acceptedBeacons: [beacon.info] } };
}

test("priced options: a deal at the midpoint base price, adjusted by the buyer's choices, and everyone who can judge agrees", async () => {
  const s = await setup();
  const evidence = await s.run(s.policy(), 830, EARLY_VOLUME, 820);
  const { termSheet: _shown, ...sealed } = evidence;
  assert.equal(JSON.stringify(sealed).includes("net-7"), false, "the witness cannot read the buyer's choices");

  const asBuyer = await verifyNegotiationStep(evidence, asParty(s.buyer.box.identity), s.verifier);
  assert.equal(asBuyer.ok, true, JSON.stringify(asBuyer.checks));
  assert.equal(asBuyer.checks.find((c) => c.name === "term-sheet")?.ok, true);
  // 825 with net 7 (-200) and 1,000 units (-400) is 775.5, rounded down.
  assert.deepEqual(asBuyer.outcome, { deal: true, price: 775, buyerOffer: 830, sellerOffer: 820, basePrice: 825, options: EARLY_VOLUME, basisPoints: -600, perUnit: 0, atFloor: false });
  assert.deepEqual(asBuyer.offers.find((o) => o.side === "buyer")?.options, EARLY_VOLUME);
  assert.deepEqual((await verifyNegotiationStep(evidence, asParty(s.seller.box.identity), s.verifier)).outcome, asBuyer.outcome, "the seller reaches the same deal");
  const keys = await discloseStep(evidence, s.seller.box.identity, s.verifier);
  assert.deepEqual((await verifyNegotiationStep(evidence, withFileKeys(keys), s.verifier)).outcome, asBuyer.outcome, "so does an auditor given a disclosure");

  // The rule needs the sheet to price the choices: without it, or with another, the step cannot be judged.
  const { termSheet: _sheet, ...bare } = evidence;
  const without = await verifyNegotiationStep(bare as StepInputs, asParty(s.buyer.box.identity), s.verifier);
  assert.equal(without.ok, false);
  assert.match(without.checks.find((c) => c.name === "term-sheet")?.detail ?? "", /needs the term sheet/);
  const other = await verifyNegotiationStep({ ...evidence, termSheet: { ...SHEET, adjustedPriceAtLeast: 700 } }, asParty(s.buyer.box.identity), s.verifier);
  assert.match(other.checks.find((c) => c.name === "term-sheet")?.detail ?? "", /not the one the policy names/);
});

test("priced options: no deal when the base prices do not cross; the floor; a per-unit surcharge", async () => {
  const s = await setup();
  const apart = await verifyNegotiationStep(await s.run(s.policy(), 790, EARLY_VOLUME, 860), asParty(s.buyer.box.identity), s.verifier);
  assert.deepEqual(apart.outcome, { deal: false, reason: "the offers did not cross" });

  const t = await setup();
  const floored = await verifyNegotiationStep(await t.run(t.policy(), 820, { payment: "on-order", delivery: "standard", quantity: "1000" }, 810), asParty(t.seller.box.identity), t.verifier);
  assert.deepEqual(floored.outcome, { deal: true, price: 760, buyerOffer: 820, sellerOffer: 810, basePrice: 815, options: { payment: "on-order", delivery: "standard", quantity: "1000" }, basisPoints: -700, perUnit: 0, atFloor: true });

  const u = await setup();
  const express = await verifyNegotiationStep(await u.run(u.policy(), 840, { payment: "net-30", delivery: "express", quantity: "500" }, 835), asParty(u.buyer.box.identity), u.verifier);
  assert.equal(express.outcome?.deal && express.outcome.price, 862);
});

test("priced options: limits apply to the adjusted price, checked on each side before sealing and judged afterwards", async () => {
  const s = await setup();
  const p = s.policy({ mandates: { buyer: s.buyerMandate.mandate, seller: s.sellerMandate.mandate } });
  // Harrow's 830 is above its 800 limit as a base, but with its choices it is 780: within.
  // Bolt's 820 could become 762 under the cheapest combination: still above its 750.
  const evidence = await s.run(p, 830, EARLY_VOLUME, 820, { buyer: s.buyerMandate.opening, seller: s.sellerMandate.opening });
  const judged = await verifyNegotiationStep(evidence, asParty(s.buyer.box.identity), s.verifier, { buyer: s.buyerMandate.opening, seller: s.sellerMandate.opening });
  assert.equal(judged.outcome?.deal && judged.outcome.price, 775);
  assert.deepEqual(judged.offers.map((o) => [o.side, o.mandate]), [["buyer", "within"], ["seller", "within"]]);
  const undisclosed = await verifyNegotiationStep(evidence, asParty(s.buyer.box.identity), s.verifier);
  assert.deepEqual(undisclosed.offers.map((o) => o.mandate), ["undisclosed", "undisclosed"]);

  // The buyer's software refuses 830 on the defaults: 830 after the options, above 800.
  await assert.rejects(prepareOffer(p, "buyer", 830, s.buyer.agent, s.buyerMandate.opening, { termSheet: SHEET, choices: { payment: "net-30", delivery: "standard", quantity: "500" } }), /830 after the options, is beyond/);
  // The seller's software checks the lowest the buyer could make it: 780 can become 760 at the floor, which is above 750;
  // a seller with a limit of 765 must refuse 820, which could become 762.
  const strict = issueMandate(s.seller.org, { organisationName: "Bolt Fixings", agent: s.seller.agent.publicKey, side: "seller", unit: UNIT, limit: 765, expires: closeTime(s.beacon.info, 100) + 3600 });
  const q = s.policy({ mandates: { seller: strict.mandate } });
  await assert.rejects(prepareOffer(q, "seller", 820, s.seller.agent, strict.opening, { termSheet: SHEET }), /762 after the options, is beyond/);
  await prepareOffer(q, "seller", 830, s.seller.agent, strict.opening, { termSheet: SHEET }); // 830 becomes at least 771
});

test("priced options: offers must fit the rule and the sheet", async () => {
  const s = await setup();
  const p = s.policy();
  const buyer = s.buyer.agent;
  await assert.rejects(prepareOffer(p, "buyer", 830, buyer), /needs the term sheet/);
  await assert.rejects(prepareOffer(p, "buyer", 830, buyer, undefined, { termSheet: SHEET, choices: { payment: "net-7" } }), /choices: no choice for delivery/);
  await assert.rejects(prepareOffer(p, "buyer", 830, buyer, undefined, { termSheet: SHEET, choices: { ...EARLY_VOLUME, payment: "net-60" } }), /not one of the sheet's choices/);
  await assert.rejects(prepareOffer(p, "seller", 820, s.seller.agent, undefined, { termSheet: SHEET, choices: EARLY_VOLUME }), /a seller names no choices/);
  await assert.rejects(prepareOffer(p, "buyer", 830, buyer, undefined, { termSheet: { ...SHEET, adjustedPriceAtLeast: 700 }, choices: EARLY_VOLUME }), /not the one the policy names/);
  // The rule needs a version 2 sheet, and a version 2 sheet needs the rule.
  assert.throws(() => negotiationPolicyHash(s.policy({ sheet: undefined })), /midpoint-then-options needs a term sheet/);
  const v1 = s.policy({ sheet: V1_SHEET });
  await assert.rejects(prepareOffer(v1, "buyer", 830, buyer, undefined, { termSheet: V1_SHEET, choices: {} }), /needs a version 2 term sheet/);
  const old = s.policy({ rule: "midpoint-if-crossed" });
  await assert.rejects(prepareOffer(old, "buyer", 830, buyer, undefined, { termSheet: SHEET, choices: EARLY_VOLUME }), /takes no options/);
  // Under the old rule, a step judged with a version 2 sheet is refused rather than settled without its prices.
  const t = await setup();
  const q = t.policy({ rule: "midpoint-if-crossed" });
  await t.service.registerPolicy(q);
  for (const [side, price] of [["buyer", 830], ["seller", 820]] as const) {
    const o = await prepareOffer(q, side, price, t[side].agent);
    await t.service.submit(o.submission, o.envelope);
  }
  const judged = await verifyNegotiationStep(await t.finish(q), asParty(t.buyer.box.identity), t.verifier);
  assert.equal(judged.ok, false);
  assert.match(judged.checks.find((c) => c.name === "term-sheet")?.detail ?? "", /needs the midpoint-then-options rule/);
});

test("priced options: a buyer's offer without valid choices is invalid, and there is no deal", async () => {
  const s = await setup();
  const p = s.policy();
  await s.service.registerPolicy(p);
  const hash = negotiationPolicyHash(p);
  // A buyer whose own software is skipped: an offer naming a choice the sheet does not have.
  const forged = await sealTo({
    payload: canonicalBytes({ format: "mattering.offer/2", policyHash: hash, side: "buyer", signer: s.buyer.agent.publicKey, price: 830, options: { ...EARLY_VOLUME, payment: "net-90" } }),
    round: p.releaseRound,
    beacon: p.beacon,
    context: { kind: "mattering.offer/2", policyHash: hash, side: "buyer" },
    recipients: [p.buyer.recipient, p.seller.recipient].sort(),
  });
  await s.service.submit(signSubmission({ policyHash: hash, envelopeId: envelopeId(forged) }, s.buyer.agent), forged);
  const ask = await prepareOffer(p, "seller", 820, s.seller.agent, undefined, { termSheet: SHEET });
  await s.service.submit(ask.submission, ask.envelope);
  const judged = await verifyNegotiationStep(await s.finish(p), asParty(s.seller.box.identity), s.verifier);
  assert.equal(judged.ok, true);
  assert.match(judged.offers.find((o) => o.side === "buyer")?.reason ?? "", /choices: payment: net-90 is not one of the sheet's choices/);
  assert.deepEqual(judged.outcome, { deal: false, reason: "the buyer's offer is invalid" });

  // A version 1 offer under the new rule is not an offer: the witness refuses it while sealed, by its context.
  const t = await setup();
  const q = t.policy();
  await t.service.registerPolicy(q);
  const qh = negotiationPolicyHash(q);
  const v1 = await sealTo({
    payload: canonicalBytes({ format: "mattering.offer/1", policyHash: qh, side: "seller", signer: t.seller.agent.publicKey, price: 820 }),
    round: q.releaseRound,
    beacon: q.beacon,
    context: { kind: "mattering.offer/1", policyHash: qh, side: "seller" },
    recipients: [q.buyer.recipient, q.seller.recipient].sort(),
  });
  await assert.rejects(t.service.submit(signSubmission({ policyHash: qh, envelopeId: envelopeId(v1) }, t.seller.agent), v1), /context/);
});
