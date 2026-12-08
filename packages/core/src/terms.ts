/**
 * Term sheets (protocol.md, section 10.2): what is being sold, fixed before
 * the first round. A session's policies carry the hash of its term sheet, so
 * every offer and bid is signed against those exact terms, and a deal cannot
 * be agreed for one thing and then be said to have been for another.
 *
 * The fields are generic on purpose: what is sold, how much, its
 * specification, delivery, payment, and what the price covers, with further
 * labelled terms and attachments (fixed by their SHA-256) for anything else.
 * Mattering does not interpret them, and a term sheet makes nothing binding:
 * enforcement stays with the parties, through payment or their own contract.
 */
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { isLowerHex } from "./beacon.ts";
import { canonicalBytes, hashCanonical } from "./canonical.ts";
import { MatteringError } from "./errors.ts";

export const TERM_SHEET_FORMAT = "mattering.term-sheet/1";
/** Version 2: version 1 plus the seller's priced options (protocol.md, section 10.3). */
export const TERM_SHEET_FORMAT_V2 = "mattering.term-sheet/2";
const TERM_SHEET_LABEL = "mattering/term-sheet/v1";
export const TERM_SHEET_LIMITS = { maxBytes: 32 * 1024, maxTitle: 200, maxText: 4000, maxOther: 20, maxAttachments: 20, maxName: 200 } as const;

/** A document that is part of the terms, fixed by the SHA-256 of its bytes. The document itself travels separately. */
export interface TermSheetAttachment {
  /** What the document is, such as "Specification v3.pdf". */
  name: string;
  /** SHA-256 of the document's bytes, lowercase hex: what `sha256sum` prints. */
  sha256: string;
  /** Its size in bytes. */
  bytes: number;
  mediaType?: string;
}

/**
 * The term library: the terms a version 2 sheet can offer choices for, each
 * with one typed value and a defined meaning, so every choice can be checked
 * by the rules and none is free text.
 */
export const TERM_LIBRARY = {
  payment: { key: "netDays", min: 0, max: 365, meaning: "Payment is due this many days after the invoice." },
  delivery: { key: "withinDays", min: 0, max: 365, meaning: "Delivered at most this many days after the deal; earlier is allowed." },
  quantity: { key: "units", min: 1, max: Number.MAX_SAFE_INTEGER, meaning: "This many units." },
} as const;
export type OptionTerm = keyof typeof TERM_LIBRARY;

/**
 * Other ways a term's value may be measured. A term's choices all use the
 * same one: the library's own key, or one of these. Payment measured from
 * the deal rather than from an invoice suits paying an invoice early, where
 * the invoice already exists.
 */
export const TERM_MEASURES: Record<OptionTerm, readonly { key: string; min: number; max: number; meaning: string }[]> = {
  payment: [{ key: "withinDaysOfDeal", min: 0, max: 365, meaning: "Paid at most this many days after the deal; earlier is allowed." }],
  delivery: [],
  quantity: [],
};

/** Every way a term's value may be measured: the library's own key first. */
export function termMeasures(term: OptionTerm): readonly { key: string; min: number; max: number; meaning: string }[] {
  const { key, min, max, meaning } = TERM_LIBRARY[term];
  return [{ key, min, max, meaning }, ...TERM_MEASURES[term]];
}
export const OPTION_LIMITS = { minChoices: 2, maxChoices: 6, minBasisPoints: -5000, maxBasisPoints: 5000 } as const;

/** A change to the unit price when a choice is taken: basis points of the base price (-200 is 2% off), a fixed amount per unit, or both. */
export interface PriceAdjustment {
  basisPoints?: number;
  perUnit?: number;
}

export interface TermChoice {
  /** Lowercase letters, digits and hyphens, at most 32 characters: "net-7". */
  id: string;
  /** The term's one value, as the library defines it: { netDays: 7 }. */
  value: Record<string, number>;
  adjust?: PriceAdjustment;
}

