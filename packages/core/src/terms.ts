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

export interface TermSheet {
  format: typeof TERM_SHEET_FORMAT;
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
}

const KEYS = ["attachments", "delivery", "format", "other", "payment", "priceCovers", "product", "quantity", "specification", "title"];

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
  const s = exactKeys(sheet, "$", ["format", "title"], KEYS.filter((k) => k !== "format" && k !== "title"));
  if (s.format !== TERM_SHEET_FORMAT) fail("format", TERM_SHEET_FORMAT);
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
  if (canonicalBytes(s).length > TERM_SHEET_LIMITS.maxBytes) fail("$", `too large, over ${TERM_SHEET_LIMITS.maxBytes} bytes`);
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
