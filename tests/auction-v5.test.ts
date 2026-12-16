/**
 * Auction policy version 5: a reserve sealed to the organiser, acceptance of a
 * bid when no bid wins, and best-and-final auctions that follow another.
 * Offline, against a test beacon.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUCTION_POLICY_FORMAT_V5,
  MatteringError,
  Witness,
  acceptancePolicy,
  acceptanceText,
  generateKeyPair,
  policyHash,
  prepareStatement,
  statementPolicyHash,
  verifyAuction,
  type AuctionInputs,
  type AuctionPolicyV5,
  type AuctionResult,
  type Envelope,
  type KeyPair,
  type StatementInputs,
  type VerifierPolicy,
} from "@mattering/core";
import { bidOpenerAs, bidOpenerWithFileKeys, discloseBids, generateRecipientKeys, prepareBidTo, prepareSealedReserve, type RecipientKeys } from "@mattering/core/recipients";
import { TestBeacon, TestClock } from "@mattering/core/testing";
import { auctionAgreement, signAgreement, verifyAgreement } from "@mattering/core/agreement";
import { TERM_SHEET_FORMAT, termSheetHash, type TermSheet } from "@mattering/core";
import { WitnessService, memoryStore } from "@mattering/witness";

const beacon = new TestBeacon("2b7e151628aed2a6abf7158809cf4f3c2b7e151628aed2a6abf7158809cf4f3c");
const verifier: VerifierPolicy = { acceptedBeacons: [beacon.info] };
const CLOSE = 500;
const RELEASE = 510;
const UNTIL = 600;

async function policy(witness: Witness, organiser: RecipientKeys, over: Partial<AuctionPolicyV5> & { sealed?: number } = {}): Promise<AuctionPolicyV5> {
  const { sealed, ...rest } = over;
  const base: AuctionPolicyV5 = {
    format: AUCTION_POLICY_FORMAT_V5,
    auctionId: "larkfield-rise-phase-2",
    unit: "GBP",
    beacon: beacon.info,
    closeRound: CLOSE,
    releaseRound: RELEASE,
    witness: witness.publicKey,
    origin: witness.origin,
    logFrom: witness.size,
    cosigners: [],
    cosignerThreshold: 0,
    minBid: 250_000,
    maxBid: 400_000,
    rule: "lowest-bid",
    recipients: [organiser.recipient],
    tieBreak: "release-round-signature",
    ...rest,
  };
  if (sealed === undefined) return base;
  const { sealedReserve } = await prepareSealedReserve(base, sealed);
  return { ...base, sealedReserve };
}

/** Each bidder seals its bid to the organiser and submits it; then the witness closes. */
async function run(p: AuctionPolicyV5, witness: Witness, bids: [KeyPair, number][]): Promise<AuctionInputs> {
  const envelopes = new Map<string, Envelope>();
  for (const [keys, amount] of bids) {
    const bid = await prepareBidTo(p, amount, keys);
    witness.submit(bid.submission);
    envelopes.set(bid.submission.envelopeId, bid.envelope);
  }
  const closing = witness.close(policyHash(p), beacon.info, beacon.release(CLOSE));
  const prefix = p.logFrom > 0 ? { prefix: witness.prefix(p.logFrom) } : {};
  return { policy: p, entries: witness.entries().slice(p.logFrom), ...prefix, closing, envelopes, release: beacon.release(RELEASE) };
}

test("auction v5: a sealed reserve decides the winner, and nobody but the organiser learns it", async () => {
  const organiser = await generateRecipientKeys();
  for (const [reserve, met] of [[340_000, true], [300_000, false]] as const) {
    const witness = new Witness();
    const p = await policy(witness, organiser, { sealed: reserve });
    assert.equal(JSON.stringify(p).includes(String(reserve)), false, "the policy does not show the reserve");
    const [halden, brannock] = [generateKeyPair(), generateKeyPair()];
    const inputs = await run(p, witness, [[halden, 312_000], [brannock, 309_500]]);

    const asOrganiser = await verifyAuction(inputs, verifier, bidOpenerAs(organiser.identity));
    assert.equal(asOrganiser.ok, true, JSON.stringify(asOrganiser.checks));
    assert.deepEqual(asOrganiser.reserve, { status: "valid", amount: reserve });
    assert.equal(asOrganiser.reserveMet, met);
    assert.equal(asOrganiser.winner?.submitter, met ? brannock.publicKey : undefined);

    // An auditor given the organiser's file keys reaches the same result, reserve included.
    const keys = await discloseBids(inputs, organiser.identity, verifier);
    assert.equal(Object.keys(keys).length, 3, "two bids and the reserve");
    const audited = await verifyAuction(inputs, verifier, bidOpenerWithFileKeys(keys));
    assert.deepEqual([audited.winner, audited.reserveMet, audited.reserve], [asOrganiser.winner, asOrganiser.reserveMet, asOrganiser.reserve]);
  }
});

