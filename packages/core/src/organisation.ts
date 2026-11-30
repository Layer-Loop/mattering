/**
 * Verified organisations (protocol.md, section 10.1): tying an organisation
 * key to a domain the organisation controls. The domain publishes its keys in
 * a well-known file, `https://<domain>/.well-known/mattering.json`, or in DNS
 * TXT records at `_mattering.<domain>`. A check asks whether, now, the domain
 * publishes a given key. It says nothing about earlier or later, about who
 * owns the domain, or about the names the organisation gives itself.
 */
import { isLowerHex } from "./beacon.ts";
import { MatteringError } from "./errors.ts";
import type { Mandate } from "./mandate.ts";

export const ORGANISATION_FORMAT = "mattering.organisation/1";
export const ORGANISATION_LIMITS = { maxBytes: 16 * 1024, maxKeys: 20, maxName: 200, timeoutMs: 5_000 } as const;
/** Where a check asks DNS by default: Cloudflare's DNS over HTTPS, in its JSON form. */
export const DEFAULT_DNS_RESOLVER = "https://cloudflare-dns.com/dns-query";

/** A lowercase host name of at least two labels: letters, digits and hyphens (international names as xn--), not an IP address. */
export function isDomain(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 253) return false;
  const labels = value.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return false;
  // The last label is a top-level domain: never all digits, which would make it an IPv4 address.
  return !/^[0-9]+$/.test(labels.at(-1)!);
}

export interface OrganisationDocument {
  format: typeof ORGANISATION_FORMAT;
  domain: string;
  name?: string;
  keys: string[];
}

/** Read a well-known file fetched from `domain`. Throws if it is malformed or names another domain. Unknown fields are ignored. */
export function parseOrganisationDocument(text: string, domain: string): OrganisationDocument {
  if (text.length > ORGANISATION_LIMITS.maxBytes) throw new MatteringError("MALFORMED", "organisation file: too large");
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new MatteringError("MALFORMED", "organisation file: not JSON");
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new MatteringError("MALFORMED", "organisation file: not an object");
  if (doc.format !== ORGANISATION_FORMAT) throw new MatteringError("MALFORMED", `organisation file: format is not ${ORGANISATION_FORMAT}`);
  if (doc.domain !== domain) throw new MatteringError("MALFORMED", `organisation file: names ${String(doc.domain)}, not ${domain}`);
  const keys = doc.keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > ORGANISATION_LIMITS.maxKeys || !keys.every((k) => isLowerHex(k, 32))) {
    throw new MatteringError("MALFORMED", `organisation file: keys must be 1 to ${ORGANISATION_LIMITS.maxKeys} Ed25519 public keys`);
  }
  if (doc.name !== undefined && (typeof doc.name !== "string" || doc.name.length > ORGANISATION_LIMITS.maxName)) throw new MatteringError("MALFORMED", "organisation file: name");
  return { format: ORGANISATION_FORMAT, domain, ...(typeof doc.name === "string" && doc.name ? { name: doc.name } : {}), keys: keys as string[] };
}

/**
 * The keys in TXT records at `_mattering.<domain>`. Each record is given as
 * the resolver gives it: one or more quoted strings, read as one.
 */
export function keysFromTxt(records: readonly string[]): string[] {
  const keys: string[] = [];
  for (const record of records) {
    const quoted = record.match(/"((?:[^"\\]|\\.)*)"/g);
    const text = quoted ? quoted.map((q) => q.slice(1, -1).replace(/\\(.)/g, "$1")).join("") : record;
    const m = /^mattering-key=([0-9a-f]{64})$/.exec(text.trim());
    if (m) keys.push(m[1]!);
  }
  return keys;
}

export interface OrganisationCheck {
  ok: boolean;
  domain: string;
  /** The organisation key asked about. */
  key: string;
  /** Where the domain published it. */
  via?: "well-known" | "dns";
  /** The well-known file's display name, if it gave one: the organisation's own words. */
  name?: string;
  /** When the check was made, ISO 8601. A check says nothing about any other time. */
  checkedAt: string;
  /** Why not, if not. */
  problem?: string;
}

export interface CheckOptions {
  /** How to fetch. Default: the global fetch. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** A DNS-over-HTTPS resolver speaking the JSON form. Default: Cloudflare's. */
  resolver?: string;
  /** Default: now. */
  now?: () => Date;
}

async function bounded(response: Response): Promise<string> {
  const text = await response.text();
  if (text.length > ORGANISATION_LIMITS.maxBytes) throw new MatteringError("MALFORMED", "organisation file: too large");
  return text;
}

/**
 * Does `domain` publish `key`, now? Asks the well-known file first, and DNS
 * only if the file does not list the key.
 */
export async function checkOrganisation(domain: string, key: string, options: CheckOptions = {}): Promise<OrganisationCheck> {
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  const fail = (problem: string): OrganisationCheck => ({ ok: false, domain, key, checkedAt, problem });
  if (!isDomain(domain)) return fail("not a host name that can be checked");
  if (!isLowerHex(key, 32)) return fail("not an Ed25519 public key");
  const get = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const problems: string[] = [];

  // The well-known file: HTTPS, exactly this host, no redirects. Asked with
  // redirect "manual", not "error", which Cloudflare Workers refuse: a redirect
  // comes back as a 3xx, or in a browser as an opaque redirect, and fails.
  try {
    const response = await get(`https://${domain}/.well-known/mattering.json`, { redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(ORGANISATION_LIMITS.timeoutMs) });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) problems.push("the well-known file redirects, and a check does not follow redirects");
    else if (!response.ok) problems.push(`the well-known file answered ${response.status}`);
    else {
      const doc = parseOrganisationDocument(await bounded(response), domain);
      if (doc.keys.includes(key)) return { ok: true, domain, key, via: "well-known", ...(doc.name ? { name: doc.name } : {}), checkedAt };
      problems.push("the well-known file does not list this key");
    }
  } catch (error) {
    problems.push(`the well-known file could not be read (${(error as Error).message})`);
  }

  // DNS TXT records at _mattering.<domain>, over DNS over HTTPS.
  try {
    const url = `${options.resolver ?? DEFAULT_DNS_RESOLVER}?name=${encodeURIComponent(`_mattering.${domain}`)}&type=TXT`;
    const response = await get(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(ORGANISATION_LIMITS.timeoutMs) });
    if (!response.ok) problems.push(`DNS answered ${response.status}`);
    else {
      const answer = JSON.parse(await bounded(response)) as { Answer?: { type?: number; data?: string }[] };
      const records = (answer.Answer ?? []).filter((a) => a.type === 16 && typeof a.data === "string").map((a) => a.data!);
      if (keysFromTxt(records).includes(key)) return { ok: true, domain, key, via: "dns", checkedAt };
      problems.push("DNS does not list this key");
    }
  } catch (error) {
    problems.push(`DNS could not be asked (${(error as Error).message})`);
  }
  return fail(problems.join("; "));
}

/** Check the organisation behind a version 2 mandate: does its domain publish the key that signed it? */
export function checkMandateOrganisation(mandate: Mandate, options: CheckOptions = {}): Promise<OrganisationCheck> {
  if (!mandate.domain) return Promise.resolve({ ok: false, domain: "", key: mandate.organisation, checkedAt: (options.now?.() ?? new Date()).toISOString(), problem: "the mandate names no domain (version 1)" });
  return checkOrganisation(mandate.domain, mandate.organisation, options);
}
