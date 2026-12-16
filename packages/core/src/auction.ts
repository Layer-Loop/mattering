/**
 * A sealed-bid auction over envelopes and a witness log: the policy, how a
 * bidder prepares a bid, and a verifier that recomputes the outcome from
 * public artifacts alone. See docs/protocol.md section 7.
 */
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { firstRoundAtOrAfter, isLowerHex, timeOfRound, type BeaconInfo, type Release } from "./beacon.ts";
import { leafHash, rootFromCompactRange } from "./merkle.ts";
import { SIGNATURE_ED25519, cosignatureTime, parseCheckpointText, parseNote, parseVkey, verifyNoteSignature } from "./note.ts";
import { canonicalBytes, hashCanonical, hashLabelled } from "./canonical.ts";
import { commit, isCommitment, opensTo, randomBlinding } from "./commitment.ts";
import { assertRecipients, envelopeId, isRecipientEnvelope, type Context, type Envelope } from "./envelope.ts";
import { MatteringError } from "./errors.ts";
import { open, seal, verifyEnvelope, type Check, type VerifierPolicy } from "./seal.ts";
import type { KeyPair } from "./signing.ts";
import { assertTerms, verifyEvidence, type PolicyTerms, type WitnessedCheckpoint } from "./evidence.ts";
import { isSubmission, signSubmission, submissionLeaf, verifySubmissionSignature, type Checkpoint, type LogEntry, type Submission } from "./witness.ts";
import { STATEMENT_POLICY_FORMAT, statementPolicyHash, type StatementPolicy } from "./statement.ts";

export const POLICY_FORMAT = "mattering.auction-policy/3";
/**
 * Version 4 adds what an auction for funding or procurement needs: the lowest
 * bid can win, a public reserve, a unit, and bids sealed to named recipients
 * (the organiser) instead of opening to everyone. Version 3 policies still
 * verify, unchanged.
 */
export const AUCTION_POLICY_FORMAT = "mattering.auction-policy/4";
/**
 * Version 5 is version 4 plus three optional terms, each fixed before any bid:
 * a reserve sealed to the recipients instead of published (`sealedReserve`),
 * a window in which the organiser may accept a bid when there is no winner,
 * or must confirm the winner (`acceptance`), and a link to the auction it continues, for a best-and-final
 * round (`follows`). See docs/protocol.md section 7.2.
 */
export const AUCTION_POLICY_FORMAT_V5 = "mattering.auction-policy/5";
export const BID_FORMAT = "mattering.bid/1";
/** The payload of a sealed reserve. */
export const RESERVE_FORMAT = "mattering.reserve/1";
/** The text of an organiser's acceptance, and the topic of the policy it is made under. */
export const ACCEPTANCE_FORMAT = "mattering.acceptance/1";
const POLICY_LABEL = "mattering/auction-policy/v1";
const TIE_BREAK_LABEL = "mattering/tie-break/v1";

export interface AuctionPolicy extends PolicyTerms {
  format: typeof POLICY_FORMAT;
  auctionId: string;
  minBid: number;
  maxBid: number;
  rule: "highest-bid";
  tieBreak: "release-round-signature";
}

export interface SealedAuctionPolicy extends PolicyTerms {
  format: typeof AUCTION_POLICY_FORMAT;
  auctionId: string;
  /** What the amounts count, such as "GBP" or "bps". Not interpreted. */
  unit: string;
  minBid: number;
  maxBid: number;
  /** "highest-bid" for selling; "lowest-bid" for buying, funding and procurement. */
  rule: "highest-bid" | "lowest-bid";
  /** Optional and public: no winner unless the best valid bid reaches it (at least it, or at most it for "lowest-bid"). */
  reserve?: number;
  /** Age X25519 recipients every bid is sealed to, sorted. Empty: bids open to everyone at the release round. */
  recipients: string[];
  tieBreak: "release-round-signature";
  /** Optional: the hash of the auction's term sheet (`termSheetHash`), so every bid is signed against those exact terms. */
  termSheet?: string;
}

/** A reserve nobody but the recipients can read: a commitment that fixes it, and the amount sealed to the recipients. */
export interface SealedReserve {
  /** Pedersen commitment to the reserve, as for bids. */
  commitment: string;
  /** A recipient envelope for the release round, context `{ kind: RESERVE_FORMAT, auctionId }`, holding a `Reserve`. */
  envelope: Envelope;
}

/** What a sealed reserve's envelope holds, as canonical JSON. */
export interface Reserve {
  format: typeof RESERVE_FORMAT;
  auctionId: string;
  amount: number;
  blinding: string;
}

/**
 * The organiser's acceptance window. If no bid wins, the organiser may accept
 * one until a beacon round. With `confirm`, a winning bid is not final either
 * until the organiser accepts it in the window: the award is conditional, and
 * lapses if it does not.
 */
export interface AcceptanceTerm {
  /**
   * The Ed25519 key the organiser accepts with, used for nothing else: its
   * first entry in the log after the auction closed is its acceptance.
   */
  organiser: string;
  /** The acceptance must be logged, and the log cosigned, before this beacon round. Later than the release round. */
  untilRound: number;
  /** "best": only the best valid bid may be accepted. "any": any valid bid. */
  which: "best" | "any";
  /** The winner, too, must be confirmed in the window. */
  confirm?: true;
}