test("auction v5: without the organiser's key the reserve is unresolved, not guessed", async () => {
  const organiser = await generateRecipientKeys();
  const witness = new Witness();
  const p = await policy(witness, organiser, { sealed: 340_000 });
  const inputs = await run(p, witness, [[generateKeyPair(), 312_000]]);
  // With the bids' keys only, the reserve stays sealed: no outcome.
  const keys = await discloseBids(inputs, organiser.identity, verifier);
  delete keys[Object.keys(keys).find((id) => !inputs.entries.some((e) => "envelopeId" in e && e.envelopeId === id))!];
  const result = await verifyAuction(inputs, verifier, bidOpenerWithFileKeys(keys));
  assert.equal(result.ok, false);
  assert.equal(result.reserve?.status, "unresolved");
});

test("auction v5: a reserve that does not open to its commitment binds the organiser to the best bid", async () => {
  const organiser = await generateRecipientKeys();
  const witness = new Witness();
  const honest = await policy(witness, organiser, { sealed: 300_000 });
  const other = await prepareSealedReserve(honest, 290_000);
  // The commitment of one amount beside an envelope holding another: found out at the opening.
  const p: AuctionPolicyV5 = { ...honest, sealedReserve: { commitment: honest.sealedReserve!.commitment, envelope: other.sealedReserve.envelope } };
  const [a, b] = [generateKeyPair(), generateKeyPair()];
  const result = await verifyAuction(await run(p, witness, [[a, 312_000], [b, 309_500]]), verifier, bidOpenerAs(organiser.identity));
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.equal(result.reserve?.status, "invalid");
  assert.match(result.reserve?.reason ?? "", /commitment does not match/);
  assert.equal(result.reserveMet, undefined, "judged as no reserve");
  assert.equal(result.winner?.submitter, b.publicKey);
});

test("auction v5: malformed terms are refused", async () => {
  const organiser = await generateRecipientKeys();
  const witness = new Witness();
  const p = await policy(witness, organiser, { sealed: 340_000 });
  const organiserKey = generateKeyPair().publicKey;
  assert.throws(() => policyHash({ ...p, reserve: 340_000 }), MatteringError, "a public and a sealed reserve");
  assert.throws(() => policyHash({ ...p, recipients: [] }), MatteringError, "a sealed reserve with nobody to open it");
  assert.throws(() => policyHash({ ...p, sealedReserve: { commitment: "00", envelope: p.sealedReserve!.envelope } }), MatteringError, "not a commitment");
  assert.throws(() => policyHash({ ...p, acceptance: { organiser: organiserKey, untilRound: RELEASE, which: "best" } }), MatteringError, "acceptance must end after the release");
  assert.throws(() => policyHash({ ...p, acceptance: { organiser: organiserKey, untilRound: UNTIL, which: "first" as never } }), MatteringError, "an unknown choice");
  const [x, y] = [generateKeyPair().publicKey, generateKeyPair().publicKey].sort();
  assert.throws(() => policyHash({ ...p, follows: { policyHash: policyHash(p), bidders: [y!, x!] } }), MatteringError, "unsorted bidders");
  assert.throws(() => policyHash({ ...p, follows: { policyHash: policyHash(p), bidders: [] } }), MatteringError, "nobody invited");
  assert.doesNotThrow(() => policyHash({ ...p, acceptance: { organiser: organiserKey, untilRound: UNTIL, which: "any" }, follows: { policyHash: policyHash(p), bidders: [x!, y!] } }));
});

