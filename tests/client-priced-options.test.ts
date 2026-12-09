/**
 * @mattering/client with priced options: reading a session's terms before
 * joining, the price table, offers that carry the buyer's choices, limits on
 * the adjusted price, and verifying a priced deal. The API is a stand-in that
 * passes sealed offers to an in-memory witness, as the platform does.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Cosigner, NEGOTIATION_POLICY_FORMAT, closeTime, generateKeyPair, issueMandate, lowestAdjustedPrice, scheduleClock, termSheetHash, type NegotiationPolicy, type TermChoices, type TermSheet } from "@mattering/core";
import { negotiationAgreement, signAgreement, type AgreementRecord } from "@mattering/core/agreement";
import { asParty, discloseStep, negotiationPolicyHash, type StepInputs } from "@mattering/core/negotiation";
import { generateRecipientKeys } from "@mattering/core/recipients";
import { TestBeacon, TestClock } from "@mattering/core/testing";
import { WitnessService, memoryStore } from "@mattering/witness";
import { Mattering, MatteringApiError, defaultChoices, priceTable, type ParticipantSecrets } from "../packages/client/src/index.ts";

const SHEET: TermSheet = {
  format: "mattering.term-sheet/2",
  title: "Steel bracket B-112, repeat order",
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
const EARLY_VOLUME: TermChoices = { payment: "net-7", delivery: "standard", quantity: "1000" };
const SESSION = "ses_0123456789abcdef01234567";
const INVITATION = "inv_0123456789abcdef01234567_0123456789abcdef0123456789abcdef";

/** A negotiation session behind a stand-in API, with both sides' secrets as a client would have kept them on joining. */
async function world(options: { rule?: NegotiationPolicy["rule"]; shownSheet?: TermSheet; trustedIssuers?: string[] } = {}) {
  const beacon = new TestBeacon();
  const clock = new TestClock(beacon, 10);
  const cosigner = new Cosigner({ name: "cosigner.example", logs: [], clock: scheduleClock(clock.source()) });
  const service = await WitnessService.open({
    store: memoryStore(),
    source: clock.source(),
    origin: "client.example/log",
    now: () => clock.now * 1000,
    cosign: async (_v, body) => {
      const r = await cosigner.addCheckpoint(body);
      return { status: r.status, body: r.body };
    },
  });
  cosigner.addLog(service.vkey);
  const rule = options.rule ?? "midpoint-then-options";
  const sheet = rule === "midpoint-then-options" ? SHEET : { format: "mattering.term-sheet/1" as const, title: SHEET.title };
  const expires = closeTime(beacon.info, 100) + 3600;
  const side = async (role: "buyer" | "seller", limit: number) => {
    const org = generateKeyPair();
    const signer = generateKeyPair();
    const box = await generateRecipientKeys();
    const issued = issueMandate(org, { organisationName: role === "buyer" ? "Harrow Supplies" : "Bolt Fixings", agent: signer.publicKey, side: role, unit: "GBP pence", limit, expires });
    const secrets: ParticipantSecrets = { kind: "participant", sessionId: SESSION, token: `tok_${role}`, role, signingKey: signer.secretKey, identity: box.identity, recipient: box.recipient, opening: issued.opening, termSheet: termSheetHash(sheet) };
    return { signer, box, issued, secrets };
  };
  const buyer = await side("buyer", 800);
  const seller = await side("seller", 762);
  const policy: NegotiationPolicy = {
    format: NEGOTIATION_POLICY_FORMAT,
    negotiationId: SESSION,
    step: 1,
    previous: "",
    item: SHEET.title,
    unit: "GBP pence",
    minPrice: 600,
    maxPrice: 1000,
    buyer: { signer: buyer.signer.publicKey, recipient: buyer.box.recipient, mandate: buyer.issued.mandate },
    seller: { signer: seller.signer.publicKey, recipient: seller.box.recipient, mandate: seller.issued.mandate },
    rule,
    beacon: beacon.info,
    closeRound: 100,
    releaseRound: 110,
    witness: service.publicKey,
    origin: service.origin,
    logFrom: service.size,
    cosigners: [cosigner.vkey],
    cosignerThreshold: 1,
    termSheet: termSheetHash(sheet),
  };
  await service.registerPolicy(policy);
  const sent: Record<string, unknown>[] = [];
  let evidence: StepInputs | undefined;
  const issued: { record?: AgreementRecord } = {};
  const view = () => ({ id: SESSION, environment: "test", mechanism: "negotiation", phase: "open", sealing: "client", confidentiality: "parties", trust: "test", terms: { item: SHEET.title, unit: "GBP pence", sheet: options.shownSheet ?? sheet, sheetHash: termSheetHash(sheet) } });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const api: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v1", "");
    if (path === `/sessions/${SESSION}`) return json(view());
    if (path === `/sessions/${SESSION}/round`) return json({ policy });
    if (path === `/sessions/${SESSION}/bids`) {
      const body = JSON.parse(String(init?.body)) as { submission: never; envelope: never };
      sent.push(body);
      await service.submit(body.submission, body.envelope);
      return json({ accepted: true });
    }
    if (path === `/sessions/${SESSION}/evidence`) return json({ format: "mattering.evidence/1", sessionId: SESSION, mechanism: "negotiation", rounds: [evidence], termSheet: sheet, fileKeys: await discloseStep(evidence!, buyer.box.identity, { acceptedBeacons: [beacon.info] }) });
    if (path === `/sessions/${SESSION}/agreement` && issued.record) return json(issued.record);
    if (path === `/sessions/${SESSION}/result`) return json({ id: SESSION, phase: "finished", outcome: { deal: true, price: 775, round: 1 }, receipt: null });
    return new Response(JSON.stringify({ error: { code: "not-found", message: path } }), { status: 404 });
  };
  const mattering = new Mattering({ baseUrl: "https://api.example/api/v1", fetch: api, acceptedBeacons: [beacon.info], attempts: 1, ...(options.trustedIssuers ? { trustedIssuers: options.trustedIssuers } : {}) });
  /** What the platform does on finishing: judge the session and sign its agreement record. */
  const issue = async (issuer: ReturnType<typeof generateKeyPair>, edit: (r: AgreementRecord) => AgreementRecord = (r) => r) => {
    const body = await negotiationAgreement([evidence!], sheet, asParty(buyer.box.identity), { acceptedBeacons: [beacon.info] }, { sessionId: SESSION, labels: { buyer: "Harrow Supplies", seller: "Bolt Fixings" }, issuer: { key: issuer.publicKey, name: "Mattering Cloud (test)" } });
    const { signature: _s, ...plain } = edit({ ...body, signature: "" });
    issued.record = signAgreement(plain, issuer);
    return issued.record;
  };
  const release = async () => {
    clock.advanceTo(policy.closeRound);
    await service.tick();
    clock.advanceTo(policy.releaseRound);
    await service.tick();
    evidence = (await service.evidence(negotiationPolicyHash(policy))) as unknown as StepInputs;
  };
  return { mattering, buyer: mattering.resume(buyer.secrets), seller: mattering.resume(seller.secrets), sent, release, issue };
}

