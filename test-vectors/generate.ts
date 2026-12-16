/**
 * Writes the test vectors in this folder. Run it only when a format changes:
 *
 *   npm run vectors                       all of them
 *   npm run vectors -- auction-v4.json    only the files named, leaving the rest as recorded
 *
 * Most vectors are deterministic: canonical JSON, hashes, commitments,
 * signatures, Merkle proofs and signed notes come out the same every time.
 * Sealing is not: tlock and age encryption are randomised by design, so the
 * envelopes, auctions and negotiations here are recorded once, with what
 * opening and verifying them must give. `tests/vectors.test.ts` checks every
 * file against the library, so a vector cannot drift from the code.
 *
 * Fetches two real drand quicknet rounds from a public relay, so it needs
 * internet access.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";
import {
  adjustedPrice,
  attachmentDigest,
  lowestAdjustedPrice,
  termSheetHash,
  type TermSheet,
  mandateProblem,
  parseOrganisationDocument,
  keysFromTxt,
  BLINDING_GENERATOR_HEX,
  COSIGNATURE_ED25519,
  Cosigner,
  NEGOTIATION_POLICY_FORMAT,
  POLICY_FORMAT,
  AUCTION_POLICY_FORMAT,
  QUICKNET,
  SIGNATURE_ED25519,
  canonicalBytes,
  checkpointText,
  commit,
  consistencyProof,
  cosign,
  envelopeId,
  firstRoundAtOrAfter,
  formatVkey,
  generateKeyPair,
  hashCanonical,
  inclusionProof,
  issueMandate,
  leafHash,
  merkleRoot,
  policyHash,
  prepareBid,
  scheduleClock,
  seal,
  signNote,
  timeOfRound,
  verifyAuction,
  type AuctionInputs,
  type AuctionPolicy,
  type SealedAuctionPolicy,
  type NegotiationPolicy,
} from "@mattering/core";
import { acceptAgreement, agreementBody, agreementHash, negotiationAgreement, signAgreement } from "@mattering/core/agreement";
import { fetchRelease } from "@mattering/core/drand-http";
import { discloseStep, negotiationPolicyHash, prepareOffer, verifyNegotiationStep, withFileKeys, type StepInputs } from "@mattering/core/negotiation";
import { bidOpenerAs, bidOpenerWithFileKeys, discloseBids, fileKeyOf, generateRecipientKeys, prepareBidTo, prepareSealedReserve, sealTo } from "@mattering/core/recipients";
import { AUCTION_POLICY_FORMAT_V5, acceptancePolicy, acceptanceText, prepareStatement, type AcceptanceProof, type AuctionPolicyV5 } from "@mattering/core";
import { TestBeacon, TestClock } from "@mattering/core/testing";
import { WitnessService, memoryStore } from "@mattering/witness";

const here = dirname(fileURLToPath(import.meta.url));
const hex = (b: Uint8Array): string => bytesToHex(b);
const text = (s: string): string => hex(utf8ToBytes(s));
/** A fixed secret key, so the same name gives the same key in every run. */
const secret = (name: string): string => hex(sha256(utf8ToBytes(`mattering test vector key: ${name}`)));
/** Files named on the command line, if any: only these are written, so recorded vectors elsewhere stay as published. */
const only = process.argv.slice(2);
const write = (name: string, description: string, vectors: unknown): void => {
  if (only.length > 0 && !only.includes(name)) return;
  writeFileSync(join(here, name), JSON.stringify({ description, vectors }, null, 2) + "\n");
  console.log(`wrote ${name}`);
};

// A test beacon with a published secret. Whoever holds it can open anything sealed to it: test only.
const beacon = new TestBeacon(secret("test beacon").slice(0, 62) + "01");
const testVerifier = { acceptedBeacons: [beacon.info] };

// --- beacon -------------------------------------------------------------------------
// Two real, past drand quicknet rounds: the time lock against the real network.
const quicknetRounds = [1_000_000, 1_000_001];
const quicknet = await Promise.all(quicknetRounds.map((r) => fetchRelease(QUICKNET, r)));
write("beacon.json", "Beacons and their releases. A release verifies against the beacon's public key; quicknet's are real, the test beacon's secret is published for testing only.", {
  quicknet: { info: QUICKNET, releases: quicknet },
  testBeacon: { secret: beacon.secretHex, info: beacon.info, releases: [42, 43, 100].map((r) => beacon.release(r)) },
  invalid: [
    { why: "round 1,000,000's signature presented as round 1,000,001's", beacon: "quicknet", release: { round: 1_000_001, signature: quicknet[0]!.signature } },
    { why: "one byte of the signature changed", beacon: "quicknet", release: { round: 1_000_000, signature: quicknet[0]!.signature.slice(0, -2) + (quicknet[0]!.signature.endsWith("00") ? "01" : "00") } },
  ],
  schedule: [0, 1_692_803_367, 1_692_803_370, 1_800_000_000].map((t) => ({ unixSeconds: t, firstRoundAtOrAfter: firstRoundAtOrAfter(QUICKNET, t), timeOfThatRound: timeOfRound(QUICKNET, firstRoundAtOrAfter(QUICKNET, t)) })),
});

