/**
 * Agent mandates: an organisation's signed statement that an agent's key may
 * negotiate for it, on one side, in one unit, up to a limit, until a time.
 *
 * The limit is the agent's walk-away price, which the other side must not
 * learn. So a mandate carries only a Pedersen commitment to it, which hides the
 * limit and fixes it: nobody can read it from the mandate, and the
 * organisation cannot later claim a different one. The organisation gives the
 * opening (limit and blinding) to its agent privately; shown to an auditor or
 * in a dispute, it proves whether an offer was within the mandate.
 *
 * A mandate says which organisation key signed it. Whether that key really
 * belongs to the organisation named is outside Mattering.
 */
import { assertBeaconInfo, isLowerHex, timeOfRound, type BeaconInfo } from "./beacon.ts";
import { commit, isCommitment, opensTo, randomBlinding } from "./commitment.ts";
import { MatteringError } from "./errors.ts";
import { isDomain } from "./organisation.ts";
import { signCanonical, verifyCanonical, type KeyPair } from "./signing.ts";
import { CHOICE_ID, OPTION_LIMITS, TERM_LIBRARY, type OptionTerm } from "./terms.ts";

export const MANDATE_FORMAT = "mattering.mandate/1";
/** Version 2 names the organisation's domain, inside the signature, so the organisation can be verified (protocol.md, section 10.1). */
export const MANDATE_FORMAT_V2 = "mattering.mandate/2";
/** Version 3 commits to one limit per choice of one term, for the rule `midpoint-per-option` (protocol.md, section 10.4). */
export const MANDATE_FORMAT_V3 = "mattering.mandate/3";
const MANDATE_LABEL = "mattering/mandate/v1";
const MANDATE_LABEL_V2 = "mattering/mandate/v2";
const MANDATE_LABEL_V3 = "mattering/mandate/v3";
const labelOf = (m: { format?: unknown }): string => (m.format === MANDATE_FORMAT_V3 ? MANDATE_LABEL_V3 : m.format === MANDATE_FORMAT_V2 ? MANDATE_LABEL_V2 : MANDATE_LABEL);

interface MandateBase {
  /** The organisation's Ed25519 public key, which signs the mandate. */
  organisation: string;
  /** The organisation's name, as it states it. Not checked by Mattering. */
  organisationName: string;
  /** Required in version 2, optional in version 3: the domain that publishes the organisation key, for checking with `checkOrganisation`. */
  domain?: string;
  /** The agent's Ed25519 public key: the key that signs its offers. */
  agent: string;
  /** "buyer": the agent may offer up to the limit. "seller": no lower than it. */
  side: "buyer" | "seller";
  unit: string;
  /** UNIX seconds after which the mandate no longer authorises anything. */
  expires: number;
  signature: string;
}

/** Versions 1 and 2: one limit. */
export interface SingleLimitMandate extends MandateBase {
  format: typeof MANDATE_FORMAT | typeof MANDATE_FORMAT_V2;
  /** Pedersen commitment to the limit, a whole number in `unit`. */
  limit: string;
}

/**
 * Version 3: one limit per choice of one term, such as "762 at net 30, 702 at
 * net 14", each its own commitment. A choice it names no limit for is one the
 * agent may not deal on.
 */
export interface PerChoiceMandate extends MandateBase {
  format: typeof MANDATE_FORMAT_V3;
  /** The term the limits depend on: the policy's sealed term. */
  term: OptionTerm;
  /** Pedersen commitments to the limits, by choice id. */
  limits: Record<string, string>;
}

export type Mandate = SingleLimitMandate | PerChoiceMandate;

/** The secret half of a mandate, held by the organisation and its agent. */
export interface MandateOpening {
  limit: number;
  blinding: string;
}

/** The secret half of a version 3 mandate: an opening per choice. */
export interface PerChoiceOpening {
  limits: Record<string, MandateOpening>;
}

export type AnyMandateOpening = MandateOpening | PerChoiceOpening;

export interface MandateTerms {
  organisationName: string;
  /** The organisation's domain. Given, the mandate is version 2 and can be verified against it. */
  domain?: string;
  agent: string;
  side: "buyer" | "seller";
  unit: string;
  limit: number;
  expires: number;
}

/** For a version 3 mandate: the term, and a limit per choice of it. */
export interface PerChoiceMandateTerms extends Omit<MandateTerms, "limit"> {
  term: OptionTerm;
  limits: Record<string, number>;
}

