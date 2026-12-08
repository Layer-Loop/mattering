/**
 * @mattering/client with sealed prices per option (rule midpoint-per-option):
 * a version 3 mandate issued on joining, the seller's price per choice sealed
 * and checked against its limit for that choice, and verifying the deal. The
 * API is a stand-in that passes sealed offers to an in-memory witness, as the
 * platform does. The worked example of docs/sealed-option-prices.md.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Cosigner, NEGOTIATION_POLICY_FORMAT, closeTime, generateKeyPair, issueMandate, scheduleClock, termSheetHash, type Mandate, type NegotiationPolicy, type TermChoices, type TermSheet } from "@mattering/core";
import { discloseStep, negotiationPolicyHash, type StepInputs } from "@mattering/core/negotiation";
import { generateRecipientKeys } from "@mattering/core/recipients";
import { TestBeacon, TestClock } from "@mattering/core/testing";
import { WitnessService, memoryStore } from "@mattering/witness";
import { Mattering, MatteringApiError, type ParticipantSecrets } from "../packages/client/src/index.ts";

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
const NET_14: TermChoices = { payment: "net-14", quantity: "1000" };
const SESSION = "ses_0123456789abcdef01234567";
const INVITATION = "inv_0123456789abcdef01234567_0123456789abcdef0123456789abcdef";
const UNIT = "GBP pence";

/** A per-option negotiation behind a stand-in API. The buyer's secrets are as a client keeps them; the seller joins through the SDK. */
async function world(options: { sealing?: "client" | "server" } = {}) {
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
  const expires = closeTime(beacon.info, 100) + 3600;
  // Harrow: one limit, 800p after the published adjustments.
  const buyerOrg = generateKeyPair();
  const buyerSigner = generateKeyPair();
  const buyerBox = await generateRecipientKeys();
  const buyerMandate = issueMandate(buyerOrg, { organisationName: "Harrow Supplies", agent: buyerSigner.publicKey, side: "buyer", unit: UNIT, limit: 800, expires });
  const buyerSecrets: ParticipantSecrets = { kind: "participant", sessionId: SESSION, token: "tok_buyer", role: "buyer", signingKey: buyerSigner.secretKey, identity: buyerBox.identity, recipient: buyerBox.recipient, opening: buyerMandate.opening, termSheet: termSheetHash(SHEET) };

  const sent: Record<string, unknown>[] = [];
  const joins: Record<string, unknown>[] = [];
  let policy: NegotiationPolicy | undefined;
  let evidence: StepInputs | undefined;
  const view = () => ({ id: SESSION, environment: "test", mechanism: "negotiation", phase: "open", sealing: options.sealing ?? "client", confidentiality: "parties", trust: "test", terms: { item: SHEET.title, unit: UNIT, sheet: SHEET, sheetHash: termSheetHash(SHEET) } });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const api: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "");
    if (path === `/sessions/${SESSION}`) return json(view());
    if (path === `/sessions/${SESSION}/invitation`) return json({ role: "seller" });
    if (path === "/join") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      joins.push(body);
      if (body.publicKey) {
        const sellerJoin = body as { publicKey: string; recipient: string; mandate: Mandate };
        // The platform registers the step's policy once both sides are in.
        policy = {
          format: NEGOTIATION_POLICY_FORMAT,
          negotiationId: SESSION,
          step: 1,
          previous: "",
          item: SHEET.title,
          unit: UNIT,
          minPrice: 600,
          maxPrice: 1000,
          buyer: { signer: buyerSigner.publicKey, recipient: buyerBox.recipient, mandate: buyerMandate.mandate },
          seller: { signer: sellerJoin.publicKey, recipient: sellerJoin.recipient, mandate: sellerJoin.mandate },
          rule: "midpoint-per-option",
          beacon: beacon.info,
          closeRound: 100,
          releaseRound: 110,
          witness: service.publicKey,
          origin: service.origin,
          logFrom: service.size,
          cosigners: [cosigner.vkey],
          cosignerThreshold: 1,
          termSheet: termSheetHash(SHEET),
          sealedTerm: "payment",
        };
        await service.registerPolicy(policy);
      }
      return json({ token: "tok_seller", participant: { role: "seller" } });
    }
    if (path === `/sessions/${SESSION}/round`) return json({ policy });
    if (path === `/sessions/${SESSION}/bids`) {
      const body = JSON.parse(String(init?.body)) as { submission: never; envelope: never };
      sent.push(body);
      if (options.sealing !== "server") await service.submit(body.submission, body.envelope);
      return json({ accepted: true });
    }
    if (path === `/sessions/${SESSION}/evidence`) return json({ format: "mattering.evidence/1", sessionId: SESSION, mechanism: "negotiation", rounds: [evidence], termSheet: SHEET, fileKeys: await discloseStep(evidence!, buyerBox.identity, { acceptedBeacons: [beacon.info] }) });
    if (path === `/sessions/${SESSION}/result`) return json({ id: SESSION, phase: "finished", outcome: { deal: true, price: 744, round: 1 }, receipt: null });
    return new Response(JSON.stringify({ error: { code: "not-found", message: path } }), { status: 404 });
  };
  const mattering = new Mattering({ baseUrl: "https://api.example/api/v1", fetch: api, acceptedBeacons: [beacon.info], attempts: 1 });
  const release = async () => {
    clock.advanceTo(100);
    await service.tick();
    clock.advanceTo(110);
    await service.tick();
    evidence = (await service.evidence(negotiationPolicyHash(policy!))) as unknown as StepInputs;
  };
  return { mattering, buyer: mattering.resume(buyerSecrets), sent, joins, release };
}