/** The auction this one continues (best and final), and the bidders invited to it. */
export interface FollowsTerm {
  policyHash: string;
  /** The invited bidders' keys, sorted. Each must use the key it bid with in the auction followed. */
  bidders: string[];
}

export interface AuctionPolicyV5 extends PolicyTerms {
  format: typeof AUCTION_POLICY_FORMAT_V5;
  auctionId: string;
  unit: string;
  minBid: number;
  maxBid: number;
  rule: "highest-bid" | "lowest-bid";
  /** Public reserve, as version 4. Not with `sealedReserve`. */
  reserve?: number;
  sealedReserve?: SealedReserve;
  recipients: string[];
  tieBreak: "release-round-signature";
  termSheet?: string;
  acceptance?: AcceptanceTerm;
  follows?: FollowsTerm;
}

/** Any version of an auction policy. */
export type AnyAuctionPolicy = AuctionPolicy | SealedAuctionPolicy | AuctionPolicyV5;

/** Version 4 or 5: a unit, a rule, recipients. */
function isRecipientPolicy(policy: AnyAuctionPolicy): policy is SealedAuctionPolicy | AuctionPolicyV5 {
  return policy.format === AUCTION_POLICY_FORMAT || policy.format === AUCTION_POLICY_FORMAT_V5;
}

/** Opens an envelope sealed to recipients, as one of them or with a disclosed file key; undefined if it cannot. */
export type BidOpener = (envelope: Envelope, release: Release, verifier: VerifierPolicy) => Promise<Uint8Array | undefined>;

const V4_KEYS = "auctionId,beacon,closeRound,cosignerThreshold,cosigners,format,logFrom,maxBid,minBid,origin,recipients,releaseRound,rule,tieBreak,unit,witness";

export function assertPolicy(policy: AnyAuctionPolicy): void {
  if (isRecipientPolicy(policy)) return assertSealedAuctionPolicy(policy);
  const keys = Object.keys(policy).sort().join(",");
  if (keys !== "auctionId,beacon,closeRound,cosignerThreshold,cosigners,format,logFrom,maxBid,minBid,origin,releaseRound,rule,tieBreak,witness") throw new MatteringError("MALFORMED", `policy: unexpected fields (${keys})`);
  if (policy.format !== POLICY_FORMAT) throw new MatteringError("MALFORMED", "policy.format");
  if (typeof policy.auctionId !== "string" || policy.auctionId === "") throw new MatteringError("MALFORMED", "policy.auctionId");
  assertTerms(policy);
  if (!Number.isSafeInteger(policy.minBid) || !Number.isSafeInteger(policy.maxBid) || policy.minBid < 0 || policy.maxBid < policy.minBid) throw new MatteringError("MALFORMED", "policy: bid range");
  if (policy.rule !== "highest-bid" || policy.tieBreak !== "release-round-signature") throw new MatteringError("MALFORMED", "policy: unsupported rule");
}

const V5_OPTIONAL = ["reserve", "termSheet", "sealedReserve", "acceptance", "follows"];