/** An organisation authorises an agent. Returns the public mandate and the opening to give the agent privately. */
export function issueMandate(organisation: KeyPair, terms: MandateTerms): { mandate: SingleLimitMandate; opening: MandateOpening };
export function issueMandate(organisation: KeyPair, terms: PerChoiceMandateTerms): { mandate: PerChoiceMandate; opening: PerChoiceOpening };
export function issueMandate(organisation: KeyPair, terms: MandateTerms | PerChoiceMandateTerms): { mandate: Mandate; opening: AnyMandateOpening } {
  if ("limits" in terms) {
    const limits = terms.limits;
    if (limits === null || typeof limits !== "object" || Object.values(limits).some((l) => !Number.isSafeInteger(l) || l < 0)) throw new MatteringError("MALFORMED", "mandate: every limit must be a whole number");
    const openings: Record<string, MandateOpening> = {};
    for (const [choice, limit] of Object.entries(limits)) openings[choice] = { limit, blinding: randomBlinding() };
    const unsigned: Omit<PerChoiceMandate, "signature"> = {
      format: MANDATE_FORMAT_V3,
      organisation: organisation.publicKey,
      organisationName: terms.organisationName,
      ...(terms.domain === undefined ? {} : { domain: terms.domain }),
      agent: terms.agent,
      side: terms.side,
      unit: terms.unit,
      term: terms.term,
      limits: Object.fromEntries(Object.entries(openings).map(([c, o]) => [c, commit(o.limit, o.blinding)])),
      expires: terms.expires,
    };
    assertMandateShape(unsigned);
    return { mandate: { ...unsigned, signature: signCanonical(labelOf(unsigned), unsigned, organisation.secretKey) }, opening: { limits: openings } };
  }
  if (!Number.isSafeInteger(terms.limit) || terms.limit < 0) throw new MatteringError("MALFORMED", "mandate: the limit must be a whole number");
  const blinding = randomBlinding();
  const unsigned: Omit<SingleLimitMandate, "signature"> = {
    format: terms.domain === undefined ? MANDATE_FORMAT : MANDATE_FORMAT_V2,
    organisation: organisation.publicKey,
    organisationName: terms.organisationName,
    ...(terms.domain === undefined ? {} : { domain: terms.domain }),
    agent: terms.agent,
    side: terms.side,
    unit: terms.unit,
    limit: commit(terms.limit, blinding),
    expires: terms.expires,
  };
  assertMandateShape(unsigned);
  const mandate = { ...unsigned, signature: signCanonical(labelOf(unsigned), unsigned, organisation.secretKey) };
  return { mandate, opening: { limit: terms.limit, blinding } };
}

function assertMandateShape(mandate: unknown, withSignature = false): void {
  if (mandate === null || typeof mandate !== "object") throw new MatteringError("MALFORMED", "mandate: not an object");
  const m = mandate as Partial<Omit<SingleLimitMandate, "format">> & Partial<Omit<PerChoiceMandate, "format">> & { format?: unknown };
  const keys = Object.keys(m).sort().join(",");
  const v2 = m.format === MANDATE_FORMAT_V2;
  const v3 = m.format === MANDATE_FORMAT_V3;
  const common = ["agent", "expires", "format", "organisation", "organisationName", "side", "unit", ...(withSignature ? ["signature"] : [])];
  const base = v3 ? [...common, "limits", "term", ...("domain" in m ? ["domain"] : [])] : [...common, "limit", ...(v2 ? ["domain"] : [])];
  if (keys !== base.sort().join(",")) throw new MatteringError("MALFORMED", `mandate: unexpected fields (${keys})`);
  if ((v2 || (v3 && "domain" in m)) && !isDomain(m.domain)) throw new MatteringError("MALFORMED", "mandate.domain: want a lowercase host name");
  if (m.format !== MANDATE_FORMAT && m.format !== MANDATE_FORMAT_V2 && !v3) throw new MatteringError("MALFORMED", "mandate.format");
  if (!isLowerHex(m.organisation, 32) || !isLowerHex(m.agent, 32)) throw new MatteringError("MALFORMED", "mandate: keys must be Ed25519 public keys");
  if (m.organisation === m.agent) throw new MatteringError("MALFORMED", "mandate: an organisation key cannot be its own agent");
  if (typeof m.organisationName !== "string" || m.organisationName === "" || typeof m.unit !== "string" || m.unit === "") throw new MatteringError("MALFORMED", "mandate: name and unit");
  if (m.side !== "buyer" && m.side !== "seller") throw new MatteringError("MALFORMED", "mandate.side");
  if (v3) {
    if (!(Object.keys(TERM_LIBRARY) as string[]).includes(m.term as string)) throw new MatteringError("MALFORMED", `mandate.term: want one of ${Object.keys(TERM_LIBRARY).join(", ")}`);
    const limits = m.limits;
    if (limits === null || typeof limits !== "object" || Array.isArray(limits)) throw new MatteringError("MALFORMED", "mandate.limits: want a commitment per choice");
    const entries = Object.entries(limits);
    if (entries.length === 0 || entries.length > OPTION_LIMITS.maxChoices) throw new MatteringError("MALFORMED", `mandate.limits: want 1 to ${OPTION_LIMITS.maxChoices} choices`);
    for (const [choice, commitment] of entries) {
      if (!CHOICE_ID.test(choice)) throw new MatteringError("MALFORMED", `mandate.limits: ${choice} is not a choice id`);
      if (!isCommitment(commitment)) throw new MatteringError("MALFORMED", `mandate.limits.${choice}: want a commitment`);
    }
  } else if (!isCommitment(m.limit)) throw new MatteringError("MALFORMED", "mandate.limit: want a commitment");
  if (!Number.isSafeInteger(m.expires) || m.expires! <= 0) throw new MatteringError("MALFORMED", "mandate.expires: want UNIX seconds");
}

