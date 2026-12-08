/**
 * Sealed negotiation: making offers and judging the outcome. Exported as
 * `@mattering/core/negotiation`; it needs recipient encryption.
 *
 * Offers are sealed to both parties only, so after the release round the
 * outcome can be worked out by the parties, or by anyone a party gives the
 * offers' file keys to, such as an auditor. Everyone who can open an offer
 * reads the same offer (see `recipient-seal.ts`), so everyone who can judge a
 * step reaches the same outcome. A party who cannot open the other's offer
 * gets "unresolved", never a different answer, and can ask for its file key.
 */
import { bytesToHex } from "@noble/hashes/utils";
import type { Release } from "./beacon.ts";
import { canonicalBytes } from "./canonical.ts";
import { envelopeId, type Envelope } from "./envelope.ts";
import { MatteringError } from "./errors.ts";
import { suppliedEnvelope } from "./auction.ts";
import { verifyEvidence, type Evidence } from "./evidence.ts";
import {
  OFFER_FORMAT_V3,
  SIDES,
  hasOptions,
  negotiationPolicyHash,
  offerContext,
  offerFormat,
  offerRecipients,
  sideOf,
  verifySealedOffer,
  type NegotiationPolicy,
  type OfferFormat,
  type Side,
} from "./negotiation-policy.ts";
import { fileKeyOf, openAs, openWithFileKey, sealTo } from "./recipient-seal.ts";
import type { Check, VerifierPolicy } from "./seal.ts";
import type { KeyPair } from "./signing.ts";
import { signSubmission, type Submission } from "./witness.ts";
import { MANDATE_FORMAT_V3, withinMandate, type AnyMandateOpening, type Mandate, type MandateStatus } from "./mandate.ts";
import {
  TERM_SHEET_FORMAT_V2,
  adjustedPrice,
  choicesProblem,
  lowestAdjustedPrice,
  termSheetProblem,
  type TermChoices,
  type TermSheet,
} from "./terms.ts";

export * from "./negotiation-policy.ts";

/** What is sealed: one side's price for one step. */
export interface Offer {
  format: OfferFormat;
  policyHash: string;
  side: Side;
  /** The submitting party's signing key. */
  signer: string;
  /**
   * Under `midpoint-then-options`, the base price: before the buyer's choices
   * adjust it. Absent from a seller's offer under `midpoint-per-option`.
   */
  price?: number;
  /** Offer versions 2 and 3, the buyer's only: one choice for every term the sheet offers options for. */
  options?: TermChoices;
  /** Offer version 3, the seller's only: a whole price for each choice of the sealed term it will deal on. */
  prices?: SealedPrices;
}

/** Under `midpoint-per-option`, the seller's prices, by choice id of the sealed term. */
export type SealedPrices = Record<string, number>;

/** For `midpoint-then-options` and `midpoint-per-option`: the term sheet the policy names, and the buyer's choices from it. */
export interface PricedOptions {
  termSheet: TermSheet;
  /** The buyer's choices. A seller names none: it accepted every choice when it wrote the sheet. */
  choices?: TermChoices;
}

/** Why a term sheet cannot be used under a policy's rule, or undefined if it can. */
export function ruleSheetProblem(policy: NegotiationPolicy, sheet: TermSheet | undefined): string | undefined {
  const problem = termSheetProblem(policy, sheet);
  if (problem) return problem;
  const v2 = sheet?.format === TERM_SHEET_FORMAT_V2;
  if (hasOptions(policy.rule) && !v2) return `${policy.rule} needs a version 2 term sheet`;
  if (!hasOptions(policy.rule) && v2) return "a version 2 term sheet needs the midpoint-then-options rule, or midpoint-per-option";
  if (policy.rule === "midpoint-per-option") {
    // The sealed term's prices are in the seller's offer, so the sheet offers its choices and prices none of them.
    const sealed = sheet!.options!.find((o) => o.term === policy.sealedTerm);
    if (!sealed) return `the sheet offers no choices for ${policy.sealedTerm}, the sealed term`;
    if (sealed.choices.some((c) => c.adjust !== undefined)) return `${policy.sealedTerm} is the sealed term, so its choices carry no published adjustment`;
    for (const side of SIDES) {
      const mandate = policy[side].mandate;
      const unknown = mandate?.format === MANDATE_FORMAT_V3 ? Object.keys(mandate.limits).find((c) => !sealed.choices.some((s) => s.id === c)) : undefined;
      if (unknown) return `the ${side}'s mandate has a limit for ${unknown}, which is not a choice of ${policy.sealedTerm}`;
    }
  }
  return undefined;
}