function assertSealedAuctionPolicy(policy: SealedAuctionPolicy | AuctionPolicyV5): void {
  const optional = policy.format === AUCTION_POLICY_FORMAT_V5 ? V5_OPTIONAL : ["reserve", "termSheet"];
  const keys = Object.keys(policy).filter((k) => !optional.includes(k)).sort().join(",");
  if (keys !== V4_KEYS) throw new MatteringError("MALFORMED", `policy: unexpected fields (${Object.keys(policy).sort().join(",")})`);
  if (typeof policy.auctionId !== "string" || policy.auctionId === "") throw new MatteringError("MALFORMED", "policy.auctionId");
  if ("termSheet" in policy && !isLowerHex(policy.termSheet, 32)) throw new MatteringError("MALFORMED", "policy.termSheet: want a term sheet hash");
  if (typeof policy.unit !== "string" || policy.unit === "" || policy.unit.length > 32) throw new MatteringError("MALFORMED", "policy.unit");
  assertTerms(policy);
  if (!Number.isSafeInteger(policy.minBid) || !Number.isSafeInteger(policy.maxBid) || policy.minBid < 0 || policy.maxBid < policy.minBid) throw new MatteringError("MALFORMED", "policy: bid range");
  if (policy.rule !== "highest-bid" && policy.rule !== "lowest-bid") throw new MatteringError("MALFORMED", "policy: unsupported rule");
  if (policy.tieBreak !== "release-round-signature") throw new MatteringError("MALFORMED", "policy: unsupported tie-break");
  if ("reserve" in policy && (!Number.isSafeInteger(policy.reserve) || policy.reserve! < policy.minBid || policy.reserve! > policy.maxBid)) throw new MatteringError("MALFORMED", "policy.reserve: want a whole number within the bid range");
  if (!Array.isArray(policy.recipients)) throw new MatteringError("MALFORMED", "policy.recipients");
  if (policy.recipients.length > 0) {
    assertRecipients(policy.recipients, "policy.recipients");
    if (policy.recipients.join("\n") !== [...policy.recipients].sort().join("\n")) throw new MatteringError("MALFORMED", "policy.recipients: want them sorted");
  }
  if (policy.format === AUCTION_POLICY_FORMAT_V5) assertV5Terms(policy);
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const keysAre = (value: Record<string, unknown>, want: string): boolean => Object.keys(value).sort().join(",") === want;

function assertV5Terms(policy: AuctionPolicyV5): void {
  if (policy.sealedReserve !== undefined) {
    const sealed = policy.sealedReserve as unknown;
    if ("reserve" in policy) throw new MatteringError("MALFORMED", "policy: a reserve is either public (reserve) or sealed (sealedReserve), not both");
    if (!isObject(sealed) || !keysAre(sealed, "commitment,envelope") || !isCommitment(sealed.commitment)) throw new MatteringError("MALFORMED", "policy.sealedReserve: want { commitment, envelope }");
    if (policy.recipients.length === 0) throw new MatteringError("MALFORMED", "policy.sealedReserve: needs recipients to seal it to");
    const envelope = sealed.envelope as Envelope;
    if (!isObject(envelope) || !isRecipientEnvelope(envelope) || (envelope.recipients ?? []).join("\n") !== policy.recipients.join("\n")) {
      throw new MatteringError("MALFORMED", "policy.sealedReserve.envelope: want an envelope sealed to the policy's recipients");
    }
  }
  if (policy.acceptance !== undefined) {
    const a = policy.acceptance as unknown;
    if (!isObject(a) || (!keysAre(a, "organiser,untilRound,which") && !keysAre(a, "confirm,organiser,untilRound,which"))) throw new MatteringError("MALFORMED", "policy.acceptance: want { organiser, untilRound, which, confirm? }");
    if (a.confirm !== undefined && a.confirm !== true) throw new MatteringError("MALFORMED", "policy.acceptance.confirm: want true, or leave it out");
    if (!isLowerHex(a.organiser, 32)) throw new MatteringError("MALFORMED", "policy.acceptance.organiser: want an Ed25519 public key");
    if (!Number.isSafeInteger(a.untilRound) || (a.untilRound as number) <= policy.releaseRound) throw new MatteringError("MALFORMED", "policy.acceptance.untilRound: want a round after the release round");
    if (a.which !== "best" && a.which !== "any") throw new MatteringError("MALFORMED", "policy.acceptance.which: want \"best\" or \"any\"");
  }
  if (policy.follows !== undefined) {
    const f = policy.follows as unknown;
    if (!isObject(f) || !keysAre(f, "bidders,policyHash") || !isLowerHex(f.policyHash, 32)) throw new MatteringError("MALFORMED", "policy.follows: want { policyHash, bidders }");
    const bidders = f.bidders;
    if (!Array.isArray(bidders) || bidders.length === 0 || !bidders.every((b) => isLowerHex(b, 32))) throw new MatteringError("MALFORMED", "policy.follows.bidders: want the invited bidders' keys");
    if (bidders.join("\n") !== [...new Set(bidders)].sort().join("\n")) throw new MatteringError("MALFORMED", "policy.follows.bidders: want them sorted, each once");
  }
}

/** The recipients a policy's bids are sealed to; empty when they open to everyone. */
export function bidRecipients(policy: AnyAuctionPolicy): readonly string[] {
  return isRecipientPolicy(policy) ? policy.recipients : [];
}

/** The context a sealed reserve's envelope carries. */
export function reserveContext(auctionId: string): Context {
  return { kind: RESERVE_FORMAT, auctionId };
}

export function policyHash(policy: AnyAuctionPolicy): string {
  assertPolicy(policy);
  return bytesToHex(hashCanonical(POLICY_LABEL, policy));
}

/** What is sealed. The amount and the commitment's opening travel together. */
export interface Bid {
  format: typeof BID_FORMAT;
  policyHash: string;
  bidder: string;
  amount: number;
  blinding: string;
}

export function bidContext(hash: string, bidder: string): Context {
  return { kind: BID_FORMAT, policyHash: hash, bidder };
}

export interface PreparedBid {
  envelope: Envelope;
  submission: Submission;
}

/**
 * Everything a bidder does, locally: seal the bid to the release round, commit
 * to the amount, and sign a submission naming the envelope. The bidder then
 * hands both to the witness and can go offline for good.
 */
export async function prepareBid(policy: AnyAuctionPolicy, amount: number, keys: KeyPair): Promise<PreparedBid> {
  if (bidRecipients(policy).length > 0) throw new MatteringError("MALFORMED", "this auction seals bids to recipients: use prepareBidTo from @mattering/core/recipients");
  return prepareBidWith(policy, amount, keys, (options) => seal(options));
}

/**
 * The bid itself, sealed by `sealer`: `seal` for bids that open to everyone,
 * `sealTo` with the policy's recipients for the rest (see
 * `prepareBidTo` in `@mattering/core/recipients`).
 */
export async function prepareBidWith(policy: AnyAuctionPolicy, amount: number, keys: KeyPair, sealer: (options: { payload: Uint8Array; round: number; beacon: BeaconInfo; context: Context }) => Promise<Envelope>): Promise<PreparedBid> {
  const hash = policyHash(policy);
  const blinding = randomBlinding();
  const bid: Bid = { format: BID_FORMAT, policyHash: hash, bidder: keys.publicKey, amount, blinding };
  const envelope = await sealer({
    payload: canonicalBytes(bid),
    round: policy.releaseRound,
    beacon: policy.beacon,
    context: bidContext(hash, keys.publicKey),
  });
  const submission = signSubmission({ policyHash: hash, envelopeId: envelopeId(envelope), commitment: commit(amount, blinding) }, keys);
  return { envelope, submission };
}

/**
 * What anyone can check about a submission while bids are still sealed. It
 * says nothing about the amount, and cannot: a well-formed envelope may still
 * hold an invalid bid.
 */
export function verifySealedSubmission(policy: AnyAuctionPolicy, submission: Submission, envelope: Envelope, verifier: VerifierPolicy): Check[] {
  const hash = policyHash(policy);
  const checks: Check[] = [
    { name: "submission-signed", ok: verifySubmissionSignature(submission) },
    { name: "submission-for-this-policy", ok: submission.policyHash === hash },
  ];
  const sealed = verifyEnvelope(envelope, {
    acceptedBeacons: verifier.acceptedBeacons,
    expectedRound: policy.releaseRound,
    expectedContext: bidContext(hash, submission.submitter),
  });
  checks.push(...sealed.checks);
  checks.push({ name: "envelope-is-the-submitted-one", ok: sealed.envelopeId === submission.envelopeId });
  // Sealed to exactly the recipients the policy names, or, if it names none, to no one in particular.
  const want = bidRecipients(policy);
  const got = isRecipientEnvelope(envelope) ? (envelope.recipients ?? []) : [];
  checks.push({ name: "sealed-to-the-policy-recipients", ok: want.length === got.length && want.every((r, i) => r === got[i]) });
  return checks;
}

// --- adjudication ------------------------------------------------------------

export type BidStatus = "valid" | "invalid" | "unresolved";

export interface BidOutcome {
  index: number;
  submitter: string;
  envelopeId: string;
  status: BidStatus;
  /** Why an invalid bid is invalid, or why an unresolved one could not be judged. */
  reason?: string;
  amount?: number;
  /**
   * Version 5, best and final: this bidder did not bid validly again, so its
   * bid in the auction followed stands. `index` and `envelopeId` are that
   * auction's.
   */
  carried?: true;
}

/** What a judge found about a sealed reserve. An invalid one is judged as no reserve. */
export interface ReserveOutcome {
  status: BidStatus;
  reason?: string;
  /** Only to a judge that could open it. */
  amount?: number;
}

/** What a judge found about the organiser's acceptance. */
export interface AcceptanceOutcome {
  status: "accepted" | "none" | "invalid";
  reason?: string;
  /** The accepted bid's envelope id. */
  envelopeId?: string;
  /** Accepted: the beacon round by which the acceptance was proven (the first at or after the cosignatures that count, or the release round without cosigners). */
  round?: number;
}

/**
 * Proof of the organiser's acceptance, complete as soon as the log has been
 * cosigned after it: the log from the auction's closing checkpoint up to a
 * newer checkpoint, which the witness signed and the policy's cosigners
 * cosigned before the window closed. The organiser's first entry in that
 * stretch is its acceptance; nothing logged later can come before it.
 */
export interface AcceptanceProof {
  /** The acceptance policy that entry was made under (`acceptancePolicy`): it names the bid accepted. */
  policy: StatementPolicy;
  /** The log in order, from the auction's closing checkpoint's size to `checkpoint`'s size. */
  entries: readonly LogEntry[];
  /** A C2SP checkpoint of the log, signed by the witness, with the cosigners' cosignature lines. */
  checkpoint: string;
}

/** Evidence a version 5 auction may need beyond its own. */
export interface AuctionExtras {
  /** For `follows`: the auction followed, as verified with its own evidence. */
  follows?: { policy: AnyAuctionPolicy; result: AuctionResult };
  /** For `acceptance`: the proof of the organiser's acceptance. */
  acceptance?: AcceptanceProof;
}

export interface AuctionInputs {
  policy: AnyAuctionPolicy;
  /** The witness's log in order, from the policy's `logFrom` at least up to the closing checkpoint's size. */
  entries: readonly LogEntry[];
  /** The log before `logFrom`, as its compact range. Absent when `logFrom` is 0. */
  prefix?: readonly string[] | undefined;
  closing: Checkpoint;
  /** Witness cosignatures on the log at or after the closing checkpoint, if the policy requires any. */
  witnessed?: WitnessedCheckpoint | undefined;
  /** Envelopes by envelope id. Missing ones leave their bids unresolved. */
  envelopes: ReadonlyMap<string, Envelope> | Record<string, Envelope>;
  /** The beacon's signature for the policy's release round. */
  release: Release;
}

export interface AuctionResult {
  /** True iff the evidence is valid and every on-time bid could be judged. */
  ok: boolean;
  checks: Check[];
  bids: BidOutcome[];
  /** Set only when `ok`. Absent if there was no valid bid, or the best did not reach the reserve. */
  winner?: { submitter: string; envelopeId: string; amount: number };
  /** Version 4 policies with a reserve: whether the best valid bid reached it. */
  reserveMet?: boolean;
  /** Version 5 with a sealed reserve: what the judge found. */
  reserve?: ReserveOutcome;
  /** Version 5 with an acceptance term, when an acceptance could matter and its proof was given. */
  acceptance?: AcceptanceOutcome;
  /** Version 5: the winner is a bid the organiser accepted after there was no winner. */
  acceptedAfterNoWinner?: true;
  /** Version 5 with `confirm`: the bid that wins if the organiser confirms it, while it has not (no `winner` until then). */
  provisional?: { submitter: string; envelopeId: string; amount: number };
  /** Version 5 with `confirm`: the organiser confirmed the winner. */
  confirmed?: true;
}

function tieBreakKey(release: Release, id: string): string {
  return bytesToHex(hashLabelled(TIE_BREAK_LABEL, new Uint8Array([...hexToBytes(release.signature), ...hexToBytes(id)])));
}

async function judge(policy: AnyAuctionPolicy, hash: string, submission: Submission, envelope: Envelope, release: Release, verifier: VerifierPolicy, opener: BidOpener | undefined): Promise<{ status: BidStatus; reason?: string; amount?: number }> {
  const sealedChecks = verifySealedSubmission(policy, submission, envelope, verifier);
  const failed = sealedChecks.find((c) => !c.ok);
  if (failed) return { status: "invalid", reason: `${failed.name}${failed.detail ? `: ${failed.detail}` : ""}` };
  let payload: Uint8Array;
  try {
    if (isRecipientEnvelope(envelope)) {
      // Only a recipient, or someone it has disclosed the file key to, can open it. Anyone else cannot judge it.
      let opened: Uint8Array | undefined;
      try {
        opened = opener ? await opener(envelope, release, verifier) : undefined;
      } catch (error) {
        // Not openable with the key given: the wrong key, or a bidder that shut this recipient out.
        // Everyone who can open it reads the same bid, so the answer is its file key, not a verdict.
        if ((error as MatteringError).code === "DECRYPT_FAILED") return { status: "unresolved", reason: "cannot be opened with this key; ask a recipient for its file key" };
        throw error;
      }
      if (!opened) return { status: "unresolved", reason: "sealed to recipients, and no key to open it was given" };
      payload = opened;
    } else {
      payload = await open(envelope, release, { acceptedBeacons: verifier.acceptedBeacons });
    }
  } catch (error) {
    return { status: "invalid", reason: `does not open: ${(error as MatteringError).code}` };
  }
  let bid: Bid;
  try {
    bid = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)) as Bid;
    if (bytesToHex(canonicalBytes(bid)) !== bytesToHex(payload)) throw new Error("not canonical");
  } catch {
    return { status: "invalid", reason: "sealed payload is not a canonical bid" };
  }
  if (bid === null || typeof bid !== "object" || Object.keys(bid).sort().join(",") !== "amount,bidder,blinding,format,policyHash" || bid.format !== BID_FORMAT) {
    return { status: "invalid", reason: "sealed payload is not a bid" };
  }
  if (bid.policyHash !== hash) return { status: "invalid", reason: "bid was sealed for a different policy" };
  if (bid.bidder !== submission.submitter) return { status: "invalid", reason: "bid was sealed by a different bidder" };
  if (!Number.isSafeInteger(bid.amount)) return { status: "invalid", reason: "amount is not an integer" };
  if (submission.commitment === undefined) return { status: "invalid", reason: "submission carries no commitment", amount: bid.amount };
  if (!opensTo(submission.commitment, bid.amount, bid.blinding)) return { status: "invalid", reason: "commitment does not match the sealed amount", amount: bid.amount };
  if (bid.amount < policy.minBid || bid.amount > policy.maxBid) return { status: "invalid", reason: "amount is outside the permitted range", amount: bid.amount };
  return { status: "valid", amount: bid.amount };
}

