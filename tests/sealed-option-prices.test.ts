/**
 * Sealed prices per option (protocol.md, section 9.2): the seller seals a
 * price for each choice of one term, the sealed term; the buyer seals a price
 * and its choices; the deal is the midpoint of the buyer's price and the
 * seller's price for the buyer's choice, then the published adjustments of the
 * other terms. Each side's limits stay in its mandate, per choice if it wants,
 * and the venue never sees them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Cosigner,
  NEGOTIATION_POLICY_FORMAT,
  closeTime,
  generateKeyPair,
  issueMandate,
  mandateProblem,
  scheduleClock,
  termSheetHash,
  withinMandate,
  type KeyPair,
  type Mandate,
  type NegotiationPolicy,
  type TermChoices,
  type TermSheet,
} from "@mattering/core";
import { asParty, discloseStep, negotiationPolicyHash, prepareOffer, verifyNegotiationStep, withFileKeys, type SealedPrices, type StepInputs } from "@mattering/core/negotiation";
import { generateRecipientKeys, sealTo, type RecipientKeys } from "@mattering/core/recipients";
import { TestBeacon, TestClock } from "@mattering/core/testing";
import { WitnessService, memoryStore } from "@mattering/witness";
import { canonicalBytes } from "../packages/core/src/canonical.ts";
import { envelopeId } from "../packages/core/src/envelope.ts";
import { signSubmission } from "../packages/core/src/witness.ts";

const UNIT = "GBP pence";

// The worked example in docs/sealed-option-prices.md: payment is sealed, quantity is published.
const SHEET: TermSheet = {
  format: "mattering.term-sheet/2",
  title: "Steel bracket B-112",
  options: [
    { term: "payment", default: "net-30", choices: [
      { id: "net-30", value: { netDays: 30 } },
      { id: "net-14", value: { netDays: 14 } },
    ] },
    { term: "quantity", default: "500", choices: [
      { id: "500", value: { units: 500 } },
      { id: "1000", value: { units: 1000 }, adjust: { basisPoints: -400 } },
    ] },
  ],
};
const NET_30: TermChoices = { payment: "net-30", quantity: "1000" };
const NET_14: TermChoices = { payment: "net-14", quantity: "1000" };
const BOLT: SealedPrices = { "net-30": 820, "net-14": 760 };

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
    origin: "per-option.example/log",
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
  // Harrow pays at most 800p after the published adjustments, whatever the payment terms.
  const buyerMandate = issueMandate(buyer.org, { organisationName: "Harrow Supplies", agent: buyer.agent.publicKey, side: "buyer", unit: UNIT, limit: 800, expires });
  // Bolt's room: 762p at net 30, 702p at net 14, sealed in its mandate.
  const sellerMandate = issueMandate(seller.org, { organisationName: "Bolt Fixings", agent: seller.agent.publicKey, side: "seller", unit: UNIT, term: "payment", limits: { "net-30": 762, "net-14": 702 }, expires });
  const policy = (options: { rule?: NegotiationPolicy["rule"]; sealedTerm?: string | null; sheet?: TermSheet; mandates?: { buyer?: Mandate; seller?: Mandate } } = {}): NegotiationPolicy => {
    const sealedTerm = options.sealedTerm === undefined ? "payment" : options.sealedTerm;
    return {
      format: NEGOTIATION_POLICY_FORMAT,
      negotiationId: "B-112",
      step: 1,
      previous: "",
      item: SHEET.title,
      unit: UNIT,
      minPrice: 600,
      maxPrice: 1000,
      buyer: { signer: buyer.agent.publicKey, recipient: buyer.box.recipient, ...(options.mandates?.buyer ? { mandate: options.mandates.buyer } : {}) },
      seller: { signer: seller.agent.publicKey, recipient: seller.box.recipient, ...(options.mandates?.seller ? { mandate: options.mandates.seller } : {}) },
      rule: options.rule ?? "midpoint-per-option",
      beacon: beacon.info,
      closeRound: 100,
      releaseRound: 110,
      witness: service.publicKey,
      origin: service.origin,
      logFrom: service.size,
      cosigners: [cosigner.vkey],
      cosignerThreshold: 1,
      termSheet: termSheetHash(options.sheet ?? SHEET),
      ...(sealedTerm === null ? {} : { sealedTerm: sealedTerm as NonNullable<NegotiationPolicy["sealedTerm"]> }),
    };
  };
  const finish = async (p: NegotiationPolicy): Promise<StepInputs> => {
    clock.advanceTo(p.closeRound);
    await service.tick();
    clock.advanceTo(p.releaseRound);
    await service.tick();
    return { ...((await service.evidence(negotiationPolicyHash(p))) as unknown as StepInputs), termSheet: SHEET };
  };
  type Opening = Parameters<typeof prepareOffer>[4];
  const run = async (p: NegotiationPolicy, bid: number, choices: TermChoices, prices: SealedPrices, openings: { buyer?: Opening; seller?: Opening } = {}) => {
    await service.registerPolicy(p);
    const b = await prepareOffer(p, "buyer", bid, buyer.agent, openings.buyer, { termSheet: SHEET, choices });
    const s = await prepareOffer(p, "seller", prices, seller.agent, openings.seller, { termSheet: SHEET });
    await service.submit(b.submission, b.envelope);
    await service.submit(s.submission, s.envelope);
    return finish(p);
  };
  return { beacon, service, buyer, seller, buyerMandate, sellerMandate, expires, policy, finish, run, verifier: { acceptedBeacons: [beacon.info] } };
}

test("sealed prices per option: the worked example, no deal at net 30 and a deal at net 14, and everyone who can judge agrees", async () => {
  // Step 1 of the example: Harrow chooses net 30, where Bolt's price is 820p, above 790p.
  const s = await setup();
  const mandates = { buyer: s.buyerMandate.mandate, seller: s.sellerMandate.mandate };
  const openings = { buyer: s.buyerMandate.opening, seller: s.sellerMandate.opening };
  const first = await verifyNegotiationStep(await s.run(s.policy({ mandates }), 790, NET_30, BOLT, openings), asParty(s.buyer.box.identity), s.verifier, openings);
  assert.equal(first.ok, true, JSON.stringify(first.checks));
  assert.deepEqual(first.outcome, { deal: false, reason: "the offers did not cross" });

  // Step 2: Harrow chooses net 14, where Bolt's price is 760p. Base 775p, then 4% off at 1,000 units: 744p.
  const t = await setup();
  const evidence = await t.run(t.policy({ mandates: { buyer: t.buyerMandate.mandate, seller: t.sellerMandate.mandate } }), 790, NET_14, BOLT, { buyer: t.buyerMandate.opening, seller: t.sellerMandate.opening });
  const { termSheet: _shown, ...sealed } = evidence;
  // Choice ids are public (they are on the sheet); the prices and the buyer's choices are not.
  assert.doesNotMatch(JSON.stringify(sealed), /"prices"|"options"|:760\b|:820\b|:790\b/, "the witness cannot read the seller's prices or the buyer's choices");
  const asBuyer = await verifyNegotiationStep(evidence, asParty(t.buyer.box.identity), t.verifier, { buyer: t.buyerMandate.opening, seller: t.sellerMandate.opening });
  assert.equal(asBuyer.ok, true, JSON.stringify(asBuyer.checks));
  assert.deepEqual(asBuyer.outcome, { deal: true, price: 744, buyerOffer: 790, sellerOffer: 760, basePrice: 775, options: NET_14, basisPoints: -400, perUnit: 0, atFloor: false });
  // Both of Bolt's prices open to both parties: the whole price list (decision 1).
  assert.deepEqual(asBuyer.offers.find((o) => o.side === "seller")?.prices, BOLT);
  // Harrow's 790 with 4% off is 758, within 800; Bolt's 820 and 760 with 4% off are 787 and 729, within 762 and 702.
  assert.deepEqual(asBuyer.offers.map((o) => [o.side, o.mandate]), [["buyer", "within"], ["seller", "within"]]);
  assert.deepEqual((await verifyNegotiationStep(evidence, asParty(t.seller.box.identity), t.verifier)).outcome, asBuyer.outcome, "the seller reaches the same deal");
  const keys = await discloseStep(evidence, t.seller.box.identity, t.verifier);
  assert.deepEqual((await verifyNegotiationStep(evidence, withFileKeys(keys), t.verifier)).outcome, asBuyer.outcome, "so does an auditor given a disclosure");

  // The rule needs the sheet: without it the step cannot be judged.
  const { termSheet: _sheet, ...bare } = evidence;
  const without = await verifyNegotiationStep(bare as StepInputs, asParty(t.buyer.box.identity), t.verifier);
  assert.equal(without.ok, false);
  assert.match(without.checks.find((c) => c.name === "term-sheet")?.detail ?? "", /midpoint-per-option needs the term sheet/);
});

test("sealed prices per option: a seller may leave a choice out, and a buyer who picks it gets no deal", async () => {
  const s = await setup();
  const judged = await verifyNegotiationStep(await s.run(s.policy(), 900, NET_14, { "net-30": 820 }), asParty(s.seller.box.identity), s.verifier);
  assert.equal(judged.ok, true);
  assert.deepEqual(judged.outcome, { deal: false, reason: "the seller offered no price for net-14" });
});

test("sealed prices per option: limits per choice, checked by each side's software before sealing and judged afterwards", async () => {
  const s = await setup();
  const p = s.policy({ mandates: { seller: s.sellerMandate.mandate } });
  // 730 at net 14 could become 700 with 4% off: below Bolt's 702.
  await assert.rejects(prepareOffer(p, "seller", { "net-30": 820, "net-14": 730 }, s.seller.agent, s.sellerMandate.opening, { termSheet: SHEET }), /a price of 730 for net-14, 700 after the options, is beyond this agent's mandate/);
  await prepareOffer(p, "seller", { "net-30": 820, "net-14": 732 }, s.seller.agent, s.sellerMandate.opening, { termSheet: SHEET }); // 732 becomes at least 702
  // A choice the mandate names no limit for is one the agent may not deal on.
  const netOnly = issueMandate(s.seller.org, { organisationName: "Bolt Fixings", agent: s.seller.agent.publicKey, side: "seller", unit: UNIT, term: "payment", limits: { "net-30": 762 }, expires: s.expires });
  const q = s.policy({ mandates: { seller: netOnly.mandate } });
  await assert.rejects(prepareOffer(q, "seller", BOLT, s.seller.agent, netOnly.opening, { termSheet: SHEET }), /for net-14/);
  await prepareOffer(q, "seller", { "net-30": 820 }, s.seller.agent, netOnly.opening, { termSheet: SHEET });

  // A buyer may have a limit per choice too (decision 4): up to 800p at net 30, 780p at net 14.
  const perChoice = issueMandate(s.buyer.org, { organisationName: "Harrow Supplies", agent: s.buyer.agent.publicKey, side: "buyer", unit: UNIT, term: "payment", limits: { "net-30": 800, "net-14": 780 }, expires: s.expires });
  const r = s.policy({ mandates: { buyer: perChoice.mandate } });
  // 820 with 4% off is 787: within 800 at net 30, beyond 780 at net 14.
  await prepareOffer(r, "buyer", 820, s.buyer.agent, perChoice.opening, { termSheet: SHEET, choices: NET_30 });
  await assert.rejects(prepareOffer(r, "buyer", 820, s.buyer.agent, perChoice.opening, { termSheet: SHEET, choices: NET_14 }), /787 after the options, is beyond/);

  // Judged afterwards with the openings: a seller whose software was skipped shows as beyond.
  const t = await setup();
  const policy = t.policy({ mandates: { seller: t.sellerMandate.mandate } });
  // 790 at net 30 becomes 758 with Harrow's choices: below 762.
  const evidence = await t.run(policy, 800, NET_14, { "net-30": 790, "net-14": 760 });
  const judged = await verifyNegotiationStep(evidence, asParty(t.buyer.box.identity), t.verifier, { seller: t.sellerMandate.opening });
  assert.equal(judged.outcome?.deal && judged.outcome.price, 748);
  assert.equal(judged.offers.find((o) => o.side === "seller")?.mandate, "beyond");
  const undisclosed = await verifyNegotiationStep(evidence, asParty(t.buyer.box.identity), t.verifier);
  assert.equal(undisclosed.offers.find((o) => o.side === "seller")?.mandate, "undisclosed");
});

test("sealed prices per option: the policy, the sheet, the mandates and the offers must fit the rule", async () => {
  const s = await setup();
  const buyer = s.buyer.agent;
  const seller = s.seller.agent;
  // The rule needs a sealed term, and only the rule takes one.
  assert.throws(() => negotiationPolicyHash(s.policy({ sealedTerm: null })), /policy.sealedTerm: want one of payment, delivery, quantity/);
  assert.throws(() => negotiationPolicyHash(s.policy({ rule: "midpoint-then-options" })), /sealedTerm: only under midpoint-per-option/);
  // A mandate with limits per choice needs the rule, with its term sealed.
  assert.throws(() => negotiationPolicyHash(s.policy({ rule: "midpoint-then-options", sealedTerm: null, mandates: { seller: s.sellerMandate.mandate } })), /needs the midpoint-per-option rule with payment as its sealed term/);
  assert.throws(() => negotiationPolicyHash(s.policy({ sealedTerm: "quantity", mandates: { seller: s.sellerMandate.mandate } })), /with payment as its sealed term/);
  // The sealed term's choices carry no published adjustment, and the sheet must offer them.
  const priced: TermSheet = { ...SHEET, options: [{ ...SHEET.options![0]!, choices: [SHEET.options![0]!.choices[0]!, { id: "net-14", value: { netDays: 14 }, adjust: { basisPoints: -800 } }] }, SHEET.options![1]!] };
  const pp = s.policy({ sheet: priced });
  await assert.rejects(prepareOffer(pp, "seller", BOLT, seller, undefined, { termSheet: priced }), /payment is the sealed term, so its choices carry no published adjustment/);
  await assert.rejects(prepareOffer(s.policy({ sealedTerm: "delivery" }), "seller", BOLT, seller, undefined, { termSheet: SHEET }), /offers no choices for delivery, the sealed term/);
  // The seller offers prices; the buyer one price.
  const p = s.policy();
  await assert.rejects(prepareOffer(p, "seller", 820, seller, undefined, { termSheet: SHEET }), /the seller offers a price for each choice of the sealed term/);
  await assert.rejects(prepareOffer(p, "buyer", BOLT, buyer, undefined, { termSheet: SHEET, choices: NET_14 }), /an offer is one price/);
  await assert.rejects(prepareOffer(p, "seller", {}, seller, undefined, { termSheet: SHEET }), /prices: want a price for at least one choice/);
  await assert.rejects(prepareOffer(p, "seller", { "net-60": 820 }, seller, undefined, { termSheet: SHEET }), /prices: net-60 is not a choice of payment/);
  await assert.rejects(prepareOffer(p, "seller", { "net-30": 1200 }, seller, undefined, { termSheet: SHEET }), /prices: net-30: want a whole price from 600 to 1000/);
  await assert.rejects(prepareOffer(p, "seller", BOLT, seller, undefined, { termSheet: SHEET, choices: NET_14 }), /a seller names no choices/);
  await assert.rejects(prepareOffer(p, "buyer", 790, buyer, undefined, { termSheet: SHEET, choices: { quantity: "1000" } }), /choices: no choice for payment/);
});

test("sealed prices per option: a seller's offer with prices that do not fit is invalid, and there is no deal", async () => {
  const s = await setup();
  const p = s.policy();
  await s.service.registerPolicy(p);
  const hash = negotiationPolicyHash(p);
  // A seller whose own software is skipped: a price for a choice the sheet does not have.
  const forged = await sealTo({
    payload: canonicalBytes({ format: "mattering.offer/3", policyHash: hash, side: "seller", signer: s.seller.agent.publicKey, prices: { "net-30": 820, "net-90": 700 } }),
    round: p.releaseRound,
    beacon: p.beacon,
    context: { kind: "mattering.offer/3", policyHash: hash, side: "seller" },
    recipients: [p.buyer.recipient, p.seller.recipient].sort(),
  });
  await s.service.submit(signSubmission({ policyHash: hash, envelopeId: envelopeId(forged) }, s.seller.agent), forged);
  const bid = await prepareOffer(p, "buyer", 900, s.buyer.agent, undefined, { termSheet: SHEET, choices: NET_30 });
  await s.service.submit(bid.submission, bid.envelope);
  const judged = await verifyNegotiationStep(await s.finish(p), asParty(s.buyer.box.identity), s.verifier);
  assert.equal(judged.ok, true);
  assert.match(judged.offers.find((o) => o.side === "seller")?.reason ?? "", /prices: net-90 is not a choice of payment/);
  assert.deepEqual(judged.outcome, { deal: false, reason: "the seller's offer is invalid" });

  // A version 2 offer under this rule is not an offer: the witness refuses it while sealed, by its context.
  const t = await setup();
  const q = t.policy();
  await t.service.registerPolicy(q);
  const qh = negotiationPolicyHash(q);
  const v2 = await sealTo({
    payload: canonicalBytes({ format: "mattering.offer/2", policyHash: qh, side: "seller", signer: t.seller.agent.publicKey, price: 820 }),
    round: q.releaseRound,
    beacon: q.beacon,
    context: { kind: "mattering.offer/2", policyHash: qh, side: "seller" },
    recipients: [q.buyer.recipient, q.seller.recipient].sort(),
  });
  await assert.rejects(t.service.submit(signSubmission({ policyHash: qh, envelopeId: envelopeId(v2) }, t.seller.agent), v2), /context/);
});

test("mandate version 3: limits per choice, each its own commitment, signed and checkable without the openings", () => {
  const org = generateKeyPair();
  const agent = generateKeyPair();
  const expect = { agent: agent.publicKey, side: "seller" as const, unit: UNIT, at: 1_000 };
  const { mandate, opening } = issueMandate(org, { organisationName: "Bolt Fixings", domain: "bolt.example", agent: agent.publicKey, side: "seller", unit: UNIT, term: "payment", limits: { "net-30": 762, "net-14": 702 }, expires: 2_000 });
  assert.equal(mandate.format, "mattering.mandate/3");
  assert.equal(mandate.domain, "bolt.example");
  assert.deepEqual(Object.keys(mandate.limits), ["net-30", "net-14"]);
  assert.doesNotMatch(JSON.stringify(mandate), /:7(62|02)\b/, "the limits are hidden");
  assert.equal(mandateProblem(mandate, expect), undefined);
  // Changing a limit's commitment, or the term, breaks the signature.
  assert.match(mandateProblem({ ...mandate, limits: { ...mandate.limits, "net-14": mandate.limits["net-30"]! } }, expect) ?? "", /not signed/);
  assert.match(mandateProblem({ ...mandate, term: "delivery" }, expect) ?? "", /not signed/);
  assert.match(mandateProblem({ ...mandate, term: "colour" }, expect) ?? "", /mandate.term: want one of/);
  assert.match(mandateProblem({ ...mandate, limits: {} }, expect) ?? "", /want 1 to 6 choices/);
  // Within, per choice; a choice with no limit is beyond; a single opening does not open it.
  assert.equal(withinMandate(mandate, 762, opening, "net-30"), "within");
  assert.equal(withinMandate(mandate, 761, opening, "net-30"), "beyond");
  assert.equal(withinMandate(mandate, 702, opening, "net-14"), "within");
  assert.equal(withinMandate(mandate, 900, opening, "net-7"), "beyond");
  assert.equal(withinMandate(mandate, 900, opening), "beyond", "a price for no choice is not authorised");
  assert.equal(withinMandate(mandate, 900, opening.limits["net-30"]!, "net-30"), "opening-invalid");
  assert.equal(withinMandate(mandate, 900, { limits: { "net-30": opening.limits["net-14"]! } }, "net-30"), "opening-invalid");
  assert.equal(withinMandate(mandate, 900, undefined, "net-30"), "undisclosed");
  // Without a domain it is still version 3.
  const plain = issueMandate(org, { organisationName: "Bolt Fixings", agent: agent.publicKey, side: "seller", unit: UNIT, term: "payment", limits: { "net-30": 762 }, expires: 2_000 });
  assert.equal(mandateProblem(plain.mandate, expect), undefined);
  assert.equal("domain" in plain.mandate, false);
});