/** The choices of the sealed term, by id. */
const sealedChoices = (policy: NegotiationPolicy, sheet: TermSheet): string[] => sheet.options!.find((o) => o.term === policy.sealedTerm)!.choices.map((c) => c.id);

/** Why a seller's prices are not one whole price in range for some choices of the sealed term, or undefined. */
function pricesProblem(policy: NegotiationPolicy, sheet: TermSheet, prices: unknown): string | undefined {
  if (prices === null || typeof prices !== "object" || Array.isArray(prices)) return "want a price for each choice of the sealed term it deals on";
  const entries = Object.entries(prices as Record<string, unknown>);
  if (entries.length === 0) return "want a price for at least one choice";
  const choices = sealedChoices(policy, sheet);
  for (const [choice, price] of entries) {
    if (!choices.includes(choice)) return `${choice} is not a choice of ${policy.sealedTerm}`;
    if (!Number.isSafeInteger(price) || (price as number) < policy.minPrice || (price as number) > policy.maxPrice) return `${choice}: want a whole price from ${policy.minPrice} to ${policy.maxPrice} ${policy.unit}`;
  }
  return undefined;
}

/** One mandate status for several prices: an opening that fails, then any price beyond, decides it. */
function worstOf(statuses: MandateStatus[]): MandateStatus {
  for (const s of ["undisclosed", "opening-invalid", "beyond"] as const) if (statuses.includes(s)) return s;
  return "within";
}

/** Under `midpoint-per-option`: each of the seller's prices against its limit for that choice, after the published adjustments. */
function sellerPricesWithin(policy: NegotiationPolicy, sheet: TermSheet, mandate: Mandate, prices: SealedPrices, opening: AnyMandateOpening | undefined, buyerChoices?: TermChoices): { status: MandateStatus; breach?: string } {
  const statuses = Object.entries(prices).map(([choice, price]) => {
    const checked = buyerChoices ? adjustedPrice(sheet, price, buyerChoices).price : lowestAdjustedPrice(sheet, price).price;
    return { choice, price, checked, status: withinMandate(mandate, checked, opening, choice) };
  });
  const beyond = statuses.find((s) => s.status === "beyond");
  return { status: worstOf(statuses.map((s) => s.status)), ...(beyond ? { breach: `a price of ${beyond.price} for ${beyond.choice}, ${beyond.checked} after the options, is beyond this agent's mandate` } : {}) };
}

/**
 * Seal one side's offer for a step, sign its submission, and hand both to the
 * witness. Given the agent's mandate opening, it refuses an offer beyond the
 * mandate: the agent's own safeguard, which a dishonest agent can skip.
 *
 * Under `midpoint-then-options`, `priced` gives the term sheet and, for the
 * buyer, its choices; `price` is the base price. The mandate's limit applies
 * to the adjusted price: the buyer's own choices for the buyer, and for the
 * seller, which seals before it knows the buyer's choices, the lowest price
 * any combination can give.
 *
 * Under `midpoint-per-option` the seller's `price` is its prices, one for each
 * choice of the sealed term it will deal on, and each is checked against its
 * limit for that choice the same way. The buyer's is one price, checked
 * against its limit for its choice of the sealed term.
 */