/** A tender nobody wins, with an acceptance window; returns what the organiser needs to accept. */
async function noWinner(which: "best" | "any") {
  const organiser = await generateRecipientKeys();
  const organiserKeys = generateKeyPair();
  const witness = new Witness();
  const p = await policy(witness, organiser, { sealed: 340_000, acceptance: { organiser: organiserKeys.publicKey, untilRound: UNTIL, which } });
  const [halden, brannock] = [generateKeyPair(), generateKeyPair()];
  const inputs = await run(p, witness, [[halden, 352_000], [brannock, 347_000]]);
  const first = await verifyAuction(inputs, verifier, bidOpenerAs(organiser.identity));
  assert.equal(first.reserveMet, false);
  assert.equal(first.winner, undefined);
  const window = acceptancePolicy(p, witness.size);
  const envelopes = new Map<string, Envelope>();
  const accept = async (bidder: KeyPair, keys = organiserKeys) => {
    const envelopeIdOf = first.bids.find((b) => b.submitter === bidder.publicKey)!.envelopeId;
    const statement = await prepareStatement(window, acceptanceText(p, envelopeIdOf), keys);
    witness.submit(statement.submission);
    envelopes.set(statement.submission.envelopeId, statement.envelope);
  };
  const close = (): StatementInputs => {
    const closing = witness.close(statementPolicyHash(window), beacon.info, beacon.release(UNTIL));
    return { policy: window, entries: witness.entries().slice(window.logFrom), prefix: witness.prefix(window.logFrom), closing, envelopes, release: beacon.release(UNTIL + 1) };
  };
  return { organiser, organiserKeys, witness, p, inputs, halden, brannock, accept, close };
}

test("auction v5: when no bid wins, the organiser may accept the best bid within the window", async () => {
  const t = await noWinner("best");
  await t.accept(t.brannock);
  await t.accept(t.halden); // a second acceptance does not count
  const result = await verifyAuction(t.inputs, verifier, bidOpenerAs(t.organiser.identity), { acceptance: t.close() });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.equal(result.acceptedAfterNoWinner, true);
  assert.deepEqual([result.winner?.submitter, result.winner?.amount], [t.brannock.publicKey, 347_000]);
  assert.equal(result.reserveMet, false, "the reserve was still not met: the record says so");
});

test("auction v5: only the bids the terms allow can be accepted", async () => {
  const best = await noWinner("best");
  await best.accept(best.halden);
  const refused = await verifyAuction(best.inputs, verifier, bidOpenerAs(best.organiser.identity), { acceptance: best.close() });
  assert.equal(refused.ok, true);
  assert.equal(refused.winner, undefined);
  assert.equal(refused.acceptance?.status, "invalid");
  assert.match(refused.acceptance?.reason ?? "", /only the best/);

  const any = await noWinner("any");
  await any.accept(any.halden);
  const accepted = await verifyAuction(any.inputs, verifier, bidOpenerAs(any.organiser.identity), { acceptance: any.close() });
  assert.deepEqual([accepted.winner?.submitter, accepted.winner?.amount], [any.halden.publicKey, 352_000]);
});