// --- canonical JSON and labelled hashes ---------------------------------------------
const canonicalCases: unknown[] = [
  { b: 2, a: 1 },
  { nested: { z: [3, 2, 1], a: "x" }, empty: {}, list: [] },
  { unicode: "£10,000 · café · 😀", escape: "quote \" backslash \\ newline \n" },
  { numbers: [0, -1, 9007199254740991, 123456789012], truth: [true, false] },
];
// Mattering accepts only plain JSON with safe integers: no null, no fractions, no integers past 2^53 - 1.
const rejected = [{ why: "null", value: { a: null } }, { why: "a fraction", value: { a: 1.5 } }, { why: "an integer past 2^53 - 1", value: { a: 9007199254740992 } }];
write("canonical.json", "RFC 8785 canonical JSON of plain values with safe integers only, and Mattering's labelled hash: SHA-256 over the label's UTF-8 bytes, a zero byte, then the canonical JSON's UTF-8 bytes. The rejected values must be refused.", {
  accepted: canonicalCases.map((value) => ({
    value,
    canonical: new TextDecoder().decode(canonicalBytes(value)),
    hashes: Object.fromEntries(["mattering/auction-policy/v1", "mattering/submission/v1"].map((label) => [label, hex(hashCanonical(label, value))])),
  })),
  rejected,
});

// --- commitments ------------------------------------------------------------------------
const blindings = [1, 2, 3].map((i) => {
  // A valid scalar: a fixed hash, big-endian, with its top four bits cleared so it is below the group order.
  const b = sha256(utf8ToBytes(`mattering test vector blinding ${i}`));
  b[0] = b[0]! & 0x0f;
  return hex(b);
});
write("commitment.json", "Pedersen commitments on Ristretto255: amount·G + blinding·H, where G is the Ristretto255 base point and H the blinding generator below. A blinding is a non-zero scalar below the group order, as 32 bytes of big-endian hex.", {
  blindingGenerator: BLINDING_GENERATOR_HEX,
  commitments: [
    { amount: 0, blinding: blindings[0], commitment: commit(0, blindings[0]!) },
    { amount: 4200, blinding: blindings[1], commitment: commit(4200, blindings[1]!) },
    { amount: 976_000, blinding: blindings[2], commitment: commit(976_000, blindings[2]!) },
  ],
  notOpening: [{ why: "the amount is one more", commitment: commit(4200, blindings[1]!), amount: 4201, blinding: blindings[1] }],
});

// --- Merkle trees -------------------------------------------------------------------------
const leaves = Array.from({ length: 7 }, (_, i) => text(`leaf ${i}`));
const leafHashes = leaves.map((l) => leafHash(hexToBytes(l)));
write("merkle.json", "RFC 6962 Merkle trees: leaf hashes, the root of every prefix, inclusion proofs and consistency proofs. Leaves are given as hex bytes.", {
  leaves,
  leafHashes: leafHashes.map(hex),
  roots: Array.from({ length: leaves.length + 1 }, (_, n) => ({ size: n, root: hex(merkleRoot(leafHashes.slice(0, n))) })),
  inclusion: [[0, 1], [2, 5], [6, 7], [3, 7]].map(([index, size]) => ({ index, size, proof: inclusionProof(leafHashes.slice(0, size), index!).map(hex) })),
  consistency: [[1, 2], [3, 7], [4, 7], [6, 7]].map(([oldSize, newSize]) => ({ oldSize, newSize, proof: consistencyProof(leafHashes.slice(0, newSize), oldSize!).map(hex) })),
});

// --- signed notes, checkpoints and cosignatures ------------------------------------------
const logKey = generateKeyPair(secret("log"));
const cosignerKey = generateKeyPair(secret("cosigner"));
const origin = "example.com/vector-log";
const cpText = checkpointText(origin, 7, hex(merkleRoot(leafHashes)));
const signed = signNote(cpText, origin, logKey.secretKey);
const cosigned = cosign(cpText, "cosigner.example", cosignerKey.secretKey, 1_800_000_000);
write("note.json", "C2SP signed notes: verifier keys, a checkpoint signed by its log (Ed25519, type 0x01), and a timestamped cosignature (type 0x04). Ed25519 is deterministic, so the signatures are exact.", {
  log: { secretKey: logKey.secretKey, publicKey: logKey.publicKey, vkey: formatVkey({ name: origin, type: SIGNATURE_ED25519, publicKey: logKey.publicKey }) },
  cosigner: { secretKey: cosignerKey.secretKey, publicKey: cosignerKey.publicKey, vkey: formatVkey({ name: "cosigner.example", type: COSIGNATURE_ED25519, publicKey: cosignerKey.publicKey }) },
  checkpointText: cpText,
  logSignatureLine: signed,
  cosignature: { timestamp: 1_800_000_000, signatureLine: cosigned },
  // The whole note: the text, a blank line, then one signature line each.
  note: `${cpText}\n${signed}${cosigned}`,
});