export async function prepareOffer(
  policy: NegotiationPolicy,
  side: Side,
  price: number | SealedPrices,
  signer: KeyPair,
  opening?: AnyMandateOpening,
  priced?: PricedOptions,
): Promise<{ envelope: Envelope; submission: Submission }> {
  const hash = negotiationPolicyHash(policy);
  if (policy[side].signer !== signer.publicKey) throw new MatteringError("POLICY", `this key is not the ${side}'s signing key`);
  const perOption = policy.rule === "midpoint-per-option";
  const sellerPrices = perOption && side === "seller";
  if (sellerPrices !== (typeof price === "object")) {
    throw new MatteringError("POLICY", sellerPrices ? "under midpoint-per-option the seller offers a price for each choice of the sealed term" : "an offer is one price");
  }
  const options = hasOptions(policy.rule);
  if (!options && priced) throw new MatteringError("POLICY", "this policy's rule takes no options");
  if (options) {
    if (!priced) throw new MatteringError("POLICY", "midpoint-then-options needs the term sheet");
    const problem = ruleSheetProblem(policy, priced.termSheet);
    if (problem) throw new MatteringError("POLICY", problem);
    if (side === "seller" && priced.choices !== undefined) throw new MatteringError("POLICY", "a seller names no choices: it accepted every choice when it wrote the sheet");
    if (side === "buyer") {
      const choices = choicesProblem(priced.termSheet, priced.choices);
      if (choices) throw new MatteringError("POLICY", `choices: ${choices}`);
    }
    if (sellerPrices) {
      const problem = pricesProblem(policy, priced.termSheet, price);
      if (problem) throw new MatteringError("POLICY", `prices: ${problem}`);
    }
  }
  const mandate = policy[side].mandate;
  if (mandate && opening) {
    if (sellerPrices) {
      const { status, breach } = sellerPricesWithin(policy, priced!.termSheet, mandate, price as SealedPrices, opening);
      if (status !== "within") throw new MatteringError("POLICY", breach ?? "these prices are not within this agent's mandate");
    } else {
      const amount = price as number;
      const checked = !options ? amount : side === "buyer" ? adjustedPrice(priced!.termSheet, amount, priced!.choices!).price : lowestAdjustedPrice(priced!.termSheet, amount).price;
      const choice = perOption ? priced!.choices![policy.sealedTerm!] : undefined;
      if (withinMandate(mandate, checked, opening, choice) !== "within") {
        throw new MatteringError("POLICY", options ? `an offer of ${amount}, ${checked} after the options, is beyond this agent's mandate` : `an offer of ${amount} is beyond this agent's mandate`);
      }
    }
  }
  const offer: Offer = {
    format: offerFormat(policy),
    policyHash: hash,
    side,
    signer: signer.publicKey,
    ...(sellerPrices ? { prices: price as SealedPrices } : { price: price as number }),
    ...(options && side === "buyer" ? { options: priced!.choices! } : {}),
  };
  const envelope = await sealTo({
    payload: canonicalBytes(offer),
    round: policy.releaseRound,
    beacon: policy.beacon,
    context: offerContext(hash, side, offerFormat(policy)),
    recipients: offerRecipients(policy),
  });
  return { envelope, submission: signSubmission({ policyHash: hash, envelopeId: envelopeId(envelope) }, signer) };
}

/**
 * Opens an offer's envelope, or returns undefined if it has no way to. A
 * party opens with its identity; anyone else with file keys a party disclosed.
 */
export type OfferOpener = (envelope: Envelope, release: Release, verifier: VerifierPolicy) => Promise<Uint8Array | undefined>;

/** Open as one of the parties, with its age identity. */
export function asParty(identity: string): OfferOpener {
  return (envelope, release, verifier) => openAs(envelope, release, identity, { acceptedBeacons: verifier.acceptedBeacons });
}

/** Open with disclosed file keys, by envelope id. Envelopes without a key stay unresolved. */
export function withFileKeys(keys: Readonly<Record<string, string>>): OfferOpener {
  return async (envelope, release, verifier) => {
    const key = keys[envelopeId(envelope)];
    return key === undefined ? undefined : openWithFileKey(envelope, release, key, { acceptedBeacons: verifier.acceptedBeacons });
  };
}

export interface StepInputs extends Evidence {
  policy: NegotiationPolicy;
  envelopes: ReadonlyMap<string, Envelope> | Record<string, Envelope>;
  /**
   * The term sheet the policy names. Required under `midpoint-then-options`
   * and `midpoint-per-option`, to price the buyer's choices. Optional otherwise; if given, it is checked
   * against the policy's hash.
   */
  termSheet?: TermSheet;
}

export interface OfferOutcome {
  index: number;
  submitter: string;
  envelopeId: string;
  side?: Side;
  /**
   * For a valid offer from a side with a mandate: whether the price was within
   * it. "undisclosed" without the opening. Does not change the outcome: an
   * offer beyond its mandate still counts, and shows that the agent exceeded
   * its authority.
   */
  mandate?: MandateStatus;
  /** "ignored": not from a party. "unresolved": could not be opened by whoever is judging. */
  status: "valid" | "invalid" | "unresolved" | "ignored";
  reason?: string;
  price?: number;
  /** Offer versions 2 and 3: the buyer's choices. */
  options?: TermChoices;
  /** Offer version 3: the seller's prices, by choice of the sealed term. */
  prices?: SealedPrices;
}

/** Under `midpoint-then-options`: how the deal's price was reached from the base price. */
export interface PricedDeal {
  /** The midpoint of the two base prices, rounded down. */
  basePrice: number;
  /** The buyer's choices, which are the deal's terms. */
  options: TermChoices;
  /** The chosen adjustments, added up. */
  basisPoints: number;
  perUnit: number;
  /** True if the seller's floor set the price. */
  atFloor: boolean;
}