const BOLT = { name: "Bolt Fixings", keys: generateKeyPair() };
const ROOM = { term: "payment" as const, choices: { "net-30": 762, "net-14": 702 } };

test("client: a seller joins with limits per choice, seals a price per choice, and verify gives the deal at net 14", async () => {
  const { mattering, buyer, sent, joins, release } = await world();
  const seller = await mattering.join(INVITATION, { organisation: BOLT, limits: ROOM });
  const mandate = joins[0]!.mandate as Mandate;
  assert.equal(mandate.format, "mattering.mandate/3");
  assert.equal(JSON.stringify(joins).match(/:7(62|02)\b/), null, "the limits leave only committed");
  assert.deepEqual(Object.keys((seller.secrets().opening as { limits: object }).limits), ["net-30", "net-14"]);

  // Refused here, before anything is sent.
  await assert.rejects(seller.offer({ "net-30": 820, "net-14": 730 }), /a price of 730 for net-14, 700 after the options, is beyond/, "730 with 4% off is 700, below 702");
  await assert.rejects(seller.offer(790), /a price for each choice/);
  await assert.rejects(seller.offer({ "net-7": 760 }), /prices/);
  await assert.rejects(buyer.offer({ "net-14": 790 }, NET_14), /one price/);
  assert.equal(sent.length, 0);

  await seller.offer({ "net-30": 820, "net-14": 760 });
  await buyer.offer(790, NET_14); // 758 after the options: within 800
  assert.equal(sent.length, 2);
  assert.equal(JSON.stringify(sent).match(/"prices"|:760\b|:820\b|:790\b/), null, "the prices and choices leave only sealed");
  await release();

  const checked = await buyer.verify();
  assert.equal(checked.ok, true, checked.problem);
  assert.deepEqual(checked.outcome, { deal: true, price: 744, round: 1, basePrice: 775, sellerPrice: 760, options: NET_14, basisPoints: -400, perUnit: 0, atFloor: false });
  assert.equal(checked.matchesReported, true);
});

test("client: limits per choice are one way to give a limit, and server-sealed sends them to the server", async () => {
  const both = await world();
  await assert.rejects(both.mattering.join(INVITATION, { organisation: BOLT, limit: 762, limits: ROOM }), (e: unknown) => e instanceof MatteringApiError && /not both/.test(e.message));
  const server = await world({ sealing: "server" });
  const seller = await server.mattering.join(INVITATION, { limits: ROOM });
  assert.deepEqual(server.joins[0]!.limits, ROOM);
  assert.equal("limit" in server.joins[0]!, false);
  await seller.offer({ "net-30": 820, "net-14": 760 });
  assert.deepEqual(server.sent[0], { prices: { "net-30": 820, "net-14": 760 } });
  await assert.rejects(server.mattering.join(INVITATION, { limit: 762, limits: ROOM }), /its limits per choice/);
});