test("auction v5: an acceptance by anyone else, or after the window, counts for nothing", async () => {
  const t = await noWinner("best");
  await t.accept(t.brannock, generateKeyPair());
  const byStranger = await verifyAuction(t.inputs, verifier, bidOpenerAs(t.organiser.identity), { acceptance: t.close() });
  assert.equal(byStranger.acceptance?.status, "none");
  assert.equal(byStranger.winner, undefined);

  const late = await noWinner("best");
  const evidence = late.close();
  await assert.rejects(late.accept(late.brannock), /closed; the submission is late/, "the witness refuses it once the window has closed");
  const result = await verifyAuction(late.inputs, verifier, bidOpenerAs(late.organiser.identity), { acceptance: evidence });
  assert.equal(result.winner, undefined);

  // Evidence of some other statement policy is not an acceptance window for this auction.
  const forged = { ...evidence, policy: { ...evidence.policy, closeRound: UNTIL + 50, releaseRound: UNTIL + 51 } };
  const wrong = await verifyAuction(late.inputs, verifier, bidOpenerAs(late.organiser.identity), { acceptance: forged as StatementInputs });
  assert.equal(wrong.ok, false);
  assert.match(JSON.stringify(wrong.checks), /not this auction's acceptance policy/);
});

test("auction v5: best and final keeps or improves each invited bid, and nobody else may bid", async () => {
  const organiser = await generateRecipientKeys();
  const witness = new Witness();
  const [halden, brannock, sorrel] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const first = await policy(witness, organiser, { sealed: 340_000 });
  const firstResult: AuctionResult = await verifyAuction(await run(first, witness, [[halden, 352_000], [brannock, 347_000], [sorrel, 360_000]]), verifier, bidOpenerAs(organiser.identity));
  assert.equal(firstResult.reserveMet, false);

  const invited = [halden.publicKey, brannock.publicKey].sort();
  const second = await policy(witness, organiser, { auctionId: "larkfield-rise-phase-2-final", sealed: 345_000, follows: { policyHash: policyHash(first), bidders: invited } });
  const inputs = await run(second, witness, [[halden, 344_000], [sorrel, 330_000]]);
  const follows = { policy: first, result: firstResult };
  const result = await verifyAuction(inputs, verifier, bidOpenerAs(organiser.identity), { follows });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.equal(result.bids.find((b) => b.submitter === sorrel.publicKey)?.reason, "not invited to this follow-on auction");
  const carried = result.bids.find((b) => b.submitter === brannock.publicKey);
  assert.deepEqual([carried?.carried, carried?.amount], [true, 347_000], "Brannock did not bid again: its first bid stands");
  assert.deepEqual([result.winner?.submitter, result.winner?.amount, result.reserveMet], [halden.publicKey, 344_000, true]);

  // A bid worse than the bidder's own first bid is invalid, and its first bid stands instead.
  const third = await policy(witness, organiser, { auctionId: "larkfield-rise-phase-2-final-2", follows: { policyHash: policyHash(first), bidders: invited } });
  const worse = await verifyAuction(await run(third, witness, [[brannock, 349_000]]), verifier, bidOpenerAs(organiser.identity), { follows });
  const brannockBids = worse.bids.filter((b) => b.submitter === brannock.publicKey);
  assert.deepEqual(brannockBids.map((b) => [b.status, b.amount, b.carried ?? false]), [["invalid", 349_000, false], ["valid", 347_000, true]]);
  assert.equal(worse.winner?.amount, 347_000);

  // Without the auction it follows, a follow-on cannot be judged.
  const alone = await verifyAuction(inputs, verifier, bidOpenerAs(organiser.identity));
  assert.equal(alone.ok, false);
  assert.match(JSON.stringify(alone.checks), /followed-auction-supplied/);
});

test("auction v5: the agreement record of an accepted bid, and of a best-and-final round, checks against the evidence", async () => {
  const sheet: TermSheet = { format: TERM_SHEET_FORMAT, title: "Larkfield Rise phase 2: building materials" };
  const issuer = generateKeyPair();
  const details = (sessionId: string) => ({ sessionId, labels: { organiser: "Elmbrook Homes", winner: "Brannock & Vale" }, issuer: { key: issuer.publicKey, name: "test" } });

  // Accepted after no winner: agreed when the window's statements open, and only with the acceptance as evidence.
  const organiser = await generateRecipientKeys();
  const organiserKeys = generateKeyPair();
  const witness = new Witness();
  const p = await policy(witness, organiser, { sealed: 340_000, termSheet: termSheetHash(sheet), acceptance: { organiser: organiserKeys.publicKey, untilRound: UNTIL, which: "any" } });
  const [halden, brannock] = [generateKeyPair(), generateKeyPair()];
  const inputs = await run(p, witness, [[halden, 352_000], [brannock, 347_000]]);
  const first = await verifyAuction(inputs, verifier, bidOpenerAs(organiser.identity));
  const window = acceptancePolicy(p, witness.size);
  const statement = await prepareStatement(window, acceptanceText(p, first.bids.find((b) => b.submitter === brannock.publicKey)!.envelopeId), organiserKeys);
  witness.submit(statement.submission);
  const closing = witness.close(statementPolicyHash(window), beacon.info, beacon.release(UNTIL));
  const acceptance: StatementInputs = { policy: window, entries: witness.entries().slice(window.logFrom), prefix: witness.prefix(window.logFrom), closing, envelopes: new Map([[statement.submission.envelopeId, statement.envelope]]), release: beacon.release(UNTIL + 1) };
  await assert.rejects(auctionAgreement(inputs, sheet, bidOpenerAs(organiser.identity), verifier, details(p.auctionId)), /no winner/);
  const record = signAgreement(await auctionAgreement(inputs, sheet, bidOpenerAs(organiser.identity), verifier, details(p.auctionId), { acceptance }), issuer);
  assert.deepEqual([record.price.price, record.agreedAt.beaconRound, record.session.rounds.length], [347_000, UNTIL + 1, 1]);
  const fileKeys = await discloseBids(inputs, organiser.identity, verifier);
  const checked = await verifyAgreement(record, { verifier, evidence: { rounds: [inputs], fileKeys, acceptance } });
  assert.deepEqual([checked.ok, checked.level, checked.problem], [true, 3, undefined]);
  const without = await verifyAgreement(record, { verifier, evidence: { rounds: [inputs], fileKeys } });
  assert.equal(without.ok, false);
  assert.match(without.problem!, /^acceptance/);

  // Best and final: the record names both rounds, and is judged with the first.
  const w2 = new Witness();
  const firstPolicy = await policy(w2, organiser, { sealed: 340_000, termSheet: termSheetHash(sheet) });
  const firstInputs = await run(firstPolicy, w2, [[halden, 352_000], [brannock, 347_000]]);
  const firstResult = await verifyAuction(firstInputs, verifier, bidOpenerAs(organiser.identity));
  const second = await policy(w2, organiser, { sealed: 348_000, termSheet: termSheetHash(sheet), follows: { policyHash: policyHash(firstPolicy), bidders: [halden.publicKey, brannock.publicKey].sort() } });
  const secondInputs = await run(second, w2, [[halden, 351_000]]);
  const follows = { policy: firstPolicy, result: firstResult };
  const final = signAgreement(await auctionAgreement(secondInputs, sheet, bidOpenerAs(organiser.identity), verifier, details(second.auctionId), { follows }), issuer);
  assert.deepEqual([final.price.price, final.session.rounds, final.agreedAt.round], [347_000, [policyHash(firstPolicy), policyHash(second)], 2], "Brannock's first bid stands and wins");
  const keys = { ...(await discloseBids(firstInputs, organiser.identity, verifier)), ...(await discloseBids(secondInputs, organiser.identity, verifier)) };
  const finalChecked = await verifyAgreement(final, { verifier, evidence: { rounds: [firstInputs, secondInputs], fileKeys: keys } });
  assert.deepEqual([finalChecked.ok, finalChecked.level, finalChecked.problem], [true, 3, undefined]);
  const oneRound = await verifyAgreement(final, { verifier, evidence: { rounds: [secondInputs], fileKeys: keys } });
  assert.match(oneRound.problem!, /^rounds/);
});

test("auction v5: the witness service takes the new format", async () => {
  const clock = new TestClock(beacon, 10);
  const service = await WitnessService.open({ store: memoryStore(), source: clock.source(), origin: "v5.example/log" });
  const organiser = await generateRecipientKeys();
  const terms = { beacon: beacon.info, closeRound: 100, releaseRound: 110, witness: service.publicKey, origin: service.origin, logFrom: service.size, cosigners: [], cosignerThreshold: 0 };
  const base: AuctionPolicyV5 = { format: AUCTION_POLICY_FORMAT_V5, auctionId: "svc-v5", unit: "GBP", ...terms, minBid: 250_000, maxBid: 400_000, rule: "lowest-bid", recipients: [organiser.recipient], tieBreak: "release-round-signature" };
  const p: AuctionPolicyV5 = { ...base, sealedReserve: (await prepareSealedReserve(base, 340_000)).sealedReserve };
  const { policyHash: hash } = await service.registerPolicy(p);
  for (const amount of [312_000, 309_500]) {
    const bid = await prepareBidTo(p, amount, generateKeyPair());
    await service.submit(bid.submission, bid.envelope);
  }
  clock.advanceTo(100);
  await service.tick();
  clock.advanceTo(110);
  await service.tick();
  const evidence = (await service.evidence(hash)) as unknown as AuctionInputs;
  const result = await verifyAuction(evidence, verifier, bidOpenerAs(organiser.identity));
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.deepEqual([result.winner?.amount, result.reserveMet], [309_500, true]);
});