// --- envelopes ------------------------------------------------------------------------------
const payload = utf8ToBytes("Bid: £4,200 for lot 7. Sealed for the Mattering test vectors.\n");
const sealedTest = await seal({ payload, round: 42, beacon: beacon.info, context: { purpose: "test vector", lot: "7" } });
const sealedQuicknet = await seal({ payload, round: quicknetRounds[0]!, context: { purpose: "test vector, real drand quicknet" } });
const tampered = structuredClone(sealedTest);
tampered.context = { ...tampered.context, lot: "8" };
write("envelope.json", "Version 1 envelopes (mattering.envelope/1). Each opens to the payload with its round's release, and fails with any other round's. Encryption is randomised, so these were sealed once and recorded.", {
  payload: hex(payload),
  envelopes: [
    { name: "test beacon, round 42", beacon: "testBeacon", envelope: sealedTest, envelopeId: envelopeId(sealedTest), opensWith: beacon.release(42), payload: hex(payload), doesNotOpenWith: beacon.release(43) },
    { name: "real drand quicknet, round 1,000,000", beacon: "quicknet", envelope: sealedQuicknet, envelopeId: envelopeId(sealedQuicknet), opensWith: quicknet[0], payload: hex(payload), doesNotOpenWith: quicknet[1] },
  ],
  invalid: [{ why: "the context was changed after sealing; the header no longer matches what was sealed", beacon: "testBeacon", envelope: tampered, release: beacon.release(42) }],
});

// --- version 2: sealed to recipients ----------------------------------------------------------
const alice = await generateRecipientKeys();
const bob = await generateRecipientKeys();
const stranger = await generateRecipientKeys();
const toBoth = await sealTo({ payload, round: 42, beacon: beacon.info, recipients: [alice.recipient, bob.recipient], context: { purpose: "test vector, to recipients" } });
write("recipients.json", "Version 2 envelopes (mattering.envelope/2): locked to a round and to age X25519 recipients. A recipient opens it with the round's release and its identity; its file key lets anyone else open that one envelope. A stranger cannot.", {
  identities: { alice, bob, stranger },
  envelope: toBoth,
  envelopeId: envelopeId(toBoth),
  release: beacon.release(42),
  payload: hex(payload),
  fileKey: await fileKeyOf(toBoth, beacon.release(42), alice.identity, testVerifier),
});

// --- a witnessed, cosigned auction ---------------------------------------------------------------
async function witnessWorld(name: string) {
  const clock = new TestClock(beacon, 10);
  const cosigner = new Cosigner({ name: `${name}-cosigner.example`, logs: [], clock: scheduleClock(clock.source()), secretKey: secret(`${name} cosigner`) });
  const service = await WitnessService.open({
    store: memoryStore(),
    source: clock.source(),
    origin: `${name}.example/log`,
    secretKey: secret(`${name} witness`),
    now: () => clock.now * 1000,
    cosign: async (_vkey, body) => {
      const reply = await cosigner.addCheckpoint(body);
      return { status: reply.status, body: reply.body };
    },
  });
  cosigner.addLog(service.vkey);
  return { clock, cosigner, service };
}

{
  const { clock, cosigner, service } = await witnessWorld("auction");
  const policy: AuctionPolicy = { format: POLICY_FORMAT, auctionId: "test-vector-lot-7", beacon: beacon.info, closeRound: 100, releaseRound: 110, witness: service.publicKey, origin: service.origin, logFrom: 0, cosigners: [cosigner.vkey], cosignerThreshold: 1, minBid: 100, maxBid: 10_000, rule: "highest-bid", tieBreak: "release-round-signature" };
  await service.registerPolicy(policy);
  const bidders = ["a", "b", "c"].map((n) => generateKeyPair(secret(`bidder ${n}`)));
  for (const [i, amount] of [4200, 5100, 3900].entries()) {
    const bid = await prepareBid(policy, amount, bidders[i]!);
    await service.submit(bid.submission, bid.envelope);
  }
  clock.advanceTo(100);
  await service.tick();
  clock.advanceTo(110);
  await service.tick();
  const evidence = (await service.evidence(policyHash(policy))) as unknown as AuctionInputs;
  const result = await verifyAuction(evidence, testVerifier);
  if (!result.ok) throw new Error(`the auction vector does not verify: ${JSON.stringify(result.checks)}`);
  write("auction.json", "A sealed-bid auction on a witness log with one cosigner, closed at round 100 and released at round 110 of the test beacon. Verifying the evidence must give the result below. The bid amounts exist only inside the envelopes and the commitments.", {
    beacon: "testBeacon",
    policyHash: policyHash(policy),
    evidence,
    expected: { ok: true, winner: { submitter: result.winner!.submitter, amount: result.winner!.amount }, bids: result.bids.map((b) => ({ submitter: b.submitter, amount: b.amount, status: b.status })), checks: result.checks.map((c) => c.name) },
    tampered: { why: "a bid's entry is removed from the log after the close", failingCheck: "log-matches-closing-checkpoint" },
  });
}