/**
 * Recompute an auction's outcome from public artifacts. Deterministic: the
 * same inputs always give the same result, whoever runs it.
 *
 * `opener` opens envelopes sealed to recipients (bids, and a sealed reserve).
 * `extras` carries what a version 5 auction may also need: the auction it
 * follows, and the proof of the organiser's acceptance.
 */
export async function verifyAuction(inputs: AuctionInputs, verifier: VerifierPolicy, opener?: BidOpener, extras: AuctionExtras = {}): Promise<AuctionResult> {
  const { policy, release } = inputs;
  const envelopes = inputs.envelopes instanceof Map ? inputs.envelopes : new Map(Object.entries(inputs.envelopes));
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail?: string): boolean => {
    checks.push(ok || detail === undefined ? { name, ok } : { name, ok, detail });
    return ok;
  };

  let hash: string;
  try {
    hash = policyHash(policy);
    add("policy-well-formed", true);
  } catch (error) {
    add("policy-well-formed", false, (error as Error).message);
    return { ok: false, checks, bids: [] };
  }
  const evidence = verifyEvidence(hash, policy, inputs, verifier);
  checks.push(...evidence.checks);
  if (!evidence.ok) return { ok: false, checks, bids: [] };

  const v5 = policy.format === AUCTION_POLICY_FORMAT_V5 ? policy : undefined;
  const lowest = isRecipientPolicy(policy) && policy.rule === "lowest-bid";
  const better = (a: number, b: number): boolean => (lowest ? a < b : a > b);

  // A best-and-final auction is judged with the one it follows.
  let previous: AuctionResult | undefined;
  if (v5?.follows) {
    const given = extras.follows;
    let givenHash: string | undefined;
    try {
      givenHash = given ? policyHash(given.policy) : undefined;
    } catch {
      givenHash = undefined;
    }
    if (!add("followed-auction-supplied", given !== undefined && givenHash === v5.follows.policyHash && given.result.ok, "the auction this one follows, verified with its evidence, is needed to judge it")) return { ok: false, checks, bids: [] };
    const before = given!.policy;
    const same = isRecipientPolicy(before) && before.unit === v5.unit && before.rule === v5.rule && before.termSheet === v5.termSheet;
    if (!add("follows-same-terms", same, "a follow-on auction keeps the unit, the rule and the term sheet of the auction it follows")) return { ok: false, checks, bids: [] };
    previous = given!.result;
  }

  const bids: BidOutcome[] = [];
  for (const { index, submission, counts } of evidence.onTime) {
    const base = { index, submitter: submission.submitter, envelopeId: submission.envelopeId };
    // Entries are not de-duplicated by envelope. An envelope names its bidder
    // inside the seal, so only that bidder's own submission of it can be valid;
    // refusing "repeats" would let a copier who reached the log first void the
    // genuine bid.
    if (!counts) {
      bids.push({ ...base, status: "invalid", reason: "a later submission by the same bidder" });
      continue;
    }
    if (v5?.follows && !v5.follows.bidders.includes(submission.submitter)) {
      bids.push({ ...base, status: "invalid", reason: "not invited to this follow-on auction" });
      continue;
    }
    // An envelope is identified by its hash. Anything else offered under that
    // id is simply not the envelope, so the bid is unresolved, never invalid:
    // otherwise whoever supplies the evidence could void a bid by swapping it.
    const envelope = suppliedEnvelope(envelopes, submission.envelopeId);
    if (!envelope) {
      bids.push({ ...base, status: "unresolved", reason: "envelope not supplied" });
      continue;
    }
    bids.push({ ...base, ...(await judge(policy, hash, submission, envelope, release, verifier, opener)) });
  }

  const complete = add("every-on-time-bid-judged", bids.every((b) => b.status !== "unresolved"), "an on-time envelope is missing, so the outcome cannot be established");
  if (!complete) return { ok: false, checks, bids };

  if (previous) {
    // Best and final: no bidder may do worse than its own earlier bid, and an
    // invited bidder that did not bid validly again keeps its earlier bid.
    const before = new Map(previous.bids.filter((b) => b.status === "valid").map((b) => [b.submitter, b]));
    for (const b of bids) {
      const earlier = before.get(b.submitter);
      if (b.status === "valid" && earlier && better(earlier.amount!, b.amount!)) {
        b.status = "invalid";
        b.reason = "worse than this bidder's bid in the auction it follows";
      }
    }
    for (const bidder of v5!.follows!.bidders) {
      const earlier = before.get(bidder);
      if (!earlier || bids.some((b) => b.submitter === bidder && b.status === "valid")) continue;
      bids.push({ index: earlier.index, submitter: bidder, envelopeId: earlier.envelopeId, status: "valid", amount: earlier.amount!, carried: true });
    }
  }

  let reserve = isRecipientPolicy(policy) ? policy.reserve : undefined;
  let reserveOutcome: ReserveOutcome | undefined;
  if (v5?.sealedReserve) {
    reserveOutcome = await judgeReserve(v5, release, verifier, opener);
    if (!add("reserve-judged", reserveOutcome.status !== "unresolved", "the sealed reserve cannot be opened without a recipient's key")) return { ok: false, checks, bids, reserve: reserveOutcome };
    // An invalid sealed reserve binds the organiser to the best bid: it is judged as no reserve.
    if (reserveOutcome.status === "valid") reserve = reserveOutcome.amount;
  }
  const shown = reserveOutcome ? { reserve: reserveOutcome } : {};

  const valid = bids.filter((b) => b.status === "valid");
  if (valid.length === 0) return { ok: true, checks, bids, ...shown };
  const top = best(valid, release, lowest);
  const winnerOf = (b: BidOutcome) => ({ submitter: b.submitter, envelopeId: b.envelopeId, amount: b.amount! });
  const met = reserve === undefined ? undefined : lowest ? top.amount! <= reserve : top.amount! >= reserve;
  const reserveShown = met === undefined ? {} : { reserveMet: met };
  const judgeTheAcceptance = async (): Promise<AcceptanceOutcome | undefined> => {
    if (!v5?.acceptance || !extras.acceptance) return undefined;
    const judged = await judgeAcceptance(v5, inputs, valid, top, extras.acceptance, verifier);
    if ("evidence" in judged) {
      add("acceptance-evidence", false, judged.evidence);
      return undefined;
    }
    add("acceptance-evidence", true);
    return judged;
  };
  if (met !== false) {
    if (!v5?.acceptance?.confirm) return { ok: true, checks, bids, ...shown, ...reserveShown, winner: winnerOf(top) };
    // A conditional award: the winner is final only once the organiser confirms it.
    const judged = await judgeTheAcceptance();
    if (extras.acceptance && !judged) return { ok: false, checks, bids, ...shown, ...reserveShown };
    if (judged?.status === "accepted" && judged.envelopeId === top.envelopeId) return { ok: true, checks, bids, ...shown, ...reserveShown, acceptance: judged, confirmed: true, winner: winnerOf(top) };
    const lapsed = judged?.status === "accepted" ? { ...judged, status: "invalid" as const, reason: "a conditional award is confirmed by accepting the winning bid, not another" } : judged;
    return { ok: true, checks, bids, ...shown, ...reserveShown, ...(lapsed ? { acceptance: lapsed } : {}), provisional: winnerOf(top) };
  }

  // No winner. If the terms allow it, the organiser may still accept a bid.
  const noWinner: AuctionResult = { ok: true, checks, bids, ...shown, reserveMet: false };
  const judged = await judgeTheAcceptance();
  if (extras.acceptance && !judged && v5?.acceptance) return { ...noWinner, ok: false };
  if (!judged) return noWinner;
  if (judged.status !== "accepted") return { ...noWinner, acceptance: judged };
  const accepted = valid.find((b) => b.envelopeId === judged.envelopeId)!;
  return { ...noWinner, acceptance: judged, acceptedAfterNoWinner: true, winner: winnerOf(accepted) };
}