export interface TermOption {
  term: OptionTerm;
  /** The choice the base price assumes, shown first. */
  default: string;
  choices: TermChoice[];
}

/** The buyer's choices: one choice id for every term the sheet offers options for. */
export type TermChoices = Partial<Record<OptionTerm, string>>;

export interface TermSheet {
  format: typeof TERM_SHEET_FORMAT | typeof TERM_SHEET_FORMAT_V2;
  /** What is being sold, in a line. The session's item. */
  title: string;
  product?: { name: string; identifier?: string };
  /** How much, as a whole number of a unit: 500 units, 2500 kg. */
  quantity?: { amount: number; unit: string };
  specification?: string;
  delivery?: string;
  payment?: string;
  /** What the price covers: per unit or for the whole order, and what it includes, such as delivery or tax. */
  priceCovers?: string;
  /** Any further terms, each with a label. */
  other?: { label: string; text: string }[];
  attachments?: TermSheetAttachment[];
  /** Version 2 only, and required there: the seller's options, at most one entry per term. */
  options?: TermOption[];
  /** Version 2 only: the seller's floor. However options combine, the adjusted unit price is never below it. */
  adjustedPriceAtLeast?: number;
}

const KEYS = ["attachments", "delivery", "format", "other", "payment", "priceCovers", "product", "quantity", "specification", "title"];
const V2_KEYS = ["adjustedPriceAtLeast", "options"];

const fail = (field: string, want: string): never => {
  throw new MatteringError("MALFORMED", `term sheet: ${field}: ${want}`);
};
const line = (value: unknown, field: string, max: number): string =>
  typeof value === "string" && value.trim() !== "" && value.length <= max && !/[\n\r]/.test(value) ? value : fail(field, `want a line of text, at most ${max} characters`);
const text = (value: unknown, field: string): string =>
  typeof value === "string" && value.trim() !== "" && value.length <= TERM_SHEET_LIMITS.maxText ? value : fail(field, `want text, at most ${TERM_SHEET_LIMITS.maxText} characters`);
const exactKeys = (value: unknown, field: string, required: string[], optional: string[] = []): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail(field, "want an object");
  const keys = Object.keys(value);
  if (!required.every((k) => keys.includes(k)) || !keys.every((k) => required.includes(k) || optional.includes(k))) {
    return fail(field, `want ${[...required, ...optional.map((k) => `${k}?`)].join(", ")}`);
  }
  return value as Record<string, unknown>;
};