// --- an auction whose bids are sealed to the organiser (policy version 4) ---------------------------
{
  const { clock, cosigner, service } = await witnessWorld("funding");
  const organiser = await generateRecipientKeys();
  const policy: SealedAuctionPolicy = { format: AUCTION_POLICY_FORMAT, auctionId: "test-vector-INV-88213-funding", unit: "bps", beacon: beacon.info, closeRound: 100, releaseRound: 110, witness: service.publicKey, origin: service.origin, logFrom: 0, cosigners: [cosigner.vkey], cosignerThreshold: 1, minBid: 50, maxBid: 1500, rule: "lowest-bid", reserve: 900, recipients: [organiser.recipient], tieBreak: "release-round-signature" };
  await service.registerPolicy(policy);
  const funders = ["a", "b", "c"].map((n) => generateKeyPair(secret(`funder ${n}`)));
  for (const [i, amount] of [720, 640, 910].entries()) {
    const bid = await prepareBidTo(policy, amount, funders[i]!);
    await service.submit(bid.submission, bid.envelope);
  }
  clock.advanceTo(100);
  await service.tick();
  clock.advanceTo(110);
  await service.tick();
  const evidence = (await service.evidence(policyHash(policy))) as unknown as AuctionInputs;
  const result = await verifyAuction(evidence, testVerifier, bidOpenerAs(organiser.identity));
  if (!result.ok) throw new Error(`the funding auction vector does not verify: ${JSON.stringify(result.checks)}`);
  const fileKeys = await discloseBids(evidence, organiser.identity, testVerifier);
  const outsider = await verifyAuction(evidence, testVerifier);
  const disclosed = await verifyAuction(evidence, testVerifier, bidOpenerWithFileKeys(fileKeys));
  if (JSON.stringify(disclosed.winner) !== JSON.stringify(result.winner)) throw new Error("disclosure gives a different winner");
  write("auction-v4.json", "A funding auction under policy version 4: the lowest bid wins, with a public reserve of 900 bps, and every bid sealed to the organiser alone. The organiser's identity, or the file keys it discloses, open the bids and must give the result below; with neither, every bid is unresolved though the evidence itself checks out. Bid 910 does not meet the reserve but is still valid; the winner is the lowest bid, 640.", {
    beacon: "testBeacon",
    policyHash: policyHash(policy),
    organiser,
    evidence,
    fileKeys,
    expected: {
      ok: true,
      reserveMet: result.reserveMet,
      winner: { submitter: result.winner!.submitter, amount: result.winner!.amount },
      bids: result.bids.map((b) => ({ submitter: b.submitter, amount: b.amount, status: b.status })),
      checks: result.checks.map((c) => c.name),
      withoutKeys: { ok: outsider.ok, bids: outsider.bids.map((b) => b.status) },
    },
  });
}

// --- a tender with a sealed reserve that no bid meets, and an acceptance (policy version 5) ------
{
  const { clock, cosigner, service } = await witnessWorld("tender");
  const organiser = await generateRecipientKeys();
  const organiserKey = generateKeyPair(secret("tender organiser"));
  const terms: AuctionPolicyV5 = { format: AUCTION_POLICY_FORMAT_V5, auctionId: "test-vector-larkfield-rise-phase-2", unit: "GBP", beacon: beacon.info, closeRound: 100, releaseRound: 110, witness: service.publicKey, origin: service.origin, logFrom: 0, cosigners: [cosigner.vkey], cosignerThreshold: 1, minBid: 250_000, maxBid: 400_000, rule: "lowest-bid", recipients: [organiser.recipient], tieBreak: "release-round-signature", acceptance: { organiser: organiserKey.publicKey, untilRound: 200, which: "best" } };
  const { sealedReserve, blinding: reserveBlinding } = await prepareSealedReserve(terms, 340_000);
  const policy: AuctionPolicyV5 = { ...terms, sealedReserve };
  await service.registerPolicy(policy);
  const merchants = ["halden", "brannock"].map((n) => generateKeyPair(secret(`merchant ${n}`)));
  for (const [i, amount] of [352_000, 347_000].entries()) {
    const bid = await prepareBidTo(policy, amount, merchants[i]!);
    await service.submit(bid.submission, bid.envelope);
  }
  clock.advanceTo(100);
  await service.tick();
  clock.advanceTo(110);
  await service.tick();
  const evidence = (await service.evidence(policyHash(policy))) as unknown as AuctionInputs;
  const noWinner = await verifyAuction(evidence, testVerifier, bidOpenerAs(organiser.identity));
  if (!noWinner.ok || noWinner.reserveMet !== false) throw new Error(`the tender vector should have no winner: ${JSON.stringify(noWinner.checks)}`);
  // The organiser accepts the best bid in the window the terms gave: an entry under that bid's acceptance
  // policy. The log is cosigned at once, which proves the acceptance without waiting for the window to close.
  const best = noWinner.bids.find((b) => b.submitter === merchants[1]!.publicKey)!;
  const window = acceptancePolicy(policy, best.envelopeId, service.size);
  await service.registerPolicy(window);
  const statement = await prepareStatement(window, acceptanceText(policy, best.envelopeId), organiserKey);
  await service.submit(statement.submission, statement.envelope);
  clock.advanceTo(150);
  const acceptance: AcceptanceProof = { policy: window, ...(await service.witnessedLog(evidence.closing.size, [cosigner.vkey])) };
  const result = await verifyAuction(evidence, testVerifier, bidOpenerAs(organiser.identity), { acceptance });
  if (!result.ok || !result.acceptedAfterNoWinner) throw new Error(`the acceptance vector does not verify: ${JSON.stringify(result.checks)}`);
  const fileKeys = await discloseBids(evidence, organiser.identity, testVerifier);
  write("auction-v5.json", "A tender under policy version 5: the lowest bid wins, the reserve of 340,000 GBP is sealed to the organiser (a commitment and an envelope in the policy), and the organiser may accept the best bid until round 200 if no bid wins. Both bids are above the reserve, so there is no winner; the organiser then accepts the best bid, 347,000, with an entry in the log under that bid's acceptance policy, derived from the auction and the bid. The acceptance proof is the log after the auction's close, up to a checkpoint the cosigner cosigned at round 150. With the organiser's identity or its file keys, and the acceptance proof, the result is the accepted bid, proven by round 150; without the proof, no winner; without keys, the reserve and the bids are unresolved.", {
    beacon: "testBeacon",
    policyHash: policyHash(policy),
    organiser,
    reserveOpening: { amount: 340_000, blinding: reserveBlinding },
    evidence,
    acceptance,
    fileKeys,
    expected: {
      ok: true,
      reserve: result.reserve,
      reserveMet: result.reserveMet,
      acceptance: result.acceptance,
      acceptedAfterNoWinner: true,
      winner: { submitter: result.winner!.submitter, amount: result.winner!.amount },
      bids: result.bids.map((b) => ({ submitter: b.submitter, amount: b.amount, status: b.status })),
      checks: result.checks.map((c) => c.name),
      withoutAcceptance: { winner: null, reserveMet: noWinner.reserveMet },
    },
  });
}