/** The best valid bid; among equals, the lowest tie-break key. */
function best(valid: readonly BidOutcome[], release: Release, lowest: boolean): BidOutcome {
  const top = lowest ? Math.min(...valid.map((b) => b.amount!)) : Math.max(...valid.map((b) => b.amount!));
  return valid.filter((b) => b.amount === top).sort((a, b) => (tieBreakKey(release, a.envelopeId) < tieBreakKey(release, b.envelopeId) ? -1 : 1))[0]!;
}

async function judgeReserve(policy: AuctionPolicyV5, release: Release, verifier: VerifierPolicy, opener: BidOpener | undefined): Promise<ReserveOutcome> {
  const { commitment, envelope } = policy.sealedReserve!;
  const sealed = verifyEnvelope(envelope, { acceptedBeacons: verifier.acceptedBeacons, expectedRound: policy.releaseRound, expectedContext: reserveContext(policy.auctionId) });
  const failed = sealed.checks.find((c) => !c.ok);
  if (failed) return { status: "invalid", reason: `${failed.name}${failed.detail ? `: ${failed.detail}` : ""}` };
  let payload: Uint8Array | undefined;
  try {
    payload = opener ? await opener(envelope, release, verifier) : undefined;
  } catch (error) {
    if ((error as MatteringError).code === "DECRYPT_FAILED") return { status: "unresolved", reason: "cannot be opened with this key; ask a recipient for its file key" };
    return { status: "invalid", reason: `does not open: ${(error as MatteringError).code}` };
  }
  if (!payload) return { status: "unresolved", reason: "sealed to recipients, and no key to open it was given" };
  let r: Reserve;
  try {
    r = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)) as Reserve;
    if (bytesToHex(canonicalBytes(r)) !== bytesToHex(payload)) throw new Error("not canonical");
  } catch {
    return { status: "invalid", reason: "sealed payload is not a canonical reserve" };
  }
  if (!isObject(r) || !keysAre(r as unknown as Record<string, unknown>, "amount,auctionId,blinding,format") || r.format !== RESERVE_FORMAT) return { status: "invalid", reason: "sealed payload is not a reserve" };
  if (r.auctionId !== policy.auctionId) return { status: "invalid", reason: "reserve was sealed for a different auction" };
  if (!Number.isSafeInteger(r.amount)) return { status: "invalid", reason: "amount is not an integer" };
  if (!opensTo(commitment, r.amount, r.blinding)) return { status: "invalid", reason: "commitment does not match the sealed amount", amount: r.amount };
  if (r.amount < policy.minBid || r.amount > policy.maxBid) return { status: "invalid", reason: "amount is outside the permitted range", amount: r.amount };
  return { status: "valid", amount: r.amount };
}