test("client: a sheet's defaults and price table, cheapest first", () => {
  assert.deepEqual(defaultChoices(SHEET), { payment: "net-30", delivery: "standard", quantity: "500" });
  const table = priceTable(SHEET, 820);
  assert.equal(table.length, 12, "three payment choices, two deliveries, two quantities");
  assert.deepEqual(table[0]!.adjusted, lowestAdjustedPrice(SHEET, 820), "the cheapest row is the seller's lowest adjusted price");
  assert.equal(table[0]!.adjusted.price, 762);
  assert.equal(table.find((r) => JSON.stringify(r.choices) === JSON.stringify(EARLY_VOLUME))?.adjusted.price, 770);
  assert.ok(table.every((r, i) => i === 0 || table[i - 1]!.adjusted.price <= r.adjusted.price));
  assert.deepEqual(priceTable({ format: "mattering.term-sheet/1", title: "No options" }, 820), []);
});

test("client: a session's terms are read and checked before joining", async () => {
  const { mattering } = await world();
  const { sheet, hash } = await mattering.terms(INVITATION);
  assert.deepEqual(sheet, SHEET);
  assert.equal(hash, termSheetHash(SHEET));
  // A server that shows a sheet with cheaper options than the hash it states is refused.
  const tampered = await world({ shownSheet: { ...SHEET, adjustedPriceAtLeast: 700 } });
  await assert.rejects(tampered.mattering.terms(INVITATION), (e: unknown) => e instanceof MatteringApiError && e.code === "untrusted-terms");
  await assert.rejects(tampered.buyer.offer(830, EARLY_VOLUME), (e: unknown) => e instanceof MatteringApiError && e.code === "untrusted-terms");
});

