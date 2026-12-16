/**
 * The agreement record (docs/agreement-record.md; protocol.md, section 12):
 * one signed, checkable record of what was agreed in a session. It names the
 * parties and their organisations, the term sheet and the buyer's choices,
 * the price and how it was reached, when, and under which rules; never a
 * limit, a mandate's opening, the seller's room per option, a rule set's
 * content or a losing bid.
 *
 * Checking has three levels: signed (the issuer stated it), consistent (it
 * describes a real session in the evidence, without opening anything), and
 * re-judged (the deciding round, opened, gives the same price).
 */
import { bytesToHex } from "@noble/hashes/utils";
import { AUCTION_POLICY_FORMAT_V5, acceptanceInProof, type AcceptanceProof, type AnyAuctionPolicy, type AuctionExtras, type AuctionInputs, type AuctionPolicyV5, type AuctionResult, type BidOpener, policyHash as auctionPolicyHash, verifyAuction } from "./auction.ts";
import { isLowerHex, timeOfRound, type BeaconInfo } from "./beacon.ts";
import { canonicalBytes, hashCanonical } from "./canonical.ts";
import { MatteringError } from "./errors.ts";
import type { Mandate, MandateStatus } from "./mandate.ts";
import { negotiationPolicyHash, NEGOTIATION_RULES, type NegotiationPolicy, type NegotiationRule, type Side } from "./negotiation-policy.ts";
import { verifyNegotiation, verifyNegotiationStep, withFileKeys, type OfferOpener, type StepInputs } from "./negotiation.ts";
import { isDomain, type OrganisationCheck } from "./organisation.ts";
import { bidOpenerWithFileKeys } from "./recipient-seal.ts";
import type { Check, VerifierPolicy } from "./seal.ts";
import { signCanonical, verifyCanonical, type KeyPair } from "./signing.ts";
import { adjustedPrice, assertTermSheet, choicesProblem, termSheetHash, type TermChoices, type TermSheet } from "./terms.ts";

export const AGREEMENT_FORMAT = "mattering.agreement/1";
/** The label of `agreementHash`, which the issuer signs. */
export const AGREEMENT_LABEL = "mattering/agreement/v1";
/** The label a party's acceptance signs. */
export const ACCEPTANCE_LABEL = "mattering/agreement-acceptance/v1";
/** The label of a mandate's hash, as a record names it. */
export const MANDATE_HASH_LABEL = "mattering/mandate-hash/v1";
export const AGREEMENT_LIMITS = { maxBytes: 64 * 1024, maxRounds: 50, maxText: 200, maxKind: 40, maxReferences: 10 } as const;

const AUCTION_RULES = ["highest-bid", "lowest-bid"] as const;
const PRICED_RULES: readonly string[] = ["midpoint-then-options", "midpoint-per-option"];
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export type AgreementMechanism = "negotiation" | "sealed-bid-auction";
export type AgreementRole = "buyer" | "seller" | "organiser" | "winner";
export type Authority = "within" | "beyond" | "undisclosed";

export interface AgreementOrganisation {
  /** The organisation key that signed the party's mandate. */
  key: string;
  /** The organisation's name, in its own words, from the mandate. */
  name: string;
  /** The domain the mandate names, if any. */
  domain?: string;
  /** The issuer's check of the domain: where the key was found, and when. */
  check?: { foundIn: "well-known" | "dns"; at: string };
}

export interface AgreementParty {
  role: AgreementRole;
  /** The name the party gave, in its own words. */
  label: string;
  /** The agent key that signed its offers or bids. Absent only for an auction's organiser, which signs nothing. */
  signer?: string;
  /** The hash of the public mandate it carried (`mandateHash`). */
  mandate?: string;
  organisation?: AgreementOrganisation;
  /** Whether the agreed price was within the mandate, as far as the issuer could judge it. Never the limit itself. */
  authority?: Authority;
}

export interface AgreementPrice {
  unit: string;
  /** The agreed unit price: the adjusted price where the sheet has options; an auction's winning amount. */
  price: number;
  base?: number;
  sellerPrice?: number;
  basisPoints?: number;
  perUnit?: number;
  atFloor?: boolean;
}

export interface Acceptance {
  role: AgreementRole;
  /** The party's organisation key, which signs. */
  organisation: string;
  signature: string;
}

/** A record before it is signed. */
export interface AgreementBody {
  format: typeof AGREEMENT_FORMAT;
  session: { id: string; mechanism: AgreementMechanism; rule: NegotiationRule | "highest-bid" | "lowest-bid"; rounds: string[]; origin: string };
  terms: { termSheet: string; sheet: TermSheet; choices?: TermChoices };
  price: AgreementPrice;
  parties: AgreementParty[];
  agreedAt: { round: number; beaconRound: number; time: string };
  /** Per side, the hash of the rule set version that set its range and limits; only where that side turned it on. */
  rules?: { by: Side; hash: string }[];
  references?: { by: AgreementRole; kind: string; id: string }[];
  supersedes?: string;
  issuer: { key: string; name: string };
}

