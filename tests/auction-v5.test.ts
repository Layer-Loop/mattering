/**
 * Auction policy version 5: a reserve sealed to the organiser, acceptance of a
 * bid when no bid wins, and best-and-final auctions that follow another.
 * Offline, against a test beacon.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUCTION_POLICY_FORMAT_V5,
  COSIGNATURE_ED25519,
  MatteringError,
  Witness,
  acceptancePolicy,
  acceptanceText,
  cosign,
  formatVkey,
  generateKeyPair,
  parseNote,
  policyHash,
  prepareStatement,
  statementPolicyHash,
  verifyAuction,
  type AcceptanceProof,
  type AuctionInputs,
  type AuctionPolicyV5,
  type AuctionResult,
  type Envelope,
  type KeyPair,
  type StatementPolicy,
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
// The test beacon's round r is at UNIX second r, so a cosignature at second t is seen by round t.
const cosigner = { name: "cosigner.example", keys: generateKeyPair() };
const COSIGNER = formatVkey({ name: cosigner.name, type: COSIGNATURE_ED25519, publicKey: cosigner.keys.publicKey });
const withCosigner = { cosigners: [COSIGNER], cosignerThreshold: 1 };

/** The witness's checkpoint of its log at `size`, cosigned at UNIX second `at`. */
function cosigned(witness: Witness, size: number, at: number): string {
  const note = witness.logCheckpoint(size);
  return note + cosign(parseNote(note).text, cosigner.name, cosigner.keys.secretKey, at);
}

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
  const witnessed = p.cosignerThreshold > 0 ? { witnessed: { checkpoint: cosigned(witness, closing.size, CLOSE + 1), proof: [] } } : {};
  return { policy: p, entries: witness.entries().slice(p.logFrom), ...prefix, closing, ...witnessed, envelopes, release: beacon.release(RELEASE) };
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

/**
 * A tender with an acceptance window, cosigned by one cosigner: nobody wins
 * unless `reserve` is set high enough. Returns what the organiser needs to
 * accept, and to prove it.
 */
async function tender(which: "best" | "any", over: { confirm?: true; reserve?: number; termSheet?: string } = {}) {
  const organiser = await generateRecipientKeys();
  const organiserKeys = generateKeyPair();
  const witness = new Witness();
  const acceptance = { organiser: organiserKeys.publicKey, untilRound: UNTIL, which, ...(over.confirm ? { confirm: true as const } : {}) };
  const p = await policy(witness, organiser, { sealed: over.reserve ?? 340_000, ...withCosigner, acceptance, ...(over.termSheet ? { termSheet: over.termSheet } : {}) });
  const [halden, brannock] = [generateKeyPair(), generateKeyPair()];
  const inputs = await run(p, witness, [[halden, 352_000], [brannock, 347_000]]);
  const first = await verifyAuction(inputs, verifier, bidOpenerAs(organiser.identity));
  assert.equal(first.ok, true, JSON.stringify(first.checks));
  const idOf = (bidder: KeyPair) => first.bids.find((b) => b.submitter === bidder.publicKey)!.envelopeId;
  const windows = new Map<string, StatementPolicy>();
  // Accepting a bid is any entry under that bid's acceptance policy, signed with the organiser's acceptance key.
  const accept = async (bidder: KeyPair, keys = organiserKeys) => {
    const window = acceptancePolicy(p, idOf(bidder), witness.size);
    windows.set(statementPolicyHash(window), window);
    witness.submit((await prepareStatement(window, acceptanceText(p, idOf(bidder)), keys)).submission);
  };
  /** The log since the auction closed, and a checkpoint of it cosigned at `at`. */
  const proof = (at = UNTIL - 10): AcceptanceProof => {
    const after = witness.entries().slice(inputs.closing.size);
    const mine = after.find((e) => "submitter" in e && e.submitter === organiserKeys.publicKey) as { policyHash: string } | undefined;
    const policyOf = (mine && windows.get(mine.policyHash)) ?? acceptancePolicy(p, idOf(brannock), inputs.closing.size);
    return { policy: policyOf, entries: after, checkpoint: cosigned(witness, witness.size, at) };
  };
  return { organiser, organiserKeys, witness, p, inputs, first, halden, brannock, accept, proof };
}

