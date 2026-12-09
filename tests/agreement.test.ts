/**
 * The agreement record (docs/agreement-record.md; protocol.md, section 12):
 * built from a judged session, signed by its issuer, accepted by the parties'
 * organisations, and checked at each level: signed, consistent with the
 * evidence, and re-judged with the file keys.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUCTION_POLICY_FORMAT,
  Cosigner,
  NEGOTIATION_POLICY_FORMAT,
  Witness,
  closeTime,
  generateKeyPair,
  issueMandate,
  policyHash,
  prepareBid,
  scheduleClock,
  termSheetHash,
  type Envelope,
  type KeyPair,
  type Mandate,
  type NegotiationPolicy,
  type SealedAuctionPolicy,
  type TermChoices,
  type TermSheet,
} from "@mattering/core";
import {
  acceptAgreement,
  agreementHash,
  assertAgreement,
  auctionAgreement,
  negotiationAgreement,
  signAgreement,
  verifyAgreement,
  type AgreementRecord,
} from "@mattering/core/agreement";
import { asParty, discloseStep, negotiationPolicyHash, prepareOffer, type StepInputs } from "@mattering/core/negotiation";
import { bidOpenerAs, discloseBids, generateRecipientKeys, prepareBidTo, type RecipientKeys } from "@mattering/core/recipients";
import { TestBeacon, TestClock } from "@mattering/core/testing";
import { WitnessService, memoryStore } from "@mattering/witness";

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


const ISSUER = generateKeyPair();
const issuer = { key: ISSUER.publicKey, name: "Mattering Cloud (test)" };

/** A priced negotiation that ends in a deal under both firms' mandates, judged by the buyer, and its record. */
async function dealt() {
  const s = await setup();
  const p = s.policy({ mandates: { buyer: s.buyerMandate.mandate, seller: s.sellerMandate.mandate } });
  const evidence = await s.run(p, 830, EARLY_VOLUME, 820, { buyer: s.buyerMandate.opening, seller: s.sellerMandate.opening });
  const { termSheet: _sheet, ...step } = evidence;
  const body = await negotiationAgreement([step as StepInputs], SHEET, asParty(s.buyer.box.identity), s.verifier, {
    sessionId: p.negotiationId,
    labels: { buyer: "Harrow Supplies", seller: "Bolt Fixings" },
    authority: { buyer: "within", seller: "within" },
    references: [{ by: "buyer", kind: "purchase-order", id: "PO-4471" }],
    issuer,
  });
  const record = signAgreement(body, ISSUER);
  const fileKeys = await discloseStep(evidence, s.buyer.box.identity, s.verifier);
  return { s, p, step: step as StepInputs, record, fileKeys };
}

test("agreement: a priced deal's record carries what was agreed and nothing private", async () => {
  const { s, p, record } = await dealt();
  assert.equal(record.format, "mattering.agreement/1");
  assert.deepEqual(record.session, { id: "B-112-repeat", mechanism: "negotiation", rule: "midpoint-then-options", rounds: [negotiationPolicyHash(p)], origin: p.origin });
  assert.equal(record.terms.termSheet, termSheetHash(SHEET));
  assert.deepEqual(record.terms.choices, EARLY_VOLUME);
  assert.deepEqual(record.price, { unit: UNIT, price: 775, base: 825, basisPoints: -600, perUnit: 0, atFloor: false });
  assert.deepEqual(record.parties.map((q) => [q.role, q.label, q.signer, q.organisation?.name, q.authority]), [
    ["buyer", "Harrow Supplies", s.buyer.agent.publicKey, "Harrow Supplies", "within"],
    ["seller", "Bolt Fixings", s.seller.agent.publicKey, "Bolt Fixings", "within"],
  ]);
  assert.equal(record.agreedAt.round, 1);
  assert.equal(record.agreedAt.beaconRound, 110);
  const text = JSON.stringify(record);
  for (const secret of ["800", "750", "830", "820"]) assert.equal(text.includes(`:${secret}`), false, `no limit or sealed offer (${secret}) in the record`);
  assert.equal(text.includes("opening"), false);
});

test("agreement: checked at each level as far as what is given allows", async () => {
  const { s, step, record, fileKeys } = await dealt();
  const one = await verifyAgreement(record, { verifier: s.verifier, trustedIssuers: [ISSUER.publicKey] });
  assert.equal(one.ok, true, one.problem);
  assert.equal(one.level, 1);
  assert.equal(one.issuerTrusted, true);
  assert.equal(one.agreementHash, agreementHash(record));

  const two = await verifyAgreement(record, { verifier: s.verifier, evidence: { rounds: [step] } });
  assert.equal(two.ok, true, two.problem);
  assert.equal(two.level, 2);
  assert.equal(two.issuerTrusted, undefined, "no trusted issuers given, nothing said");

  const three = await verifyAgreement(record, { verifier: s.verifier, evidence: { rounds: [step], fileKeys } });
  assert.equal(three.ok, true, three.problem);
  assert.equal(three.level, 3);

  const stranger = await verifyAgreement(record, { verifier: s.verifier, trustedIssuers: [generateKeyPair().publicKey] });
  assert.equal(stranger.ok, true, "a valid signature by an issuer the checker does not trust");
  assert.equal(stranger.issuerTrusted, false);
});