/** Throws unless `sheet` is a well-formed term sheet. Strict: unknown fields are refused, as they would change the hash unseen. */
export function assertTermSheet(sheet: unknown): asserts sheet is TermSheet {
  const v2 = (sheet as { format?: unknown } | null)?.format === TERM_SHEET_FORMAT_V2;
  const s = exactKeys(sheet, "$", v2 ? ["format", "title", "options"] : ["format", "title"], [...KEYS, ...(v2 ? V2_KEYS : [])].filter((k) => k !== "format" && k !== "title" && k !== "options"));
  if (s.format !== TERM_SHEET_FORMAT && !v2) fail("format", `${TERM_SHEET_FORMAT} or ${TERM_SHEET_FORMAT_V2}`);
  line(s.title, "title", TERM_SHEET_LIMITS.maxTitle);
  if (s.product !== undefined) {
    const p = exactKeys(s.product, "product", ["name"], ["identifier"]);
    line(p.name, "product.name", TERM_SHEET_LIMITS.maxName);
    if (p.identifier !== undefined) line(p.identifier, "product.identifier", TERM_SHEET_LIMITS.maxName);
  }
  if (s.quantity !== undefined) {
    const q = exactKeys(s.quantity, "quantity", ["amount", "unit"]);
    if (!Number.isSafeInteger(q.amount) || (q.amount as number) < 1) fail("quantity.amount", "want a whole number, at least 1");
    line(q.unit, "quantity.unit", 32);
  }
  for (const field of ["specification", "delivery", "payment", "priceCovers"] as const) if (s[field] !== undefined) text(s[field], field);
  if (s.other !== undefined) {
    if (!Array.isArray(s.other) || s.other.length === 0 || s.other.length > TERM_SHEET_LIMITS.maxOther) fail("other", `want 1 to ${TERM_SHEET_LIMITS.maxOther} labelled terms`);
    const labels = new Set<string>();
    (s.other as unknown[]).forEach((o, i) => {
      const term = exactKeys(o, `other[${i}]`, ["label", "text"]);
      labels.add(line(term.label, `other[${i}].label`, TERM_SHEET_LIMITS.maxName));
      text(term.text, `other[${i}].text`);
    });
    if (labels.size !== (s.other as unknown[]).length) fail("other", "want each label once");
  }
  if (s.attachments !== undefined) {
    if (!Array.isArray(s.attachments) || s.attachments.length === 0 || s.attachments.length > TERM_SHEET_LIMITS.maxAttachments) fail("attachments", `want 1 to ${TERM_SHEET_LIMITS.maxAttachments} documents`);
    (s.attachments as unknown[]).forEach((a, i) => {
      const doc = exactKeys(a, `attachments[${i}]`, ["name", "sha256", "bytes"], ["mediaType"]);
      line(doc.name, `attachments[${i}].name`, TERM_SHEET_LIMITS.maxName);
      if (!isLowerHex(doc.sha256, 32)) fail(`attachments[${i}].sha256`, "want the document's SHA-256, lowercase hex");
      if (!Number.isSafeInteger(doc.bytes) || (doc.bytes as number) < 0) fail(`attachments[${i}].bytes`, "want its size in bytes");
      if (doc.mediaType !== undefined) line(doc.mediaType, `attachments[${i}].mediaType`, 100);
    });
  }
  if (v2) assertOptions(s);
  if (canonicalBytes(s).length > TERM_SHEET_LIMITS.maxBytes) fail("$", `too large, over ${TERM_SHEET_LIMITS.maxBytes} bytes`);
}

export const CHOICE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const integer = (value: unknown, field: string, min: number, max: number): number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max ? (value as number) : fail(field, `want a whole number from ${min} to ${max}`);