test("auction v5: when no bid wins, the organiser may accept the best bid, proven as soon as the log is cosigned", async () => {
  const t = await tender("best");
  assert.deepEqual([t.first.reserveMet, t.first.winner], [false, undefined]);
  await t.accept(t.brannock);
  await t.accept(t.halden); // a second acceptance does not count
  const result = await verifyAuction(t.inputs, verifier, bidOpenerAs(t.organiser.identity), { acceptance: t.proof(550) });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.equal(result.acceptedAfterNoWinner, true);
  assert.deepEqual([result.winner?.submitter, result.winner?.amount], [t.brannock.publicKey, 347_000]);
  assert.equal(result.reserveMet, false, "the reserve was still not met: the record says so");
  assert.equal(result.acceptance?.round, 550, "proven by the round the cosigner saw it, long before the window closes");
});

test("auction v5: only the bids the terms allow can be accepted", async () => {
  const best = await tender("best");
  await best.accept(best.halden);
  const refused = await verifyAuction(best.inputs, verifier, bidOpenerAs(best.organiser.identity), { acceptance: best.proof() });
  assert.equal(refused.ok, true);
  assert.equal(refused.winner, undefined);
  assert.equal(refused.acceptance?.status, "invalid");
  assert.match(refused.acceptance?.reason ?? "", /only the best/);

  const any = await tender("any");
  await any.accept(any.halden);
  const accepted = await verifyAuction(any.inputs, verifier, bidOpenerAs(any.organiser.identity), { acceptance: any.proof() });
  assert.deepEqual([accepted.winner?.submitter, accepted.winner?.amount], [any.halden.publicKey, 352_000]);
});

test("auction v5: an acceptance by anyone else, cosigned too late, or on a forged log, counts for nothing", async () => {
  const t = await tender("best");
  await t.accept(t.brannock, generateKeyPair());
  const byStranger = await verifyAuction(t.inputs, verifier, bidOpenerAs(t.organiser.identity), { acceptance: t.proof() });
  assert.equal(byStranger.acceptance?.status, "none");
  assert.equal(byStranger.winner, undefined);

  const late = await tender("best");
  await late.accept(late.brannock);
  const tooLate = await verifyAuction(late.inputs, verifier, bidOpenerAs(late.organiser.identity), { acceptance: late.proof(UNTIL) });
  assert.equal(tooLate.ok, false);
  assert.match(JSON.stringify(tooLate.checks), /0 cosignature\(s\) before the window closed/);

  // A log with another acceptance in place of the one logged is not the log the checkpoint signs.
  const proof = late.proof();
  const halden = acceptancePolicy(late.p, late.first.bids.find((x) => x.submitter === late.halden.publicKey)!.envelopeId, late.inputs.closing.size);
  const swapped = (await prepareStatement(halden, "accepted", late.organiserKeys)).submission;
  const forged = { ...proof, policy: halden, entries: [swapped] };
  const wrong = await verifyAuction(late.inputs, verifier, bidOpenerAs(late.organiser.identity), { acceptance: forged });
  assert.equal(wrong.ok, false);
  assert.match(JSON.stringify(wrong.checks), /not the one the checkpoint signs/);

  // The organiser's first entry must be under an acceptance policy of this auction.
  const other = await tender("best");
  const stray = await prepareStatement({ ...acceptancePolicy(other.p, other.first.bids[0]!.envelopeId, other.witness.size), topic: "something else" }, "hello", other.organiserKeys);
  other.witness.submit(stray.submission);
  await other.accept(other.brannock);
  const p2 = other.proof();
  const strayFirst = await verifyAuction(other.inputs, verifier, bidOpenerAs(other.organiser.identity), { acceptance: { ...p2, policy: { ...p2.policy, topic: "something else" } } });
  assert.equal(strayFirst.acceptance?.status, "invalid");
  assert.equal(strayFirst.winner, undefined);
});