test("agreement: a changed record fails, at the level that can see the change", async () => {
  const { s, step, record, fileKeys } = await dealt();
  // Changed after signing: the signature no longer holds.
  const edited = { ...record, references: [{ by: "buyer" as const, kind: "purchase-order", id: "PO-9999" }] };
  const unsigned = await verifyAgreement(edited, { verifier: s.verifier });
  assert.equal(unsigned.ok, false);
  assert.equal(unsigned.level, 0);
  assert.match(unsigned.problem ?? "", /issuer-signature/);

  // A price the breakdown does not give is refused as malformed, signed or not.
  assert.throws(() => signAgreement({ ...record, price: { ...record.price, price: 790 } }, ISSUER), /gives 775/);

  // A consistent but false record, signed: another base price and choices. Level 2 cannot see inside the offers; level 3 can.
  const { signature: _sig, acceptances: _acc, ...body } = record;
  const choices: TermChoices = { payment: "net-30", delivery: "standard", quantity: "1000" };
  const lie = signAgreement({ ...body, terms: { ...body.terms, choices }, price: { unit: UNIT, price: 792, base: 825, basisPoints: -400, perUnit: 0, atFloor: false } }, ISSUER);
  assert.equal((await verifyAgreement(lie, { verifier: s.verifier, evidence: { rounds: [step] } })).level, 2);
  const caught = await verifyAgreement(lie, { verifier: s.verifier, evidence: { rounds: [step], fileKeys } });
  assert.equal(caught.ok, false);
  assert.equal(caught.level, 2);
  assert.match(caught.problem ?? "", /price: the evidence gives 775/);

  // Another seller key: level 2 sees it in the policy.
  const swapped = signAgreement({ ...body, parties: [body.parties[0]!, { ...body.parties[1]!, signer: generateKeyPair().publicKey }] }, ISSUER);
  const seen = await verifyAgreement(swapped, { verifier: s.verifier, evidence: { rounds: [step] } });
  assert.equal(seen.level, 1);
  assert.match(seen.problem ?? "", /round-1-seller/);

  // Evidence for another session: the policy hash differs.
  const other = await dealt();
  const elsewhere = await verifyAgreement(record, { verifier: s.verifier, evidence: { rounds: [other.step] } });
  assert.equal(elsewhere.level, 1);
  assert.match(elsewhere.problem ?? "", /round-1-policy/);
});

test("agreement: the parties' organisations accept it without changing its hash", async () => {
  const { s, record } = await dealt();
  const buyer = acceptAgreement(record, "buyer", s.buyer.org);
  const seller = acceptAgreement(record, "seller", s.seller.org);
  const accepted: AgreementRecord = { ...record, acceptances: [buyer, seller] };
  assert.equal(agreementHash(accepted), agreementHash(record));
  const checked = await verifyAgreement(accepted, { verifier: s.verifier });
  assert.equal(checked.ok, true, checked.problem);
  assert.deepEqual(checked.acceptances, [{ role: "buyer", ok: true }, { role: "seller", ok: true }]);

  assert.throws(() => acceptAgreement(record, "buyer", s.seller.org), /not the buyer's organisation key/);
  const forged = { ...buyer, signature: seller.signature };
  const bad = await verifyAgreement({ ...record, acceptances: [forged] }, { verifier: s.verifier });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.acceptances, [{ role: "buyer", ok: false }]);
});