// --- acceptance after no winner (version 5) -------------------------------------

/**
 * The statement policy an organiser accepts one bid under: derived from the
 * auction and the bid's envelope id, so its topic names the bid accepted. It
 * closes at the acceptance term's `untilRound`, so the witness refuses a late
 * one; `logFrom` is free, as the log has grown since.
 */
export function acceptancePolicy(policy: AuctionPolicyV5, envelopeId: string, logFrom: number): StatementPolicy {
  if (!policy.acceptance) throw new MatteringError("MALFORMED", "this auction has no acceptance term");
  if (!isLowerHex(envelopeId, 32)) throw new MatteringError("MALFORMED", "envelopeId: want a bid's envelope id");
  return {
    format: STATEMENT_POLICY_FORMAT,
    topic: `${ACCEPTANCE_FORMAT} ${policyHash(policy)} ${envelopeId}`,
    beacon: policy.beacon,
    closeRound: policy.acceptance.untilRound,
    releaseRound: policy.acceptance.untilRound + 1,
    witness: policy.witness,
    origin: policy.origin,
    logFrom,
    cosigners: policy.cosigners,
    cosignerThreshold: policy.cosignerThreshold,
  };
}

/** The text of an acceptance of one bid, as canonical JSON: what the organiser seals under its acceptance policy. Its content is not what is judged; the policy names the bid. */
export function acceptanceText(policy: AuctionPolicyV5, envelopeId: string): string {
  return new TextDecoder().decode(canonicalBytes({ format: ACCEPTANCE_FORMAT, auction: policyHash(policy), envelopeId }));
}