test("auction v5: with confirm, a winning bid is final only once the organiser accepts it", async () => {
  const t = await tender("best", { confirm: true, reserve: 350_000 });
  assert.deepEqual([t.first.reserveMet, t.first.winner, t.first.provisional?.submitter], [true, undefined, t.brannock.publicKey], "awarded subject to confirmation");
  await t.accept(t.brannock);
  const confirmed = await verifyAuction(t.inputs, verifier, bidOpenerAs(t.organiser.identity), { acceptance: t.proof(530) });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed.checks));
  assert.deepEqual([confirmed.confirmed, confirmed.winner?.submitter, confirmed.acceptance?.round], [true, t.brannock.publicKey, 530]);

  // Accepting another bid does not confirm the winner; the award lapses.
  const other = await tender("any", { confirm: true, reserve: 350_000 });
  await other.accept(other.halden);
  const lapsed = await verifyAuction(other.inputs, verifier, bidOpenerAs(other.organiser.identity), { acceptance: other.proof() });
  assert.deepEqual([lapsed.ok, lapsed.winner, lapsed.confirmed, lapsed.acceptance?.status], [true, undefined, undefined, "invalid"]);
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

  // Accepted after no winner: agreed by the round the acceptance was cosigned, and only with its proof as evidence.
  const t = await tender("any", { termSheet: termSheetHash(sheet) });
  const organiser = t.organiser;
  const [halden, brannock] = [t.halden, t.brannock];
  await t.accept(brannock);
  const acceptance = t.proof(560);
  const inputs = t.inputs;
  await assert.rejects(auctionAgreement(inputs, sheet, bidOpenerAs(organiser.identity), verifier, details(t.p.auctionId)), /no winner/);
  const record = signAgreement(await auctionAgreement(inputs, sheet, bidOpenerAs(organiser.identity), verifier, details(t.p.auctionId), { acceptance }), issuer);
  assert.deepEqual([record.price.price, record.agreedAt.beaconRound, record.session.rounds.length], [347_000, 560, 1]);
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

test("auction v5: the witness service serves the log since a close, with a checkpoint, as an acceptance proof", async () => {
  const clock = new TestClock(beacon, 10);
  const service = await WitnessService.open({ store: memoryStore(), source: clock.source(), origin: "confirm.example/log" });
  const organiser = await generateRecipientKeys();
  const organiserKeys = generateKeyPair();
  const terms = { beacon: beacon.info, closeRound: 100, releaseRound: 110, witness: service.publicKey, origin: service.origin, logFrom: service.size, cosigners: [], cosignerThreshold: 0 };
  const p: AuctionPolicyV5 = { format: AUCTION_POLICY_FORMAT_V5, auctionId: "svc-confirm", unit: "GBP", ...terms, minBid: 250_000, maxBid: 400_000, rule: "lowest-bid", recipients: [organiser.recipient], tieBreak: "release-round-signature", acceptance: { organiser: organiserKeys.publicKey, untilRound: 200, which: "best", confirm: true } };
  const { policyHash: hash } = await service.registerPolicy(p);
  const bid = await prepareBidTo(p, 309_500, generateKeyPair());
  await service.submit(bid.submission, bid.envelope);
  clock.advanceTo(100);
  await service.tick();
  clock.advanceTo(110);
  await service.tick();
  const evidence = (await service.evidence(hash)) as unknown as AuctionInputs;
  const provisional = await verifyAuction(evidence, verifier, bidOpenerAs(organiser.identity));
  assert.deepEqual([provisional.winner, provisional.provisional?.amount], [undefined, 309_500]);

  const window = acceptancePolicy(p, bid.submission.envelopeId, service.size);
  await service.registerPolicy(window);
  const statement = await prepareStatement(window, acceptanceText(p, bid.submission.envelopeId), organiserKeys);
  await service.submit(statement.submission, statement.envelope);
  const acceptance: AcceptanceProof = { policy: window, ...(await service.witnessedLog(evidence.closing.size, [])) };
  assert.equal(acceptance.entries.length, 1);
  const confirmed = await verifyAuction(evidence, verifier, bidOpenerAs(organiser.identity), { acceptance });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed.checks));
  assert.deepEqual([confirmed.confirmed, confirmed.winner?.amount, confirmed.acceptance?.round], [true, 309_500, 110], "with no cosigners, proven at the release");
  await assert.rejects(service.witnessedLog(service.size + 1, []), /a size the log has reached/);
});