export interface AgreementRecord extends AgreementBody {
  signature: string;
  acceptances?: Acceptance[];
}

const fail = (path: string, problem: string): never => {
  throw new MatteringError("MALFORMED", `agreement.${path}: ${problem}`);
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number = AGREEMENT_LIMITS.maxText): v is string => typeof v === "string" && v.length > 0 && v.length <= max && v.trim() === v;
const whole = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && (v as number) >= min;
function onlyKeys(path: string, v: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  for (const k of required) if (!(k in v)) fail(path, `missing ${k}`);
  const extra = Object.keys(v).filter((k) => !required.includes(k) && !optional.includes(k));
  if (extra.length) fail(path, `unexpected field ${extra.sort().join(", ")}`);
}

/** The scheduled time of a beacon round, as a record states it. */
export function roundTime(beacon: BeaconInfo, round: number): string {
  return new Date(timeOfRound(beacon, round) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** The hash a record uses to name a public mandate. */
export function mandateHash(mandate: Mandate): string {
  return bytesToHex(hashCanonical(MANDATE_HASH_LABEL, mandate));
}

function assertParty(path: string, p: unknown, mechanism: AgreementMechanism): asserts p is AgreementParty {
  if (!isObject(p)) return fail(path, "want an object");
  onlyKeys(path, p, ["role", "label"], ["signer", "mandate", "organisation", "authority"]);
  const roles = mechanism === "negotiation" ? ["buyer", "seller"] : ["organiser", "winner"];
  if (!roles.includes(p.role as string)) fail(`${path}.role`, `want one of ${roles.join(", ")}`);
  if (!text(p.label)) fail(`${path}.label`, `want a name of 1 to ${AGREEMENT_LIMITS.maxText} characters`);
  if (p.role === "organiser") {
    for (const k of ["signer", "mandate", "authority"]) if (k in p) fail(path, `an auction's organiser has no ${k}`);
  } else if (!isLowerHex(p.signer, 32)) fail(`${path}.signer`, "want an Ed25519 public key");
  if ("mandate" in p && !isLowerHex(p.mandate, 32)) fail(`${path}.mandate`, "want a mandate hash");
  if ("authority" in p && !["within", "beyond", "undisclosed"].includes(p.authority as string)) fail(`${path}.authority`, "want within, beyond or undisclosed");
  if ("authority" in p && !("mandate" in p)) fail(`${path}.authority`, "only a party with a mandate has an authority");
  if ("organisation" in p) {
    const o = p.organisation;
    if (!isObject(o)) return fail(`${path}.organisation`, "want an object");
    if (!("mandate" in p)) fail(`${path}.organisation`, "comes from the party's mandate, and it has none");
    onlyKeys(`${path}.organisation`, o, ["key", "name"], ["domain", "check"]);
    if (!isLowerHex(o.key, 32)) fail(`${path}.organisation.key`, "want an Ed25519 public key");
    if (!text(o.name)) fail(`${path}.organisation.name`, `want a name of 1 to ${AGREEMENT_LIMITS.maxText} characters`);
    if ("domain" in o && !isDomain(o.domain)) fail(`${path}.organisation.domain`, "want a host name");
    if ("check" in o) {
      const c = o.check;
      if (!("domain" in o)) fail(`${path}.organisation.check`, "only a domain is checked");
      if (!isObject(c)) return fail(`${path}.organisation.check`, "want an object");
      onlyKeys(`${path}.organisation.check`, c, ["foundIn", "at"]);
      if (c.foundIn !== "well-known" && c.foundIn !== "dns") fail(`${path}.organisation.check.foundIn`, "want well-known or dns");
      if (typeof c.at !== "string" || !TIME.test(c.at)) fail(`${path}.organisation.check.at`, "want a UTC time such as 2027-01-14T09:30:00Z");
    }
  }
}

/**
 * Check a record's form, strictly: every field, the sheet against its hash,
 * the buyer's choices against the sheet, and the price breakdown's
 * arithmetic. Says nothing about the signature (`verifyAgreement` checks it).
 */
export function assertAgreement(record: unknown, options: { signed?: boolean } = {}): asserts record is AgreementRecord {
  const signed = options.signed ?? true;
  if (!isObject(record)) return fail("$", "want an object");
  onlyKeys("$", record, ["format", "session", "terms", "price", "parties", "agreedAt", "issuer", ...(signed ? ["signature"] : [])], ["rules", "references", "supersedes", ...(signed ? ["acceptances"] : [])]);
  if (record.format !== AGREEMENT_FORMAT) fail("format", `want ${AGREEMENT_FORMAT}`);

  const s = record.session;
  if (!isObject(s)) return fail("session", "want an object");
  onlyKeys("session", s, ["id", "mechanism", "rule", "rounds", "origin"]);
  if (!text(s.id)) fail("session.id", "want the session's id");
  if (s.mechanism !== "negotiation" && s.mechanism !== "sealed-bid-auction") fail("session.mechanism", "want negotiation or sealed-bid-auction");
  const mechanism = s.mechanism as AgreementMechanism;
  const rules: readonly string[] = mechanism === "negotiation" ? NEGOTIATION_RULES : AUCTION_RULES;
  if (!rules.includes(s.rule as string)) fail("session.rule", `want one of ${rules.join(", ")}`);
  if (!Array.isArray(s.rounds) || s.rounds.length < 1 || s.rounds.length > AGREEMENT_LIMITS.maxRounds || !s.rounds.every((h) => isLowerHex(h, 32))) fail("session.rounds", "want each round's policy hash, in order");
  // An auction has one round, or two when the second is a best-and-final round that follows the first (policy version 5).
  if (mechanism === "sealed-bid-auction" && (s.rounds as unknown[]).length > 2) fail("session.rounds", "an auction has one round, or two with a best-and-final round");
  if (!text(s.origin)) fail("session.origin", "want the witness log's origin");

  const t = record.terms;
  if (!isObject(t)) return fail("terms", "want an object");
  onlyKeys("terms", t, ["termSheet", "sheet"], ["choices"]);
  if (!isLowerHex(t.termSheet, 32)) fail("terms.termSheet", "want a term sheet hash");
  try {
    assertTermSheet(t.sheet);
  } catch (error) {
    fail("terms.sheet", (error as Error).message);
  }
  const sheet = t.sheet as TermSheet;
  if (termSheetHash(sheet) !== t.termSheet) fail("terms.sheet", "does not hash to terms.termSheet");
  const priced = PRICED_RULES.includes(s.rule as string);
  if (priced !== "choices" in t) fail("terms.choices", priced ? `${s.rule as string} needs the buyer's choices` : "only priced options have choices");
  if (priced) {
    const problem = choicesProblem(sheet, t.choices);
    if (problem) fail("terms.choices", problem);
  }

  const p = record.price;
  if (!isObject(p)) return fail("price", "want an object");
  const breakdown = priced ? ["base", "basisPoints", "perUnit", "atFloor", ...(s.rule === "midpoint-per-option" ? ["sellerPrice"] : [])] : [];
  onlyKeys("price", p, ["unit", "price", ...breakdown]);
  if (!text(p.unit)) fail("price.unit", "want the price unit");
  if (!whole(p.price)) fail("price.price", "want a whole number, at least 0");
  if (priced) {
    if (!whole(p.base)) fail("price.base", "want a whole number, at least 0");
    if (s.rule === "midpoint-per-option" && !whole(p.sellerPrice)) fail("price.sellerPrice", "want a whole number, at least 0");
    const worked = adjustedPrice(sheet, p.base as number, t.choices as TermChoices);
    if (worked.price !== p.price || worked.basisPoints !== p.basisPoints || worked.perUnit !== p.perUnit || worked.atFloor !== p.atFloor) {
      fail("price", `the base price ${p.base as number} with these choices gives ${worked.price} (${worked.basisPoints} basis points, ${worked.perUnit} per unit${worked.atFloor ? ", at the floor" : ""})`);
    }
  }

  const parties = record.parties;
  if (!Array.isArray(parties) || parties.length !== 2) fail("parties", "want two parties");
  (parties as unknown[]).forEach((party, i) => assertParty(`parties[${i}]`, party, mechanism));
  const roles = (parties as AgreementParty[]).map((x) => x.role).sort().join(",");
  if (roles !== (mechanism === "negotiation" ? "buyer,seller" : "organiser,winner")) fail("parties", mechanism === "negotiation" ? "want the buyer and the seller" : "want the organiser and the winner");

  const a = record.agreedAt;
  if (!isObject(a)) return fail("agreedAt", "want an object");
  onlyKeys("agreedAt", a, ["round", "beaconRound", "time"]);
  if (a.round !== (s.rounds as unknown[]).length) fail("agreedAt.round", "want the last round's number: the round that produced the agreement");
  if (!whole(a.beaconRound, 1)) fail("agreedAt.beaconRound", "want the release round");
  if (typeof a.time !== "string" || !TIME.test(a.time)) fail("agreedAt.time", "want a UTC time such as 2027-01-14T09:30:00Z");

  if ("rules" in record) {
    const r = record.rules;
    if (mechanism !== "negotiation") fail("rules", "only a negotiation's sides name rule sets");
    if (!Array.isArray(r) || r.length < 1 || r.length > 2) fail("rules", "want one entry per side that names its rule set");
    const seen = new Set<string>();
    (r as unknown[]).forEach((x, i) => {
      if (!isObject(x)) return fail(`rules[${i}]`, "want an object");
      onlyKeys(`rules[${i}]`, x, ["by", "hash"]);
      if (x.by !== "buyer" && x.by !== "seller") fail(`rules[${i}].by`, "want buyer or seller");
      if (seen.has(x.by as string)) fail(`rules[${i}].by`, "one entry per side");
      seen.add(x.by as string);
      if (!isLowerHex(x.hash, 32)) fail(`rules[${i}].hash`, "want a rule set hash");
    });
  }
  if ("references" in record) {
    const r = record.references;
    if (!Array.isArray(r) || r.length < 1 || r.length > AGREEMENT_LIMITS.maxReferences) fail("references", `want 1 to ${AGREEMENT_LIMITS.maxReferences} references`);
    (r as unknown[]).forEach((x, i) => {
      if (!isObject(x)) return fail(`references[${i}]`, "want an object");
      onlyKeys(`references[${i}]`, x, ["by", "kind", "id"]);
      if (!(parties as AgreementParty[]).some((q) => q.role === x.by)) fail(`references[${i}].by`, "want a party's role");
      if (!text(x.kind, AGREEMENT_LIMITS.maxKind)) fail(`references[${i}].kind`, `want 1 to ${AGREEMENT_LIMITS.maxKind} characters`);
      if (!text(x.id)) fail(`references[${i}].id`, `want 1 to ${AGREEMENT_LIMITS.maxText} characters`);
    });
  }
  if ("supersedes" in record && !isLowerHex(record.supersedes, 32)) fail("supersedes", "want an agreement hash");

  const issuer = record.issuer;
  if (!isObject(issuer)) return fail("issuer", "want an object");
  onlyKeys("issuer", issuer, ["key", "name"]);
  if (!isLowerHex(issuer.key, 32)) fail("issuer.key", "want an Ed25519 public key");
  if (!text(issuer.name)) fail("issuer.name", `want a name of 1 to ${AGREEMENT_LIMITS.maxText} characters`);

  if (signed && !isLowerHex(record.signature, 64)) fail("signature", "want an Ed25519 signature");
  if ("acceptances" in record) {
    const list = record.acceptances;
    if (!Array.isArray(list) || list.length < 1 || list.length > 2) fail("acceptances", "want one or two acceptances");
    const seen = new Set<string>();
    (list as unknown[]).forEach((x, i) => {
      if (!isObject(x)) return fail(`acceptances[${i}]`, "want an object");
      onlyKeys(`acceptances[${i}]`, x, ["role", "organisation", "signature"]);
      const party = (parties as AgreementParty[]).find((q) => q.role === x.role);
      if (!party?.organisation) fail(`acceptances[${i}].role`, "want a party with an organisation");
      if (seen.has(x.role as string)) fail(`acceptances[${i}].role`, "one acceptance per party");
      seen.add(x.role as string);
      if (x.organisation !== party!.organisation!.key) fail(`acceptances[${i}].organisation`, "want that party's organisation key");
      if (!isLowerHex(x.signature, 64)) fail(`acceptances[${i}].signature`, "want an Ed25519 signature");
    });
  }
  if (canonicalBytes(record).length > AGREEMENT_LIMITS.maxBytes) fail("$", `over ${AGREEMENT_LIMITS.maxBytes} bytes`);
}

/** The record without its signature and acceptances: what is hashed and signed. */
export function agreementBody(record: AgreementBody | AgreementRecord): AgreementBody {
  const { signature: _s, acceptances: _a, ...body } = record as AgreementRecord;
  return body;
}

/** The record's identifier, and what the issuer signs: `H("mattering/agreement/v1", canonical(record without signature and acceptances))`. */
export function agreementHash(record: AgreementBody | AgreementRecord): string {
  return bytesToHex(hashCanonical(AGREEMENT_LABEL, agreementBody(record)));
}

/** Sign a record as its issuer. The key must be the one the record names. */
export function signAgreement(body: AgreementBody, issuer: KeyPair): AgreementRecord {
  const plain = agreementBody(body);
  assertAgreement(plain, { signed: false });
  if (plain.issuer.key !== issuer.publicKey) throw new MatteringError("MALFORMED", "agreement.issuer.key: not the signing key");
  return { ...plain, signature: signCanonical(AGREEMENT_LABEL, plain, issuer.secretKey) };
}

/** A party's acceptance: its organisation key's signature over the record's hash and its role. Added to `acceptances`; the hash does not change. */
export function acceptAgreement(record: AgreementRecord, role: AgreementRole, organisation: KeyPair): Acceptance {
  assertAgreement(record);
  const party = record.parties.find((p) => p.role === role);
  if (party?.organisation?.key !== organisation.publicKey) throw new MatteringError("MALFORMED", `acceptance: not the ${role}'s organisation key`);
  return { role, organisation: organisation.publicKey, signature: signCanonical(ACCEPTANCE_LABEL, { agreement: agreementHash(record), role, organisation: organisation.publicKey }, organisation.secretKey) };
}

// --- building a record from a judged session ---------------------------------------------------

/** What the issuer adds to what the evidence gives. */
export interface AgreementDetails {
  sessionId: string;
  /** The names the parties gave. */
  labels: Partial<Record<AgreementRole, string>>;
  /** The issuer's domain checks, by role. Only a check that passed, for the mandate's own domain and key, is recorded. */
  checks?: Partial<Record<Side, OrganisationCheck>>;
  /** What the issuer could judge of each side's authority (server-sealed: within or beyond). Others are undisclosed. */
  authority?: Partial<Record<Side, MandateStatus>>;
  rules?: { by: Side; hash: string }[];
  references?: { by: AgreementRole; kind: string; id: string }[];
  supersedes?: string;
  issuer: { key: string; name: string };
}

function organisationOf(mandate: Mandate, check: OrganisationCheck | undefined): AgreementOrganisation {
  const domain = "domain" in mandate && mandate.domain ? mandate.domain : undefined;
  const ok = check && domain && check.ok && check.domain === domain && check.key === mandate.organisation && check.via;
  return {
    key: mandate.organisation,
    name: mandate.organisationName,
    ...(domain ? { domain } : {}),
    ...(ok ? { check: { foundIn: check.via!, at: new Date(check.checkedAt).toISOString().replace(/\.\d{3}Z$/, "Z") } } : {}),
  };
}

const authorityOf = (status: MandateStatus | undefined): Authority => (status === "within" || status === "beyond" ? status : "undisclosed");

function extras(d: AgreementDetails): Pick<AgreementBody, "rules" | "references" | "supersedes" | "issuer"> {
  return { ...(d.rules?.length ? { rules: d.rules } : {}), ...(d.references?.length ? { references: d.references } : {}), ...(d.supersedes ? { supersedes: d.supersedes } : {}), issuer: d.issuer };
}

/**
 * Build the record of a negotiation that ended in a deal, by judging it:
 * every step, with the sheet, opened with `opener`. Throws if the evidence
 * does not check out or there was no deal. The result is unsigned.
 */
export async function negotiationAgreement(steps: readonly StepInputs[], sheet: TermSheet, opener: OfferOpener, verifier: VerifierPolicy, details: AgreementDetails): Promise<AgreementBody> {
  const withSheet = steps.map((s) => ({ ...s, termSheet: sheet }));
  const result = await verifyNegotiation(withSheet, opener, verifier);
  if (!result.ok || !result.outcome) throw new MatteringError("MALFORMED", `the negotiation does not check out: ${result.problem ?? "unknown"}`);
  const o = result.outcome;
  if (!o.deal) throw new MatteringError("MALFORMED", "the negotiation ended without a deal: there is no agreement to record");
  const last = steps.at(-1)!.policy;
  const priced = PRICED_RULES.includes(last.rule);
  const party = (side: Side): AgreementParty => {
    const p = last[side];
    return {
      role: side,
      label: details.labels[side] ?? side,
      signer: p.signer,
      ...(p.mandate ? { mandate: mandateHash(p.mandate), organisation: organisationOf(p.mandate, details.checks?.[side]), authority: authorityOf(details.authority?.[side]) } : {}),
    };
  };
  const body: AgreementBody = {
    format: AGREEMENT_FORMAT,
    session: { id: details.sessionId, mechanism: "negotiation", rule: last.rule, rounds: steps.map((s) => negotiationPolicyHash(s.policy)), origin: last.origin },
    terms: { termSheet: termSheetHash(sheet), sheet, ...(priced ? { choices: o.options! } : {}) },
    price: { unit: last.unit, price: o.price, ...(priced ? { base: o.basePrice!, ...(last.rule === "midpoint-per-option" ? { sellerPrice: o.sellerOffer } : {}), basisPoints: o.basisPoints!, perUnit: o.perUnit!, atFloor: o.atFloor! } : {}) },
    parties: [party("buyer"), party("seller")],
    agreedAt: { round: steps.length, beaconRound: last.releaseRound, time: roundTime(last.beacon, last.releaseRound) },
    ...extras(details),
  };
  assertAgreement(body, { signed: false });
  return body;
}

/**
 * Build the record of a sealed-bid auction with a winner, by judging it.
 * Throws if the evidence does not check out, the policy names no term sheet
 * or unit (version 4 policies do), or there is no winner.
 */
/**
 * The record of an auction's deal. For version 5, `evidence` carries the
 * auction a best-and-final round follows (its policy hash becomes round 1 of
 * the record) and the proof of the organiser's acceptance: of a bid after no
 * winner, or confirming the winner. The record is then agreed at the round by
 * which the acceptance was proven.
 */
export async function auctionAgreement(inputs: AuctionInputs, sheet: TermSheet, opener: BidOpener, verifier: VerifierPolicy, details: AgreementDetails, evidence: AuctionExtras = {}): Promise<AgreementBody> {
  const policy = inputs.policy;
  if (!("unit" in policy) || !policy.termSheet) throw new MatteringError("MALFORMED", "an agreement record needs an auction policy that names its unit and term sheet (version 4)");
  const result = await verifyAuction(inputs, verifier, opener, evidence);
  if (!result.ok) throw new MatteringError("MALFORMED", `the auction does not check out: ${result.checks.find((c) => !c.ok)?.name ?? "a bid could not be judged"}`);
  if (!result.winner) throw new MatteringError("MALFORMED", "the auction has no winner: there is no agreement to record");
  const body: AgreementBody = {
    format: AGREEMENT_FORMAT,
    session: { id: details.sessionId, mechanism: "sealed-bid-auction", rule: policy.rule, rounds: auctionRounds(policy), origin: policy.origin },
    terms: { termSheet: termSheetHash(sheet), sheet },
    price: { unit: policy.unit, price: result.winner.amount },
    parties: [
      { role: "organiser", label: details.labels.organiser ?? "organiser" },
      { role: "winner", label: details.labels.winner ?? "winner", signer: result.winner.submitter },
    ],
    agreedAt: { round: auctionRounds(policy).length, beaconRound: agreedRound(policy, result), time: roundTime(policy.beacon, agreedRound(policy, result)) },
    ...extras(details),
  };
  assertAgreement(body, { signed: false });
  return body;
}

/** The record's rounds: the auction followed, if any, then this one. */
function auctionRounds(policy: AnyAuctionPolicy): string[] {
  const follows = policy.format === AUCTION_POLICY_FORMAT_V5 ? policy.follows : undefined;
  return follows ? [follows.policyHash, auctionPolicyHash(policy)] : [auctionPolicyHash(policy)];
}

/** When the deal is proven: the release, or, when the organiser accepted a bid, the round by which its acceptance was proven. */
function agreedRound(policy: AnyAuctionPolicy, result: Pick<AuctionResult, "acceptedAfterNoWinner" | "confirmed" | "acceptance">): number {
  return (result.acceptedAfterNoWinner || result.confirmed) && result.acceptance?.round !== undefined ? result.acceptance.round : policy.releaseRound;
}

// --- checking a record ---------------------------------------------------------------------

/** The session's evidence, as the platform's evidence bundle carries it. */
export interface AgreementEvidence {
  /** Every round's inputs: the policy, the log entries, the closing and witnessed checkpoints, the release, the envelopes. */
  rounds: readonly unknown[];
  /** The file keys of the deciding round's offers or bids, by envelope id: what level 3 needs (the audit pack). */
  fileKeys?: Readonly<Record<string, string>>;
  /** Auctions whose organiser accepted a bid (policy version 5): the proof of its acceptance. */
  acceptance?: AcceptanceProof;
}

export interface AgreementVerification {
  /** No check failed. */
  ok: boolean;
  /** The highest level every check passed: 0 (not even signed), 1 signed, 2 consistent with the evidence, 3 re-judged. */
  level: 0 | 1 | 2 | 3;
  checks: Check[];
  /** The record's hash, if its form is valid. */
  agreementHash?: string;
  /** Given trusted issuer keys: whether the issuer is one of them. */
  issuerTrusted?: boolean;
  /** Each acceptance, by role: whether its signature holds. */
  acceptances: { role: AgreementRole; ok: boolean }[];
  /** Why it is not ok, in a line. */
  problem?: string;
}

/**
 * Check an agreement record, as far as what is given allows: its form and the
 * issuer's signature (level 1); with the session's evidence, that it
 * describes that session (level 2); with the deciding round's file keys too,
 * that the round, opened and judged, gives the same agreement (level 3).
 */
export async function verifyAgreement(record: unknown, options: { verifier: VerifierPolicy; evidence?: AgreementEvidence; trustedIssuers?: readonly string[] }): Promise<AgreementVerification> {
  const checks: Check[] = [];
  const acceptances: AgreementVerification["acceptances"] = [];
  let level: AgreementVerification["level"] = 0;
  const done = (extra: Partial<AgreementVerification> = {}): AgreementVerification => {
    const failed = checks.find((c) => !c.ok);
    return { ok: !failed, level, checks, acceptances, ...extra, ...(failed ? { problem: `${failed.name}${failed.detail ? `: ${failed.detail}` : ""}` } : {}) };
  };
  const add = (name: string, ok: boolean, detail?: string): boolean => {
    checks.push(ok || detail === undefined ? { name, ok } : { name, ok, detail });
    return ok;
  };

  // Level 1: the form, and the issuer's signature.
  try {
    assertAgreement(record);
    add("agreement-well-formed", true);
  } catch (error) {
    add("agreement-well-formed", false, (error as Error).message);
    return done();
  }
  const hash = agreementHash(record);
  const body = agreementBody(record);
  const trusted = options.trustedIssuers ? { issuerTrusted: options.trustedIssuers.includes(record.issuer.key) } : {};
  for (const a of record.acceptances ?? []) acceptances.push({ role: a.role, ok: verifyCanonical(ACCEPTANCE_LABEL, { agreement: hash, role: a.role, organisation: a.organisation }, a.signature, a.organisation) });
  if (!add("issuer-signature", verifyCanonical(AGREEMENT_LABEL, body, record.signature, record.issuer.key))) return done({ agreementHash: hash, ...trusted });
  if (acceptances.some((a) => !a.ok)) {
    add("acceptances", false, `the ${acceptances.filter((a) => !a.ok).map((a) => a.role).join(" and ")}'s acceptance does not verify`);
    return done({ agreementHash: hash, ...trusted });
  }
  level = 1;
  if (!options.evidence) return done({ agreementHash: hash, ...trusted });

  // Level 2: the session in the evidence is the one the record describes.
  const consistent = record.session.mechanism === "negotiation" ? await negotiationConsistent(record, options.evidence, options.verifier, add) : await auctionConsistent(record, options.evidence, options.verifier, add);
  if (!consistent) return done({ agreementHash: hash, ...trusted });
  level = 2;
  if (!options.evidence.fileKeys) return done({ agreementHash: hash, ...trusted });

  // Level 3: the deciding round, opened, gives the same agreement.
  const rejudged = record.session.mechanism === "negotiation" ? await negotiationRejudged(record, options.evidence, options.verifier, add) : await auctionRejudged(record, options.evidence, options.verifier, add);
  if (rejudged) level = 3;
  return done({ agreementHash: hash, ...trusted });
}

type Add = (name: string, ok: boolean, detail?: string) => boolean;

const noOpener: OfferOpener = async () => undefined;

async function negotiationConsistent(record: AgreementRecord, evidence: AgreementEvidence, verifier: VerifierPolicy, add: Add): Promise<boolean> {
  const steps = evidence.rounds as StepInputs[];
  if (!add("rounds", steps.length === record.session.rounds.length, `the evidence has ${steps.length} rounds, the record ${record.session.rounds.length}`)) return false;
  let previous = "";
  for (const [i, inputs] of steps.entries()) {
    const policy = inputs?.policy as NegotiationPolicy | undefined;
    let hash: string;
    try {
      hash = negotiationPolicyHash(policy!);
    } catch (error) {
      return add(`round-${i + 1}-policy`, false, (error as Error).message);
    }
    if (!add(`round-${i + 1}-policy`, hash === record.session.rounds[i], "not the policy the record names")) return false;
    const p = policy!;
    if (!add(`round-${i + 1}-chain`, p.step === i + 1 && p.previous === previous && (i === 0 || p.closeRound > steps[i - 1]!.policy.releaseRound), "the rounds are not one negotiation, in order")) return false;
    previous = hash;
    const mismatch = p.negotiationId !== record.session.id ? "session id" : p.rule !== record.session.rule ? "rule" : p.origin !== record.session.origin ? "log origin" : p.termSheet !== record.terms.termSheet ? "term sheet" : p.unit !== record.price.unit ? "unit" : undefined;
    if (!add(`round-${i + 1}-terms`, !mismatch, `the policy's ${mismatch} is not the record's`)) return false;
    for (const side of ["buyer", "seller"] as const) {
      const party = record.parties.find((q) => q.role === side)!;
      const mandate = p[side].mandate;
      const org = party.organisation;
      const same = p[side].signer === party.signer && (mandate ? party.mandate === mandateHash(mandate) && org?.key === mandate.organisation && org.name === mandate.organisationName && (org.domain ?? "") === (("domain" in mandate && mandate.domain) || "") : party.mandate === undefined);
      if (!add(`round-${i + 1}-${side}`, same, `the ${side}'s key or mandate is not the record's`)) return false;
    }
    const step = await verifyNegotiationStep({ ...inputs, termSheet: record.terms.sheet }, noOpener, verifier);
    // Nothing is opened at this level, so the offers are unresolved; every other check must pass.
    const failed = step.checks.find((c) => !c.ok && c.name !== "offers-judged");
    if (!add(`round-${i + 1}-evidence`, !failed, failed ? `${failed.name}${failed.detail ? `: ${failed.detail}` : ""}` : undefined)) return false;
  }
  const last = steps.at(-1)!.policy;
  return add("agreed-at", last.releaseRound === record.agreedAt.beaconRound && roundTime(last.beacon, last.releaseRound) === record.agreedAt.time, "the deciding round's release is not the record's time");
}

async function negotiationRejudged(record: AgreementRecord, evidence: AgreementEvidence, verifier: VerifierPolicy, add: Add): Promise<boolean> {
  const steps = (evidence.rounds as StepInputs[]).map((s) => ({ ...s, termSheet: record.terms.sheet }));
  const result = await verifyNegotiation(steps, withFileKeys(evidence.fileKeys!), verifier);
  if (!add("rejudged", result.ok && !!result.outcome, result.problem ?? "the rounds could not be judged with these file keys")) return false;
  const o = result.outcome!;
  if (!add("deal", o.deal && o.step === record.agreedAt.round, "the evidence gives no deal in the record's round")) return false;
  if (!o.deal) return false;
  const p = record.price;
  const same = o.price === p.price && (p.base === undefined || (o.basePrice === p.base && o.basisPoints === p.basisPoints && o.perUnit === p.perUnit && o.atFloor === p.atFloor && JSON.stringify(sortKeys(o.options)) === JSON.stringify(sortKeys(record.terms.choices)))) && (p.sellerPrice === undefined || o.sellerOffer === p.sellerPrice);
  return add("price", same, `the evidence gives ${o.price}${o.basePrice !== undefined ? ` from base ${o.basePrice}` : ""}, not the record's ${p.price}`);
}

async function auctionConsistent(record: AgreementRecord, evidence: AgreementEvidence, verifier: VerifierPolicy, add: Add): Promise<boolean> {
  const count = record.session.rounds.length;
  if (!add("rounds", evidence.rounds.length === count, `the evidence has ${evidence.rounds.length} rounds, the record ${count}`)) return false;
  const policies: AnyAuctionPolicy[] = [];
  for (const [i, round] of evidence.rounds.entries()) {
    const inputs = round as AuctionInputs;
    const policy = inputs?.policy as AnyAuctionPolicy | undefined;
    let hash: string;
    try {
      hash = auctionPolicyHash(policy!);
    } catch (error) {
      return add(`round-${i + 1}-policy`, false, (error as Error).message);
    }
    if (!add(`round-${i + 1}-policy`, hash === record.session.rounds[i], "not the policy the record names")) return false;
    const p = policy!;
    const mismatch = p.auctionId !== record.session.id && i === count - 1 ? "session id" : p.rule !== record.session.rule ? "rule" : p.origin !== record.session.origin ? "log origin" : !("termSheet" in p) || p.termSheet !== record.terms.termSheet ? "term sheet" : !("unit" in p) || p.unit !== record.price.unit ? "unit" : undefined;
    if (!add(`round-${i + 1}-terms`, !mismatch, `the policy's ${mismatch} is not the record's`)) return false;
    // Each round's evidence alone: bids sealed to the organiser stay unresolved without its keys, and a
    // best-and-final round cannot be judged without the one before; every other check must pass.
    const result = await verifyAuction(inputs, verifier);
    const failed = result.checks.find((c) => !c.ok && c.name !== "every-on-time-bid-judged" && c.name !== "followed-auction-supplied" && c.name !== "reserve-judged");
    if (!add(`round-${i + 1}-evidence`, !failed, failed ? `${failed.name}${failed.detail ? `: ${failed.detail}` : ""}` : undefined)) return false;
    policies.push(p);
  }
  const last = policies.at(-1)!;
  const v5 = last.format === AUCTION_POLICY_FORMAT_V5 ? (last as AuctionPolicyV5) : undefined;
  if (count === 2 && !add("follows", v5?.follows?.policyHash === record.session.rounds[0], "the second round does not follow the first")) return false;
  const winner = record.parties.find((q) => q.role === "winner")!;
  const bid = evidence.rounds.some((round) => (round as AuctionInputs).entries.some((e) => "submitter" in e && e.submitter === winner.signer && e.policyHash === auctionPolicyHash((round as AuctionInputs).policy)));
  if (!add("winner-bid", bid, "the winner's key has no bid on time in the evidence")) return false;
  // Agreed at the release, or, when the organiser accepted a bid (after no winner, or confirming the winner), by the
  // round its acceptance was proven: the acceptance must name the winner's bid.
  let at = last.releaseRound;
  if (v5?.acceptance && (v5.acceptance.confirm || record.agreedAt.beaconRound !== last.releaseRound)) {
    const found = evidence.acceptance ? acceptanceInProof(v5, evidence.rounds.at(-1) as AuctionInputs, evidence.acceptance) : undefined;
    const named = found && "envelopeId" in found ? found : undefined;
    const winners = evidence.rounds.flatMap((round) => (round as AuctionInputs).entries.filter((e) => "submitter" in e && e.submitter === winner.signer).map((e) => (e as { envelopeId: string }).envelopeId));
    const why = !found ? "the record rests on the organiser's acceptance, but the evidence has no proof of it" : "evidence" in found ? found.evidence : "invalid" in found ? found.invalid : "none" in found ? "the proof has no acceptance by the organiser" : "the acceptance names another bid than the winner's";
    if (!add("acceptance", !!named && winners.includes(named.envelopeId), why)) return false;
    at = named!.round;
  }
  return add("agreed-at", at === record.agreedAt.beaconRound && roundTime(last.beacon, at) === record.agreedAt.time, "the round's release is not the record's time");
}

async function auctionRejudged(record: AgreementRecord, evidence: AgreementEvidence, verifier: VerifierPolicy, add: Add): Promise<boolean> {
  const opener = bidOpenerWithFileKeys(evidence.fileKeys!);
  const rounds = evidence.rounds as AuctionInputs[];
  let follows: AuctionExtras["follows"];
  if (rounds.length === 2) follows = { policy: rounds[0]!.policy, result: await verifyAuction(rounds[0]!, verifier, opener) };
  const result = await verifyAuction(rounds.at(-1)!, verifier, opener, { ...(follows ? { follows } : {}), ...(evidence.acceptance ? { acceptance: evidence.acceptance } : {}) });
  if (!add("rejudged", result.ok, result.checks.find((c) => !c.ok)?.name ?? "a bid could not be judged with these file keys")) return false;
  const winner = record.parties.find((q) => q.role === "winner")!;
  return add("winner", result.winner?.submitter === winner.signer && result.winner?.amount === record.price.price, result.winner ? `the evidence gives ${result.winner.amount} to another key or at another amount` : "the evidence gives no winner");
}

function sortKeys(o: object | undefined): [string, unknown][] {
  return Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b));
}