/**
 * What can be checked about a mandate without its opening: well-formed,
 * signed by the organisation key it names, and for this agent, side and unit,
 * still in force at `at` (UNIX seconds). Returns why not, or undefined.
 */
export function mandateProblem(mandate: unknown, expect: { agent: string; side: "buyer" | "seller"; unit: string; at: number }): string | undefined {
  try {
    assertMandateShape(mandate, true);
  } catch (error) {
    return (error as Error).message;
  }
  const m = mandate as Mandate;
  const { signature, ...unsigned } = m;
  if (!verifyCanonical(labelOf(m), unsigned, signature, m.organisation)) return "not signed by the organisation key it names";
  if (m.agent !== expect.agent) return "the mandate is for a different agent";
  if (m.side !== expect.side) return `the mandate is to act as ${m.side}`;
  if (m.unit !== expect.unit) return `the mandate is in ${m.unit}`;
  if (m.expires < expect.at) return "the mandate expires before the close";
  return undefined;
}

/** When a policy's bids close, in UNIX seconds: the moment a mandate must still be in force. */
export function closeTime(beacon: BeaconInfo, closeRound: number): number {
  assertBeaconInfo(beacon);
  return timeOfRound(beacon, closeRound);
}

export type MandateStatus = "within" | "beyond" | "undisclosed" | "opening-invalid";

/**
 * Was `price` within the mandate? Needs the opening. A buyer's agent may offer
 * up to the limit, a seller's agent no lower than it. An opening that does not
 * match the commitment proves nothing either way.
 *
 * A version 3 mandate's limit depends on `choice`, the choice of its term the
 * price is for: a choice it names no limit for is beyond it, and so is a price
 * with no choice named. A version 1 or 2 mandate's one limit applies to every
 * choice.
 */
export function withinMandate(mandate: Mandate, price: number, opening: AnyMandateOpening | undefined, choice?: string): MandateStatus {
  if (!opening) return "undisclosed";
  let commitment: string;
  let open: MandateOpening;
  if (mandate.format === MANDATE_FORMAT_V3) {
    if (!("limits" in opening) || opening.limits === null || typeof opening.limits !== "object") return "opening-invalid";
    if (choice === undefined || !Object.hasOwn(mandate.limits, choice)) return "beyond";
    const forChoice = Object.hasOwn(opening.limits, choice) ? opening.limits[choice] : undefined;
    if (!forChoice) return "opening-invalid";
    commitment = mandate.limits[choice]!;
    open = forChoice;
  } else {
    if (!("limit" in opening)) return "opening-invalid";
    commitment = mandate.limit;
    open = opening;
  }
  if (!Number.isSafeInteger(open.limit) || typeof open.blinding !== "string" || !opensTo(commitment, open.limit, open.blinding)) return "opening-invalid";
  return (mandate.side === "buyer" ? price <= open.limit : price >= open.limit) ? "within" : "beyond";
}