test("client: offers carry the buyer's choices, limits apply to the adjusted price, and verify gives the priced deal", async () => {
  const { buyer, seller, sent, release } = await world();
  assert.deepEqual(await buyer.terms(), SHEET);
  // Refused here, before anything is sent.
  await assert.rejects(buyer.offer(830), /needs the term sheet|no choice|choices/);
  await assert.rejects(seller.offer(820, EARLY_VOLUME), /a seller names no choices/);
  await assert.rejects(buyer.offer(830, defaultChoices(SHEET)), /830 after the options, is beyond/, "830 on the defaults is above the buyer's 800");
  await assert.rejects(seller.offer(815), /815, 760 after the options, is beyond/, "815 could become 760 at the floor, below the seller's 762");
  assert.equal(sent.length, 0);

  await buyer.offer(830, EARLY_VOLUME); // 780 after the options: within 800
  await seller.offer(820); // at least 762: within 762
  assert.equal(sent.length, 2);
  assert.equal(JSON.stringify(sent).includes("net-7"), false, "the choices leave only sealed");
  await release();

  const checked = await buyer.verify();
  assert.equal(checked.ok, true, checked.problem);
  assert.deepEqual(checked.outcome, { deal: true, price: 775, round: 1, basePrice: 825, options: EARLY_VOLUME, basisPoints: -600, perUnit: 0, atFloor: false });
  assert.equal(checked.matchesReported, true);
  assert.equal(checked.termSheet, termSheetHash(SHEET));
});

test("client: choices under a rule without options are refused", async () => {
  const { buyer } = await world({ rule: "midpoint-if-crossed" });
  await assert.rejects(buyer.offer(790, EARLY_VOLUME), (e: unknown) => e instanceof MatteringApiError && /takes no options/.test(e.message));
});

test("client: a deal's agreement record is fetched and checked against the evidence", async () => {
  const issuer = generateKeyPair();
  const { buyer, seller, release, issue } = await world({ trustedIssuers: [issuer.publicKey] });
  assert.equal(await buyer.agreement(), null, "no record before the deal");
  await buyer.offer(830, EARLY_VOLUME);
  await seller.offer(820);
  await release();
  const record = await issue(issuer);
  assert.deepEqual(await seller.agreement(), record);
  assert.deepEqual(record.price, { unit: "GBP pence", price: 775, base: 825, basisPoints: -600, perUnit: 0, atFloor: false });

  const checked = await seller.verifyAgreement();
  assert.equal(checked.ok, true, checked.problem);
  assert.equal(checked.level, 3);
  assert.equal(checked.issuerTrusted, true);

  // A record signed by the right issuer but at another price fails at level 3.
  await issue(issuer, (r) => ({ ...r, terms: { ...r.terms, choices: { payment: "net-30", delivery: "standard", quantity: "1000" } }, price: { ...r.price, price: 792, basisPoints: -400 } }));
  const caught = await buyer.verifyAgreement();
  assert.equal(caught.ok, false);
  assert.equal(caught.level, 2);
  // An issuer this client does not trust: signed and consistent, but said so.
  await issue(generateKeyPair());
  const stranger = await buyer.verifyAgreement();
  assert.equal(stranger.issuerTrusted, false);
});