/**
 * Find the organiser's acceptance in a proof, checked against the auction's
 * own (already verified) evidence: the bid it names and the round by which
 * it was proven, or why the proof does not hold, or that there is none.
 */
export function acceptanceInProof(policy: AuctionPolicyV5, inputs: AuctionInputs, proof: AcceptanceProof): { envelopeId: string; round: number } | { none: true } | { invalid: string } | { evidence: string } {
  const term = policy.acceptance;
  if (!term) return { evidence: "the auction has no acceptance term" };
  let note;
  let body;
  try {
    note = parseNote(proof.checkpoint);
    body = parseCheckpointText(note.text);
  } catch {
    return { evidence: "the acceptance checkpoint is malformed" };
  }
  if (body.origin !== policy.origin) return { evidence: "the acceptance checkpoint is for a different log" };
  if (!verifyNoteSignature(note, { name: policy.origin, type: SIGNATURE_ED25519, publicKey: policy.witness })) return { evidence: "the acceptance checkpoint is not signed by the witness" };
  // The stretch of log after the auction's close, added to the auction's own log, must give the checkpoint's root.
  const closing = inputs.closing;
  const span = closing.size - policy.logFrom;
  const after = Array.isArray(proof.entries) ? proof.entries : [];
  if (body.size !== closing.size + after.length) return { evidence: "the acceptance proof's log does not reach the checkpoint" };
  let root: Uint8Array | undefined;
  try {
    const leaves = [...inputs.entries.slice(0, span), ...after].map((e) => leafHash(submissionLeaf(e)));
    root = rootFromCompactRange((inputs.prefix ?? []).map((p) => hexToBytes(p)), policy.logFrom, leaves);
  } catch {
    root = undefined;
  }
  if (!root || bytesToHex(root) !== body.root) return { evidence: "the acceptance proof's log is not the one the checkpoint signs" };
  // The cosigners date the checkpoint: enough of them must have seen it before the window closed.
  const deadline = timeOfRound(policy.beacon, term.untilRound);
  const times = policy.cosigners.map((vkey) => cosignatureTime(note, parseVkey(vkey))).filter((t): t is number => t !== undefined && t < deadline).sort((a, b) => a - b);
  if (times.length < policy.cosignerThreshold) return { evidence: `the acceptance checkpoint has ${times.length} cosignature(s) before the window closed; the policy requires ${policy.cosignerThreshold}` };
  const round = policy.cosignerThreshold === 0 ? policy.releaseRound : Math.max(policy.releaseRound, firstRoundAtOrAfter(policy.beacon, times[policy.cosignerThreshold - 1]!));
  // The organiser's first entry after the close is its acceptance, whatever it is.
  const first = after.find((e) => isSubmission(e) && e.submitter === term.organiser);
  if (!first || !isSubmission(first)) return { none: true };
  if (!verifySubmissionSignature(first)) return { evidence: "the organiser's entry is not signed by its key" };
  let given: string;
  try {
    given = statementPolicyHash(proof.policy);
  } catch {
    return { evidence: "the acceptance policy is malformed" };
  }
  if (given !== first.policyHash) return { evidence: "the policy supplied is not the one the organiser's first entry names" };
  const [format, auction, envelopeId, ...rest] = proof.policy.topic.split(" ");
  if (format !== ACCEPTANCE_FORMAT || auction !== policyHash(policy) || rest.length > 0 || !isLowerHex(envelopeId, 32)) return { invalid: "the organiser's first entry after the close is not an acceptance of this auction" };
  const want = bytesToHex(canonicalBytes(acceptancePolicy(policy, envelopeId!, proof.policy.logFrom)));
  if (bytesToHex(canonicalBytes(proof.policy)) !== want) return { invalid: "the organiser's first entry is under a policy that is not this auction's acceptance policy" };
  return { envelopeId: envelopeId!, round };
}