// --- a negotiation step under mandates ------------------------------------------------------------
{
  const { clock, cosigner, service } = await witnessWorld("negotiation");
  const buyerOrg = generateKeyPair(secret("buyer organisation"));
  const sellerOrg = generateKeyPair(secret("seller organisation"));
  const buyer = { signer: generateKeyPair(secret("buyer agent")), box: alice };
  const seller = { signer: generateKeyPair(secret("seller agent")), box: bob };
  const buyerMandate = issueMandate(buyerOrg, { organisationName: "Acme Treasury Ltd", agent: buyer.signer.publicKey, side: "buyer", unit: "GBP", limit: 9_750, expires: 4_000_000_000 });
  const sellerMandate = issueMandate(sellerOrg, { organisationName: "Bolt Ltd", agent: seller.signer.publicKey, side: "seller", unit: "GBP", limit: 9_600, expires: 4_000_000_000 });
  const policy: NegotiationPolicy = {
    format: NEGOTIATION_POLICY_FORMAT,
    negotiationId: "test-vector-INV-2041",
    step: 1,
    previous: "",
    item: "Pay invoice INV-2041 (£10,000) 60 days early: the amount paid now",
    unit: "GBP",
    minPrice: 9_000,
    maxPrice: 10_000,
    buyer: { signer: buyer.signer.publicKey, recipient: buyer.box.recipient, mandate: buyerMandate.mandate },
    seller: { signer: seller.signer.publicKey, recipient: seller.box.recipient, mandate: sellerMandate.mandate },
    rule: "midpoint-if-crossed",
    beacon: beacon.info,
    closeRound: 100,
    releaseRound: 110,
    witness: service.publicKey,
    origin: service.origin,
    logFrom: 0,
    cosigners: [cosigner.vkey],
    cosignerThreshold: 1,
  };
  await service.registerPolicy(policy);
  for (const [side, price, keys] of [["buyer", 9_700, buyer.signer], ["seller", 9_650, seller.signer]] as const) {
    const offer = await prepareOffer(policy, side, price, keys);
    await service.submit(offer.submission, offer.envelope);
  }
  clock.advanceTo(100);
  await service.tick();
  clock.advanceTo(110);
  await service.tick();
  const evidence = (await service.evidence(negotiationPolicyHash(policy))) as unknown as StepInputs;
  const fileKeys = await discloseStep(evidence, buyer.box.identity, testVerifier);
  const openings = { buyer: buyerMandate.opening, seller: sellerMandate.opening };
  const result = await verifyNegotiationStep(evidence, withFileKeys(fileKeys), testVerifier, openings);
  if (!result.ok) throw new Error(`the negotiation vector does not verify: ${JSON.stringify(result.checks)}`);
  write("negotiation.json", "One step of a sealed negotiation under mandates, on a witness log with one cosigner. The offers are sealed to both parties (alice is the buyer, bob the seller, as in recipients.json). With the disclosed file keys and the mandates' openings, verifying must give the outcome below; with no keys, the offers stay unresolved.", {
    beacon: "testBeacon",
    policyHash: negotiationPolicyHash(policy),
    evidence,
    fileKeys,
    openings,
    expected: { ok: true, outcome: result.outcome, offers: result.offers.filter((o) => o.side).map((o) => ({ side: o.side, price: o.price, mandate: o.mandate, status: o.status })), checks: result.checks.map((c) => c.name) },
  });
}