/**
 * Under `midpoint-then-options` and `midpoint-per-option`, a deal also says how
 * its price was reached. Under `midpoint-per-option`, `sellerOffer` is the
 * seller's price for the buyer's choice of the sealed term.
 */
export type StepOutcome =
  | ({ deal: true; price: number; buyerOffer: number; sellerOffer: number } & Partial<PricedDeal>)
  | { deal: false; reason: string };

export interface StepResult {
  /** True iff the evidence is valid and each side's counting offer could be judged. */
  ok: boolean;
  checks: Check[];
  offers: OfferOutcome[];
  /** Set only when `ok`. */
  outcome?: StepOutcome;
}

async function judgeOffer(policy: NegotiationPolicy, hash: string, side: Side, submission: Submission, envelope: Envelope, release: Release, opener: OfferOpener, verifier: VerifierPolicy, sheet: TermSheet | undefined): Promise<Pick<OfferOutcome, "status" | "reason" | "price" | "options" | "prices">> {
  const failed = verifySealedOffer(policy, submission, envelope, verifier).find((c) => !c.ok);
  if (failed) return { status: "invalid", reason: `${failed.name}${failed.detail ? `: ${failed.detail}` : ""}` };
  let payload: Uint8Array | undefined;
  try {
    payload = await opener(envelope, release, verifier);
  } catch (error) {
    const code = (error as MatteringError).code;
    // Sealed to us but not openable by us: the sender may have shut us out.
    // Everyone who can open it reads the same offer, so ask for its file key.
    if (code === "DECRYPT_FAILED") return { status: "unresolved", reason: "cannot be opened with this key; ask for its file key" };
    return { status: "invalid", reason: `does not open: ${code ?? "error"}` };
  }
  if (payload === undefined) return { status: "unresolved", reason: "no key to open it" };
  let offer: Offer;
  try {
    offer = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)) as Offer;
    if (bytesToHex(canonicalBytes(offer)) !== bytesToHex(payload)) throw new Error("not canonical");
  } catch {
    return { status: "invalid", reason: "sealed payload is not a canonical offer" };
  }
  const priced = hasOptions(policy.rule);
  const sellerPrices = policy.rule === "midpoint-per-option" && side === "seller";
  const keys = sellerPrices ? "format,policyHash,prices,side,signer" : priced && side === "buyer" ? "format,options,policyHash,price,side,signer" : "format,policyHash,price,side,signer";
  if (offer === null || typeof offer !== "object" || Object.keys(offer).sort().join(",") !== keys || offer.format !== offerFormat(policy)) {
    return { status: "invalid", reason: "sealed payload is not an offer" };
  }
  if (offer.policyHash !== hash) return { status: "invalid", reason: "offer was sealed for a different step" };
  if (offer.side !== side || offer.signer !== submission.submitter) return { status: "invalid", reason: "offer names a different party than the one who submitted it" };
  if (sellerPrices) {
    const problem = pricesProblem(policy, sheet!, offer.prices);
    return problem ? { status: "invalid", reason: `prices: ${problem}` } : { status: "valid", prices: offer.prices! };
  }
  if (!Number.isSafeInteger(offer.price) || offer.price! < policy.minPrice || offer.price! > policy.maxPrice) {
    return { status: "invalid", reason: `price outside ${policy.minPrice}–${policy.maxPrice} ${policy.unit}`, ...(Number.isSafeInteger(offer.price) ? { price: offer.price! } : {}) };
  }
  if (priced && side === "buyer") {
    const problem = choicesProblem(sheet!, offer.options);
    if (problem) return { status: "invalid", reason: `choices: ${problem}`, price: offer.price! };
    return { status: "valid", price: offer.price!, options: offer.options! };
  }
  return { status: "valid", price: offer.price! };
}

/**
 * Work out one step from its evidence: were both offers in before the close,
 * cosigned before anyone could read them, and what do they give? Needs a way
 * to open the offers: a party's identity, or file keys a party disclosed.
 */