function assertOptions(s: Record<string, unknown>): void {
  const options = s.options;
  const terms = Object.keys(TERM_LIBRARY) as OptionTerm[];
  if (!Array.isArray(options) || options.length === 0 || options.length > terms.length) fail("options", `want 1 to ${terms.length} terms with choices`);
  const seen = new Set<string>();
  let lowestBasisPoints = 0;
  (options as unknown[]).forEach((o, i) => {
    const at = `options[${i}]`;
    const option = exactKeys(o, at, ["term", "default", "choices"]);
    if (!terms.includes(option.term as OptionTerm)) fail(`${at}.term`, `want one of ${terms.join(", ")}`);
    const term = option.term as OptionTerm;
    if (seen.has(term)) fail(`${at}.term`, "want each term once");
    seen.add(term);
    // A term with choices is not also fixed elsewhere in the sheet.
    if (s[term] !== undefined) fail(term, `want it absent: the sheet offers choices for ${term}`);
    const measures = termMeasures(term);
    let measure: (typeof measures)[number] | undefined;
    const choices = option.choices;
    if (!Array.isArray(choices) || choices.length < OPTION_LIMITS.minChoices || choices.length > OPTION_LIMITS.maxChoices) {
      fail(`${at}.choices`, `want ${OPTION_LIMITS.minChoices} to ${OPTION_LIMITS.maxChoices} choices`);
    }
    const ids = new Set<string>();
    const values = new Set<number>();
    let lowest = Infinity;
    (choices as unknown[]).forEach((c, j) => {
      const cat = `${at}.choices[${j}]`;
      const choice = exactKeys(c, cat, ["id", "value"], ["adjust"]);
      if (typeof choice.id !== "string" || !CHOICE_ID.test(choice.id)) fail(`${cat}.id`, "want lowercase letters, digits and hyphens, at most 32 characters");
      ids.add(choice.id as string);
      // One measure for the whole term, set by its first choice.
      const keys = choice.value !== null && typeof choice.value === "object" && !Array.isArray(choice.value) ? Object.keys(choice.value) : [];
      measure ??= measures.find((m) => keys.length === 1 && keys[0] === m.key) ?? measures[0]!;
      const { key, min, max } = measure;
      values.add(integer(exactKeys(choice.value, `${cat}.value`, [key])[key], `${cat}.value.${key}`, min, max));
      let basisPoints = 0;
      if (choice.adjust !== undefined) {
        const adjust = exactKeys(choice.adjust, `${cat}.adjust`, [], ["basisPoints", "perUnit"]);
        if (Object.keys(adjust).length === 0) fail(`${cat}.adjust`, "want basisPoints, perUnit or both");
        if (adjust.basisPoints !== undefined) basisPoints = integer(adjust.basisPoints, `${cat}.adjust.basisPoints`, OPTION_LIMITS.minBasisPoints, OPTION_LIMITS.maxBasisPoints);
        if (adjust.perUnit !== undefined) integer(adjust.perUnit, `${cat}.adjust.perUnit`, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      }
      lowest = Math.min(lowest, basisPoints);
    });
    if (ids.size !== (choices as unknown[]).length) fail(`${at}.choices`, "want each id once");
    if (values.size !== (choices as unknown[]).length) fail(`${at}.choices`, "want each value once");
    if (!ids.has(option.default as string)) fail(`${at}.default`, "want the id of one of its choices");
    lowestBasisPoints += lowest;
  });
  // Above -100% for every combination, so the adjusted price always rises with the base price.
  if (lowestBasisPoints <= -10000) fail("options", "want every combination of choices above -10000 basis points");
  if (s.adjustedPriceAtLeast !== undefined) integer(s.adjustedPriceAtLeast, "adjustedPriceAtLeast", 0, Number.MAX_SAFE_INTEGER);
}

/** Why `choices` are not one valid choice for every term `sheet` offers options for, or undefined if they are. */
export function choicesProblem(sheet: TermSheet, choices: unknown): string | undefined {
  if (sheet.format !== TERM_SHEET_FORMAT_V2 || !sheet.options) return "the term sheet offers no options";
  if (choices === null || typeof choices !== "object" || Array.isArray(choices)) return "want one choice for each term with options";
  const named = Object.keys(choices);
  for (const option of sheet.options) {
    const id = (choices as Record<string, unknown>)[option.term];
    if (id === undefined) return `no choice for ${option.term}`;
    if (!option.choices.some((c) => c.id === id)) return `${option.term}: ${String(id)} is not one of the sheet's choices`;
  }
  const extra = named.find((t) => !sheet.options!.some((o) => o.term === t));
  return extra === undefined ? undefined : `${extra}: the sheet offers no choices for it`;
}

export interface AdjustedPrice {
  /** The unit price after the chosen adjustments and the floor. */
  price: number;
  /** The chosen adjustments, added up. */
  basisPoints: number;
  perUnit: number;
  /** True if the floor (adjustedPriceAtLeast) set the price. */
  atFloor: boolean;
}

const floorDiv = (a: bigint, b: bigint): bigint => (a >= 0n ? a / b : -((-a + b - 1n) / b));

function adjust(sheet: TermSheet, basePrice: number, picked: TermChoice[]): AdjustedPrice {
  if (!Number.isSafeInteger(basePrice) || basePrice < 0) throw new MatteringError("MALFORMED", "base price: want a whole number, at least 0");
  const basisPoints = picked.reduce((sum, c) => sum + (c.adjust?.basisPoints ?? 0), 0);
  const perUnit = picked.reduce((sum, c) => sum + (c.adjust?.perUnit ?? 0), 0);
  // base x (10000 + basis points) / 10000 + per unit, exactly, rounded down once; never below zero.
  const exact = floorDiv(BigInt(basePrice) * BigInt(10000 + basisPoints) + 10000n * BigInt(perUnit), 10000n);
  const adjusted = exact < 0n ? 0n : exact;
  const floor = BigInt(sheet.adjustedPriceAtLeast ?? 0);
  const price = adjusted < floor ? floor : adjusted;
  if (price > BigInt(Number.MAX_SAFE_INTEGER)) throw new MatteringError("MALFORMED", "adjusted price: too large");
  return { price: Number(price), basisPoints, perUnit, atFloor: sheet.adjustedPriceAtLeast !== undefined && adjusted < floor };
}

/** The unit price for `basePrice` with the buyer's `choices` (protocol.md, section 10.3). Throws if the choices are not valid for the sheet. */
export function adjustedPrice(sheet: TermSheet, basePrice: number, choices: TermChoices): AdjustedPrice {
  assertTermSheet(sheet);
  const problem = choicesProblem(sheet, choices);
  if (problem) throw new MatteringError("MALFORMED", `choices: ${problem}`);
  return adjust(sheet, basePrice, sheet.options!.map((o) => o.choices.find((c) => c.id === choices[o.term])!));
}

/**
 * The lowest unit price `basePrice` can become under any combination of the
 * sheet's choices: what a seller's software checks its limit against, since
 * it seals before it knows the buyer's choices. Adjustments add up, so the
 * cheapest combination takes, for each term, the choice that lowers the price most.
 */
export function lowestAdjustedPrice(sheet: TermSheet, basePrice: number): AdjustedPrice {
  assertTermSheet(sheet);
  if (sheet.format !== TERM_SHEET_FORMAT_V2 || !sheet.options) throw new MatteringError("MALFORMED", "the term sheet offers no options");
  const effect = (c: TermChoice) => BigInt(basePrice) * BigInt(c.adjust?.basisPoints ?? 0) + 10000n * BigInt(c.adjust?.perUnit ?? 0);
  return adjust(sheet, basePrice, sheet.options.map((o) => o.choices.reduce((low, c) => (effect(c) < effect(low) ? c : low))));
}

/** The hash that policies carry: of the term sheet's canonical form, labelled. */
export function termSheetHash(sheet: TermSheet): string {
  assertTermSheet(sheet);
  return bytesToHex(hashCanonical(TERM_SHEET_LABEL, sheet));
}

/** The SHA-256 of a document's bytes, as an attachment names it. */
export function attachmentDigest(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/** Why a document is not the attachment it is said to be, or undefined if it is. */
export function attachmentProblem(attachment: TermSheetAttachment, bytes: Uint8Array): string | undefined {
  if (bytes.length !== attachment.bytes) return `${attachment.name}: ${bytes.length} bytes, not ${attachment.bytes}`;
  if (attachmentDigest(bytes) !== attachment.sha256) return `${attachment.name}: its SHA-256 differs from the term sheet's`;
  return undefined;
}

/**
 * Why `sheet` is not the term sheet a policy names, or undefined if it is.
 * A policy without a term sheet hash matches only the absence of a sheet.
 */
export function termSheetProblem(policy: { termSheet?: string }, sheet: unknown): string | undefined {
  if (policy.termSheet === undefined) return sheet === undefined ? undefined : "the policy names no term sheet";
  if (sheet === undefined) return "the policy names a term sheet, and none was given";
  try {
    return termSheetHash(sheet as TermSheet) === policy.termSheet ? undefined : "the term sheet is not the one the policy names";
  } catch (error) {
    return (error as Error).message;
  }
}