// --- verified organisations: the well-known file, DNS records and a version 2 mandate --------------
{
  const org = generateKeyPair(secret("organisation harrowsupplies.example"));
  const agent = generateKeyPair(secret("organisation agent"));
  const domain = "harrowsupplies.example";
  const file = JSON.stringify({ format: "mattering.organisation/1", domain, name: "Harrow Supplies Ltd", keys: [org.publicKey] });
  const { mandate } = issueMandate(org, { organisationName: "Harrow Supplies", domain, agent: agent.publicKey, side: "seller", unit: "GBP", limit: 112_000, expires: 4_000_000_000 });
  const expectFor = { agent: agent.publicKey, side: "seller" as const, unit: "GBP", at: 3_000_000_000 };
  if (mandateProblem(mandate, expectFor) !== undefined) throw new Error("the organisation vector's mandate does not check");
  write("organisation.json", "Verified organisations (protocol.md, section 10.1): a well-known file fetched from harrowsupplies.example, which must read as the document below; DNS TXT records at _mattering.harrowsupplies.example as a resolver gives them (the second split into two strings), which must give the keys below; and a version 2 mandate naming that domain, which must check for its agent, side and unit, and must not check once its domain is changed.", {
    domain,
    wellKnownFile: file,
    expectedDocument: parseOrganisationDocument(file, domain),
    txtRecords: [`"v=spf1 -all"`, `"mattering-key=${org.publicKey.slice(0, 40)}" "${org.publicKey.slice(40)}"`],
    expectedTxtKeys: keysFromTxt([`"v=spf1 -all"`, `"mattering-key=${org.publicKey.slice(0, 40)}" "${org.publicKey.slice(40)}"`]),
    mandate,
    mandateCheckedFor: expectFor,
    expected: { mandateProblem: null, withAnotherDomain: "not signed by the organisation key it names" },
  });
}

// --- term sheets: what is being sold, fixed by a hash every policy carries ----------------------------
{
  const drawing = "Steel brackets, 40 x 40 x 3 mm, galvanised, per drawing B-112 rev C.\n";
  const sheet: TermSheet = {
    format: "mattering.term-sheet/1",
    title: "500 galvanised steel brackets, type B-112",
    product: { name: "Steel bracket B-112", identifier: "SKU 88-112-G" },
    quantity: { amount: 500, unit: "units" },
    specification: "Galvanised steel, 40 x 40 x 3 mm, to drawing B-112 revision C.",
    delivery: "Delivered within 14 days of the deal.",
    payment: "30 days from delivery.",
    priceCovers: "Price per unit, delivery included, VAT excluded.",
    other: [{ label: "Warranty", text: "12 months against manufacturing defects." }],
    attachments: [{ name: "Drawing B-112 rev C.txt", sha256: attachmentDigest(utf8ToBytes(drawing)), bytes: utf8ToBytes(drawing).length, mediaType: "text/plain" }],
  };
  write("term-sheet.json", "Term sheets (protocol.md, section 10.2): a term sheet, its canonical form, and its hash, which policies carry as termSheet: SHA-256 over the label mattering/term-sheet/v1, a zero byte, and the canonical form. The attachment is the text below, fixed by the plain SHA-256 of its UTF-8 bytes. Changing the quantity to 400 must give the second hash.", {
    sheet,
    canonical: new TextDecoder().decode(canonicalBytes(sheet)),
    expectedHash: termSheetHash(sheet),
    attachmentText: drawing,
    withQuantity400: termSheetHash({ ...sheet, quantity: { amount: 400, unit: "units" } }),
  });
}