export async function verifyNegotiationStep(inputs: StepInputs, opener: OfferOpener, verifier: VerifierPolicy, openings: Partial<Record<Side, AnyMandateOpening>> = {}): Promise<StepResult> {
  const envelopes = inputs.envelopes instanceof Map ? inputs.envelopes : new Map(Object.entries(inputs.envelopes));
  let hash: string;
  try {
    hash = negotiationPolicyHash(inputs.policy);
  } catch (error) {
    return { ok: false, checks: [{ name: "policy-well-formed", ok: false, detail: (error as Error).message }], offers: [] };
  }
  const evidence = verifyEvidence(hash, inputs.policy, inputs, verifier);
  const checks: Check[] = [{ name: "policy-well-formed", ok: true }, ...evidence.checks];
  if (!evidence.ok) return { ok: false, checks, offers: [] };
  const priced = hasOptions(inputs.policy.rule);
  const perOption = inputs.policy.rule === "midpoint-per-option";
  const sheet = inputs.termSheet;
  if (priced || sheet !== undefined) {
    // Under midpoint-then-options and midpoint-per-option the sheet prices the buyer's choices, so it must be the one the policy names.
    const problem = priced && sheet === undefined ? `${inputs.policy.rule} needs the term sheet` : ruleSheetProblem(inputs.policy, sheet);
    checks.push(problem ? { name: "term-sheet", ok: false, detail: problem } : { name: "term-sheet", ok: true });
    if (problem) return { ok: false, checks, offers: [] };
  }

  const offers: OfferOutcome[] = [];
  const counted = new Map<Side, OfferOutcome>();
  for (const { index, submission } of evidence.onTime) {
    const base = { index, submitter: submission.submitter, envelopeId: submission.envelopeId };
    const side = sideOf(inputs.policy, submission.submitter);
    if (!side) {
      offers.push({ ...base, status: "ignored", reason: "not from the buyer or the seller" });
      continue;
    }
    if (counted.has(side)) {
      offers.push({ ...base, side, status: "invalid", reason: `a later offer from the ${side}; only the first counts` });
      continue;
    }
    const envelope = suppliedEnvelope(envelopes, submission.envelopeId);
    const outcome: OfferOutcome = envelope
      ? { ...base, side, ...(await judgeOffer(inputs.policy, hash, side, submission, envelope, inputs.release, opener, verifier, sheet)) }
      : { ...base, side, status: "unresolved", reason: "envelope not supplied" };
    const mandate = inputs.policy[side].mandate;
    if (mandate && outcome.status === "valid" && !priced) outcome.mandate = withinMandate(mandate, outcome.price!, openings[side]);
    counted.set(side, outcome);
    offers.push(outcome);
  }

  const unresolved = SIDES.find((s) => counted.get(s)?.status === "unresolved");
  if (unresolved) {
    checks.push({ name: "offers-judged", ok: false, detail: `the ${unresolved}'s offer could not be opened` });
    return { ok: false, checks, offers };
  }
  checks.push({ name: "offers-judged", ok: true });
  const buyer = counted.get("buyer");
  const seller = counted.get("seller");
  if (priced) {
    // The limit applies to the adjusted price: the buyer's with its own choices; the
    // seller's with the buyer's choices if there are valid ones, else the lowest any could give.
    // Under midpoint-per-option, against the limit for the choice of the sealed term: the buyer's
    // for its own choice, and the seller's for each choice it priced.
    const buyerChoices = buyer?.status === "valid" ? buyer.options : undefined;
    for (const o of [buyer, seller]) {
      const mandate = o?.side ? inputs.policy[o.side].mandate : undefined;
      if (!o || !mandate || o.status !== "valid") continue;
      if (o.prices) {
        o.mandate = sellerPricesWithin(inputs.policy, sheet!, mandate, o.prices, openings[o.side!], buyerChoices).status;
        continue;
      }
      const adjusted = buyerChoices ? adjustedPrice(sheet!, o.price!, buyerChoices).price : lowestAdjustedPrice(sheet!, o.price!).price;
      o.mandate = withinMandate(mandate, adjusted, openings[o.side!], perOption ? buyerChoices?.[inputs.policy.sealedTerm!] : undefined);
    }
  }
  // Under midpoint-per-option, the seller's price is its price for the buyer's choice of the sealed term.
  const chosen = perOption && buyer?.status === "valid" ? buyer.options![inputs.policy.sealedTerm!]! : undefined;
  const sellerPrice = chosen !== undefined ? (Object.hasOwn(seller?.prices ?? {}, chosen) ? seller!.prices![chosen] : undefined) : seller?.price;
  let outcome: StepOutcome;
  if (buyer?.status !== "valid") outcome = { deal: false, reason: buyer ? "the buyer's offer is invalid" : "the buyer made no offer in time" };
  else if (seller?.status !== "valid") outcome = { deal: false, reason: seller ? "the seller's offer is invalid" : "the seller made no offer in time" };
  else if (sellerPrice === undefined) outcome = { deal: false, reason: `the seller offered no price for ${chosen}` };
  else if (buyer.price! < sellerPrice) outcome = { deal: false, reason: "the offers did not cross" };
  else {
    // Both sides committed before seeing the other's: split the difference, rounding down.
    const midpoint = Math.floor((buyer.price! + sellerPrice) / 2);
    if (!priced) outcome = { deal: true, price: midpoint, buyerOffer: buyer.price!, sellerOffer: sellerPrice };
    else {
      // Then the buyer's choices adjust it, as the term sheet prices them. A sealed term adds nothing: its effect is in the seller's price.
      const adjusted = adjustedPrice(sheet!, midpoint, buyer.options!);
      outcome = { deal: true, price: adjusted.price, buyerOffer: buyer.price!, sellerOffer: sellerPrice, basePrice: midpoint, options: buyer.options!, basisPoints: adjusted.basisPoints, perUnit: adjusted.perUnit, atFloor: adjusted.atFloor };
    }
  }
  return { ok: true, checks, offers, outcome };
}