async function judgeAcceptance(policy: AuctionPolicyV5, inputs: AuctionInputs, valid: readonly BidOutcome[], top: BidOutcome, proof: AcceptanceProof, _verifier: VerifierPolicy): Promise<AcceptanceOutcome | { evidence: string }> {
  const found = acceptanceInProof(policy, inputs, proof);
  if ("evidence" in found) return found;
  if ("none" in found) return { status: "none" };
  if ("invalid" in found) return { status: "invalid", reason: found.invalid };
  const bid = valid.find((b) => b.envelopeId === found.envelopeId);
  if (!bid) return { status: "invalid", reason: "the acceptance names no valid bid of this auction", envelopeId: found.envelopeId };
  if (policy.acceptance!.which === "best" && bid !== top) return { status: "invalid", reason: "the terms allow only the best bid to be accepted", envelopeId: bid.envelopeId };
  return { status: "accepted", envelopeId: bid.envelopeId, round: found.round };
}

/** The envelope supplied for `id`, if and only if it really is that envelope. */
export function suppliedEnvelope(envelopes: ReadonlyMap<string, Envelope>, id: string): Envelope | undefined {
  const envelope = envelopes.get(id);
  try {
    return envelope && envelopeId(envelope) === id ? envelope : undefined;
  } catch {
    return undefined;
  }
}

/** Does a result announced by someone else match what the evidence gives? */
export function sameOutcome(result: AuctionResult, claimed: { submitter: string; amount: number } | undefined): boolean {
  if (!result.ok) return false;
  if (!result.winner || !claimed) return result.winner === undefined && claimed === undefined;
  return result.winner.submitter === claimed.submitter && result.winner.amount === claimed.amount;
}