// --- priced options: term sheet version 2, and the adjusted price ---------------------------------------
{
  const sheet: TermSheet = {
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
  const cases = [
    { basePrice: 825, choices: { payment: "net-7", delivery: "standard", quantity: "1000" } },
    { basePrice: 815, choices: { payment: "on-order", delivery: "standard", quantity: "1000" } },
    { basePrice: 837, choices: { payment: "net-30", delivery: "express", quantity: "500" } },
  ];
  write("priced-options.json", "Priced options (protocol.md, section 10.3): a version 2 term sheet, its canonical form and hash (the same label as version 1), and adjusted prices: base x (10000 + the chosen basis points) / 10000 + the chosen per-unit amounts, computed exactly and rounded down once, never below zero, then raised to adjustedPriceAtLeast if below it. lowestAdjusted is the lowest price a base can become under any combination of choices.", {
    sheet,
    canonical: new TextDecoder().decode(canonicalBytes(sheet)),
    expectedHash: termSheetHash(sheet),
    adjusted: cases.map((c) => ({ ...c, expected: adjustedPrice(sheet, c.basePrice, c.choices) })),
    lowestAdjusted: { basePrice: 820, expected: lowestAdjustedPrice(sheet, 820) },
  });

  // A negotiation step under the midpoint-then-options rule, with both sides' mandates.
  const { clock, cosigner, service } = await witnessWorld("priced-negotiation");
  const buyerOrg = generateKeyPair(secret("priced buyer organisation"));
  const sellerOrg = generateKeyPair(secret("priced seller organisation"));
  const buyer = { signer: generateKeyPair(secret("priced buyer agent")), box: alice };
  const seller = { signer: generateKeyPair(secret("priced seller agent")), box: bob };
  const buyerMandate = issueMandate(buyerOrg, { organisationName: "Harrow Supplies", agent: buyer.signer.publicKey, side: "buyer", unit: "GBP pence", limit: 800, expires: 4_000_000_000 });
  const sellerMandate = issueMandate(sellerOrg, { organisationName: "Bolt Fixings", agent: seller.signer.publicKey, side: "seller", unit: "GBP pence", limit: 750, expires: 4_000_000_000 });
  const policy: NegotiationPolicy = {
    format: NEGOTIATION_POLICY_FORMAT,
    negotiationId: "test-vector-B-112-repeat",
    step: 1,
    previous: "",
    item: sheet.title,
    unit: "GBP pence",
    minPrice: 600,
    maxPrice: 1_000,
    buyer: { signer: buyer.signer.publicKey, recipient: buyer.box.recipient, mandate: buyerMandate.mandate },
    seller: { signer: seller.signer.publicKey, recipient: seller.box.recipient, mandate: sellerMandate.mandate },
    rule: "midpoint-then-options",
    beacon: beacon.info,
    closeRound: 100,
    releaseRound: 110,
    witness: service.publicKey,
    origin: service.origin,
    logFrom: 0,
    cosigners: [cosigner.vkey],
    cosignerThreshold: 1,
    termSheet: termSheetHash(sheet),
  };
  await service.registerPolicy(policy);
  const bid = await prepareOffer(policy, "buyer", 830, buyer.signer, buyerMandate.opening, { termSheet: sheet, choices: cases[0]!.choices });
  const ask = await prepareOffer(policy, "seller", 820, seller.signer, sellerMandate.opening, { termSheet: sheet });
  for (const offer of [bid, ask]) await service.submit(offer.submission, offer.envelope);
  clock.advanceTo(100);
  await service.tick();
  clock.advanceTo(110);
  await service.tick();
  const evidence = (await service.evidence(negotiationPolicyHash(policy))) as unknown as StepInputs;
  const fileKeys = await discloseStep(evidence, buyer.box.identity, testVerifier);
  const openings = { buyer: buyerMandate.opening, seller: sellerMandate.opening };
  const result = await verifyNegotiationStep({ ...evidence, termSheet: sheet }, withFileKeys(fileKeys), testVerifier, openings);
  if (!result.ok) throw new Error(`the priced negotiation vector does not verify: ${JSON.stringify(result.checks)}`);
  write("priced-negotiation.json", "One step of a sealed negotiation under the midpoint-then-options rule (protocol.md, section 9.1), with the version 2 term sheet of priced-options.json and both firms' mandates; alice is the buyer, bob the seller. The buyer's offer (version 2) names its choices; the seller's names none. Verifying with the sheet, the disclosed file keys and the openings must give the outcome below: the midpoint base price, adjusted by the buyer's choices. Without the sheet, the term-sheet check fails.", {
    beacon: "testBeacon",
    policyHash: negotiationPolicyHash(policy),
    termSheet: sheet,
    evidence,
    fileKeys,
    openings,
    expected: { ok: true, outcome: result.outcome, offers: result.offers.filter((o) => o.side).map((o) => ({ side: o.side, price: o.price, options: o.options ?? null, mandate: o.mandate, status: o.status })), checks: result.checks.map((c) => c.name) },
  });
}

// --- sealed prices per option: the midpoint-per-option rule, offer version 3 and mandate version 3 -------
{
  // Payment is the sealed term: its choices carry no published adjustment. Quantity is published.
  const sheet: TermSheet = {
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
  const { clock, cosigner, service } = await witnessWorld("per-option-negotiation");
  const buyerOrg = generateKeyPair(secret("per-option buyer organisation"));
  const sellerOrg = generateKeyPair(secret("per-option seller organisation"));
  const buyer = { signer: generateKeyPair(secret("per-option buyer agent")), box: alice };
  const seller = { signer: generateKeyPair(secret("per-option seller agent")), box: bob };
  const buyerMandate = issueMandate(buyerOrg, { organisationName: "Harrow Supplies", agent: buyer.signer.publicKey, side: "buyer", unit: "GBP pence", limit: 800, expires: 4_000_000_000 });
  const sellerMandate = issueMandate(sellerOrg, { organisationName: "Bolt Fixings", agent: seller.signer.publicKey, side: "seller", unit: "GBP pence", term: "payment", limits: { "net-30": 762, "net-14": 702 }, expires: 4_000_000_000 });
  const policy: NegotiationPolicy = {
    format: NEGOTIATION_POLICY_FORMAT,
    negotiationId: "test-vector-B-112",
    step: 1,
    previous: "",
    item: sheet.title,
    unit: "GBP pence",
    minPrice: 600,
    maxPrice: 1_000,
    buyer: { signer: buyer.signer.publicKey, recipient: buyer.box.recipient, mandate: buyerMandate.mandate },
    seller: { signer: seller.signer.publicKey, recipient: seller.box.recipient, mandate: sellerMandate.mandate },
    rule: "midpoint-per-option",
    beacon: beacon.info,
    closeRound: 100,
    releaseRound: 110,
    witness: service.publicKey,
    origin: service.origin,
    logFrom: 0,
    cosigners: [cosigner.vkey],
    cosignerThreshold: 1,
    termSheet: termSheetHash(sheet),
    sealedTerm: "payment",
  };
  await service.registerPolicy(policy);
  const choices = { payment: "net-14", quantity: "1000" };
  const bid = await prepareOffer(policy, "buyer", 790, buyer.signer, buyerMandate.opening, { termSheet: sheet, choices });
  const ask = await prepareOffer(policy, "seller", { "net-30": 820, "net-14": 760 }, seller.signer, sellerMandate.opening, { termSheet: sheet });
  for (const offer of [bid, ask]) await service.submit(offer.submission, offer.envelope);
  clock.advanceTo(100);
  await service.tick();
  clock.advanceTo(110);
  await service.tick();
  const evidence = (await service.evidence(negotiationPolicyHash(policy))) as unknown as StepInputs;
  const fileKeys = await discloseStep(evidence, buyer.box.identity, testVerifier);
  const openings = { buyer: buyerMandate.opening, seller: sellerMandate.opening };
  const result = await verifyNegotiationStep({ ...evidence, termSheet: sheet }, withFileKeys(fileKeys), testVerifier, openings);
  if (!result.ok || !result.outcome?.deal || result.outcome.price !== 744) throw new Error(`the per-option negotiation vector does not give the worked example's deal: ${JSON.stringify(result.outcome ?? result.checks)}`);
  write("per-option-negotiation.json", "One step of a sealed negotiation under the midpoint-per-option rule (protocol.md, section 9.2): the worked example of docs/sealed-option-prices.md. Payment is the sealed term. The seller's offer (version 3) holds a price for each payment choice; the buyer's holds its price and choices. The seller's mandate (version 3) commits to a limit per payment choice; the buyer's to one limit. alice is the buyer, bob the seller. Verifying with the sheet, the disclosed file keys and the openings must give the outcome below: the midpoint of the buyer's price and the seller's price for net-14, then 4% off for 1,000 units. Without the sheet, the term-sheet check fails.", {
    beacon: "testBeacon",
    policyHash: negotiationPolicyHash(policy),
    termSheet: sheet,
    evidence,
    fileKeys,
    openings,
    expected: { ok: true, outcome: result.outcome, offers: result.offers.filter((o) => o.side).map((o) => ({ side: o.side, price: o.price ?? null, prices: o.prices ?? null, options: o.options ?? null, mandate: o.mandate, status: o.status })), checks: result.checks.map((c) => c.name) },
  });
}

// --- the agreement record: of the recorded priced negotiation ------------------------------
{
  // Built from priced-negotiation.json as published, so the record can be checked at every level against that evidence.
  const recorded = JSON.parse(readFileSync(join(here, "priced-negotiation.json"), "utf8")).vectors;
  const issuerKeys = generateKeyPair(secret("agreement issuer"));
  const body = await negotiationAgreement([recorded.evidence as StepInputs], recorded.termSheet, withFileKeys(recorded.fileKeys), testVerifier, {
    sessionId: recorded.evidence.policy.negotiationId,
    labels: { buyer: "Harrow Supplies", seller: "Bolt Fixings" },
    authority: { buyer: "within", seller: "within" },
    references: [{ by: "buyer", kind: "purchase-order", id: "PO-4471" }],
    issuer: { key: issuerKeys.publicKey, name: "Mattering test vector issuer" },
  });
  const signed = signAgreement(body, issuerKeys);
  const record = { ...signed, acceptances: [acceptAgreement(signed, "buyer", generateKeyPair(secret("priced buyer organisation"))), acceptAgreement(signed, "seller", generateKeyPair(secret("priced seller organisation")))] };
  write("agreement.json", "An agreement record (protocol.md, section 12) of the negotiation in priced-negotiation.json, signed by a test issuer and accepted by both organisations. Ed25519 is deterministic, so the signatures are exact. The hash is SHA-256 over the label mattering/agreement/v1, a zero byte, and the canonical form of the record without signature and acceptances. Checked alone, it reaches level 1; with that file's evidence, level 2; with its file keys too, level 3. With the price changed, the issuer's signature fails.", {
    source: "priced-negotiation.json",
    issuerSecret: issuerKeys.secretKey,
    record,
    canonical: new TextDecoder().decode(canonicalBytes(agreementBody(record))),
    expectedHash: agreementHash(record),
    levels: { alone: 1, withEvidence: 2, withFileKeys: 3 },
  });
}