export interface NegotiationResult {
  ok: boolean;
  steps: StepResult[];
  /** Why the chain of steps is not one negotiation, if it is not. */
  problem?: string;
  /** The outcome of the last step, when every step is ok. */
  outcome?: StepOutcome & { step: number };
}

/**
 * Work out a whole negotiation: the steps must form one chain (same parties
 * and terms, each naming the one before, each starting after the previous
 * opened), and every step before the last must have ended without a deal.
 */
export async function verifyNegotiation(steps: readonly StepInputs[], opener: OfferOpener, verifier: VerifierPolicy): Promise<NegotiationResult> {
  const results: StepResult[] = [];
  const fail = (problem: string): NegotiationResult => ({ ok: false, steps: results, problem });
  if (steps.length === 0) return fail("no steps supplied");
  const same = ["negotiationId", "item", "unit", "minPrice", "maxPrice", "rule", "witness", "origin", "termSheet", "sealedTerm"] as const;
  let previousHash = "";
  for (const [i, inputs] of steps.entries()) {
    const policy = inputs.policy;
    const first = steps[0]!.policy;
    if (policy.step !== i + 1) return fail(`step ${i + 1} is numbered ${policy.step}`);
    if (policy.previous !== previousHash) return fail(`step ${i + 1} does not name the step before it`);
    if (same.some((f) => policy[f] !== first[f]) || JSON.stringify([policy.buyer, policy.seller, policy.beacon]) !== JSON.stringify([first.buyer, first.seller, first.beacon])) {
      return fail(`step ${i + 1} changes the parties or the terms`);
    }
    if (i > 0 && policy.closeRound <= steps[i - 1]!.policy.releaseRound) return fail(`step ${i + 1} closes before step ${i} opened`);
    const result = await verifyNegotiationStep(inputs, opener, verifier);
    results.push(result);
    if (!result.ok) return fail(`step ${i + 1} could not be judged`);
    if (result.outcome?.deal && i < steps.length - 1) return fail(`the negotiation ended in a deal at step ${i + 1}; later steps do not count`);
    previousHash = negotiationPolicyHash(policy);
  }
  return { ok: true, steps: results, outcome: { ...results.at(-1)!.outcome!, step: steps.length } };
}

/**
 * A party's disclosure of one step: the file keys of every offer it can open,
 * by envelope id. Given to an auditor with the evidence, it lets them run
 * `verifyNegotiationStep` with `withFileKeys` and reach the same outcome.
 */
export async function discloseStep(inputs: StepInputs, identity: string, verifier: VerifierPolicy): Promise<Record<string, string>> {
  const envelopes = inputs.envelopes instanceof Map ? inputs.envelopes : new Map(Object.entries(inputs.envelopes));
  const keys: Record<string, string> = {};
  const hash = negotiationPolicyHash(inputs.policy);
  for (const entry of inputs.entries) {
    if (!("submitter" in entry) || entry.policyHash !== hash) continue;
    const envelope = suppliedEnvelope(envelopes, entry.envelopeId);
    if (!envelope) continue;
    try {
      keys[entry.envelopeId] = await fileKeyOf(envelope, inputs.release, identity, { acceptedBeacons: verifier.acceptedBeacons });
    } catch {
      // Not openable with this identity: nothing to disclose for it.
    }
  }
  return keys;
}