test("agreement: no record without a deal; strict reading", async () => {
  const s = await setup();
  const p = s.policy();
  const apart = await s.run(p, 790, EARLY_VOLUME, 860);
  await assert.rejects(negotiationAgreement([apart], SHEET, asParty(s.buyer.box.identity), s.verifier, { sessionId: p.negotiationId, labels: {}, issuer }), /without a deal/);

  const { record } = await dealt();
  assert.throws(() => assertAgreement({ ...record, total: 1 }), /unexpected field total/);
  assert.throws(() => assertAgreement({ ...record, terms: { ...record.terms, sheet: { ...SHEET, adjustedPriceAtLeast: 700 } } }), /does not hash to terms.termSheet/);
  assert.throws(() => assertAgreement({ ...record, parties: [record.parties[0], record.parties[0]] }), /want the buyer and the seller/);
  assert.throws(() => assertAgreement({ ...record, references: Array.from({ length: 11 }, (_, i) => ({ by: "buyer", kind: "po", id: `PO-${i}` })) }), /1 to 10 references/);
  assert.throws(() => assertAgreement({ ...record, parties: [{ ...record.parties[0]!, label: "x".repeat(70_000) }, record.parties[1]] }), /label/);
  const { choices: _c, ...noChoices } = record.terms;
  assert.throws(() => assertAgreement({ ...record, terms: noChoices }), /needs the buyer's choices/);
});

// --- a sealed-bid auction, policy version 4 ---

const AUCTION_SHEET: TermSheet = { format: "mattering.term-sheet/1", title: "Invoice INV-88213, funding" };

async function auction(sealedTo?: RecipientKeys) {
  const beacon = new TestBeacon();
  const verifier = { acceptedBeacons: [beacon.info] };
  const witness = new Witness();
  const policy: SealedAuctionPolicy = {
    format: AUCTION_POLICY_FORMAT,
    auctionId: "INV-88213-funding",
    unit: "bps",
    beacon: beacon.info,
    closeRound: 500,
    releaseRound: 510,
    witness: witness.publicKey,
    origin: witness.origin,
    logFrom: 0,
    cosigners: [],
    cosignerThreshold: 0,
    minBid: 50,
    maxBid: 1500,
    rule: "lowest-bid",
    recipients: sealedTo ? [sealedTo.recipient] : [],
    tieBreak: "release-round-signature",
    termSheet: termSheetHash(AUCTION_SHEET),
  };
  const envelopes = new Map<string, Envelope>();
  const bidders: KeyPair[] = [];
  for (const amount of [720, 640, 910]) {
    const keys = generateKeyPair();
    const bid = sealedTo ? await prepareBidTo(policy, amount, keys) : await prepareBid(policy, amount, keys);
    witness.submit(bid.submission);
    envelopes.set(bid.submission.envelopeId, bid.envelope);
    bidders.push(keys);
  }
  const closing = witness.close(policyHash(policy), beacon.info, beacon.release(500));
  const inputs = { policy, entries: witness.entries(), closing, envelopes, release: beacon.release(510) };
  const opener = sealedTo ? bidOpenerAs(sealedTo.identity) : (undefined as never);
  const body = await auctionAgreement(inputs, AUCTION_SHEET, opener, verifier, { sessionId: policy.auctionId, labels: { organiser: "Northern Haulage", winner: "Company B" }, issuer });
  return { verifier, inputs, bidders, body, record: signAgreement(body, ISSUER) };
}

test("agreement: an auction's record names the organiser and the winner, and checks to level 3", async () => {
  const { verifier, inputs, bidders, body, record } = await auction();
  assert.deepEqual(record.price, { unit: "bps", price: 640 });
  assert.deepEqual(record.parties.map((q) => [q.role, q.signer]), [["organiser", undefined], ["winner", bidders[1]!.publicKey]]);
  assert.equal("choices" in record.terms, false);

  const checked = await verifyAgreement(record, { verifier, evidence: { rounds: [inputs], fileKeys: {} } });
  assert.equal(checked.ok, true, checked.problem);
  assert.equal(checked.level, 3);

  const loser = signAgreement({ ...body, parties: [body.parties[0]!, { ...body.parties[1]!, signer: bidders[0]!.publicKey }] }, ISSUER);
  const wrong = await verifyAgreement(loser, { verifier, evidence: { rounds: [inputs], fileKeys: {} } });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.level, 2, "a real bidder, so consistent; re-judged, not the winner");
  assert.match(wrong.problem ?? "", /winner/);
});

test("agreement: bids sealed to the organiser are consistent unopened, and re-judged with its disclosure", async () => {
  const organiser = await generateRecipientKeys();
  const { verifier, inputs, record } = await auction(organiser);
  assert.equal(record.price.price, 640);
  const two = await verifyAgreement(record, { verifier, evidence: { rounds: [inputs] } });
  assert.equal(two.ok, true, two.problem);
  assert.equal(two.level, 2);
  const fileKeys = await discloseBids(inputs, organiser.identity, verifier);
  const three = await verifyAgreement(record, { verifier, evidence: { rounds: [inputs], fileKeys } });
  assert.equal(three.ok, true, three.problem);
  assert.equal(three.level, 3);
  const none = await verifyAgreement(record, { verifier, evidence: { rounds: [inputs], fileKeys: {} } });
  assert.equal(none.ok, false, "no keys for sealed bids: cannot re-judge");
  assert.equal(none.level, 2);
});
