/**
 * Verified organisations: mandates that name a domain (version 2), and the
 * check that the domain publishes the organisation key, through its
 * well-known file or DNS. Offline, against a stand-in for the web and DNS.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MANDATE_FORMAT,
  MANDATE_FORMAT_V2,
  MatteringError,
  NEGOTIATION_POLICY_FORMAT,
  checkMandateOrganisation,
  checkOrganisation,
  generateKeyPair,
  isDomain,
  issueMandate,
  keysFromTxt,
  mandateProblem,
  negotiationPolicyHash,
  parseOrganisationDocument,
  withinMandate,
  type NegotiationPolicy,
} from "@mattering/core";
import { generateRecipientKeys } from "@mattering/core/recipients";
import { TestBeacon } from "@mattering/core/testing";

const ORG = generateKeyPair();
const AGENT = generateKeyPair();
const DOMAIN = "harrowsupplies.example";
const doc = (over: Record<string, unknown> = {}) => JSON.stringify({ format: "mattering.organisation/1", domain: DOMAIN, name: "Harrow Supplies Ltd", keys: [ORG.publicKey], ...over });

/** A stand-in for the web and DNS: a map from URL to response, recording what was asked. */
function web(pages: Record<string, { status?: number; body: string } | Error>) {
  const asked: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    asked.push({ url, init });
    const page = pages[url];
    if (page instanceof Error) throw page;
    if (!page) return new Response("not found", { status: 404 });
    return new Response(page.body, { status: page.status ?? 200 });
  };
  return { fetch, asked };
}
const WELL_KNOWN = `https://${DOMAIN}/.well-known/mattering.json`;
const dnsUrl = (domain: string) => `https://dns.example/resolve?name=${encodeURIComponent(`_mattering.${domain}`)}&type=TXT`;
const dnsAnswer = (...data: string[]) => JSON.stringify({ Status: 0, Answer: data.map((d) => ({ name: `_mattering.${DOMAIN}`, type: 16, data: d })) });
const at = () => new Date("2026-12-01T10:00:00Z");

test("organisations: host names that can be checked", () => {
  for (const ok of ["harrowsupplies.example", "a.b.co.uk", "xn--bcher-kva.example", "acme.demo.mattering.ai"]) assert.equal(isDomain(ok), true, ok);
  for (const bad of ["localhost", "Harrow.example", "harrow.example.", "10.0.0.1", "harrow_supplies.example", "-harrow.example", "https://harrow.example", "", "a".repeat(250) + ".com"]) assert.equal(isDomain(bad), false, bad);
});

test("organisations: a version 2 mandate names its domain inside the signature; version 1 still works", () => {
  const { mandate, opening } = issueMandate(ORG, { organisationName: "Harrow Supplies", domain: DOMAIN, agent: AGENT.publicKey, side: "seller", unit: "GBP", limit: 112_000, expires: 2_000_000_000 });
  assert.equal(mandate.format, MANDATE_FORMAT_V2);
  assert.equal(mandate.domain, DOMAIN);
  assert.equal(mandateProblem(mandate, { agent: AGENT.publicKey, side: "seller", unit: "GBP", at: 1_900_000_000 }), undefined);
  assert.equal(withinMandate(mandate, 115_000, opening), "within");
  // The domain is signed: changing it breaks the mandate.
  assert.match(mandateProblem({ ...mandate, domain: "evil.example" }, { agent: AGENT.publicKey, side: "seller", unit: "GBP", at: 1_900_000_000 })!, /not signed/);
  assert.throws(() => issueMandate(ORG, { organisationName: "x", domain: "Not A Domain", agent: AGENT.publicKey, side: "seller", unit: "GBP", limit: 1, expires: 2_000_000_000 }), MatteringError);
  const v1 = issueMandate(ORG, { organisationName: "Harrow Supplies", agent: AGENT.publicKey, side: "seller", unit: "GBP", limit: 1, expires: 2_000_000_000 }).mandate;
  assert.equal(v1.format, MANDATE_FORMAT);
  assert.equal("domain" in v1, false);
});

test("organisations: a negotiation policy accepts version 2 mandates", async () => {
  const beacon = new TestBeacon();
  const party = async (side: "buyer" | "seller") => {
    const signer = generateKeyPair();
    const { mandate } = issueMandate(ORG, { organisationName: "Harrow Supplies", domain: DOMAIN, agent: signer.publicKey, side, unit: "GBP", limit: 100, expires: 4_000_000_000 });
    return { signer: signer.publicKey, recipient: (await generateRecipientKeys()).recipient, mandate };
  };
  const policy: NegotiationPolicy = { format: NEGOTIATION_POLICY_FORMAT, negotiationId: "n", step: 1, previous: "", item: "x", unit: "GBP", minPrice: 1, maxPrice: 200, buyer: await party("buyer"), seller: await party("seller"), rule: "midpoint-if-crossed", beacon: beacon.info, closeRound: 10, releaseRound: 13, witness: generateKeyPair().publicKey, origin: "o.example/log", logFrom: 0, cosigners: [], cosignerThreshold: 0 };
  assert.match(negotiationPolicyHash(policy), /^[0-9a-f]{64}$/);
});

test("organisations: the well-known file is read strictly, and must name the host it came from", () => {
  assert.deepEqual(parseOrganisationDocument(doc({ extra: "ignored" }), DOMAIN), { format: "mattering.organisation/1", domain: DOMAIN, name: "Harrow Supplies Ltd", keys: [ORG.publicKey] });
  assert.throws(() => parseOrganisationDocument(doc({ domain: "other.example" }), DOMAIN), /names other.example/);
  assert.throws(() => parseOrganisationDocument(doc({ keys: [] }), DOMAIN), /keys/);
  assert.throws(() => parseOrganisationDocument(doc({ keys: ["NOT-HEX"] }), DOMAIN), /keys/);
  assert.throws(() => parseOrganisationDocument(doc({ format: "x" }), DOMAIN), /format/);
  assert.throws(() => parseOrganisationDocument("{not json", DOMAIN), /not JSON/);
  assert.throws(() => parseOrganisationDocument(doc({ padding: "x".repeat(17_000) }), DOMAIN), /too large/);
});

test("organisations: DNS TXT records, quoted and split as resolvers give them", () => {
  const k = ORG.publicKey;
  assert.deepEqual(keysFromTxt([`"mattering-key=${k}"`]), [k]);
  assert.deepEqual(keysFromTxt([`"mattering-key=${k.slice(0, 30)}" "${k.slice(30)}"`]), [k], "a record split into strings is read as one");
  assert.deepEqual(keysFromTxt([`"v=spf1 -all"`, `"mattering-key=short"`]), []);
});

test("organisations: a check finds the key in the well-known file, without following redirects", async () => {
  const w = web({ [WELL_KNOWN]: { body: doc() } });
  const check = await checkOrganisation(DOMAIN, ORG.publicKey, { fetch: w.fetch, resolver: "https://dns.example/resolve", now: at });
  assert.deepEqual(check, { ok: true, domain: DOMAIN, key: ORG.publicKey, via: "well-known", name: "Harrow Supplies Ltd", checkedAt: "2026-12-01T10:00:00.000Z" });
  assert.equal(w.asked[0]!.init.redirect, "manual", "not \"error\", which Cloudflare Workers refuse");
  assert.equal(w.asked.length, 1, "DNS is not asked when the file lists the key");
});

test("organisations: a check falls back to DNS, and says why it failed when neither lists the key", async () => {
  const viaDns = web({ [dnsUrl(DOMAIN)]: { body: dnsAnswer(`"mattering-key=${ORG.publicKey}"`) } });
  const ok = await checkOrganisation(DOMAIN, ORG.publicKey, { fetch: viaDns.fetch, resolver: "https://dns.example/resolve", now: at });
  assert.deepEqual([ok.ok, ok.via, ok.name], [true, "dns", undefined]);

  const stranger = generateKeyPair().publicKey;
  const neither = web({ [WELL_KNOWN]: { body: doc() }, [dnsUrl(DOMAIN)]: { body: dnsAnswer(`"mattering-key=${ORG.publicKey}"`) } });
  const no = await checkOrganisation(DOMAIN, stranger, { fetch: neither.fetch, resolver: "https://dns.example/resolve", now: at });
  assert.equal(no.ok, false);
  assert.match(no.problem!, /well-known file does not list this key.*DNS does not list this key/);

  const down = web({ [WELL_KNOWN]: new TypeError("fetch failed"), [dnsUrl(DOMAIN)]: { status: 503, body: "" } });
  const unreachable = await checkOrganisation(DOMAIN, ORG.publicKey, { fetch: down.fetch, resolver: "https://dns.example/resolve", now: at });
  assert.equal(unreachable.ok, false);
  assert.match(unreachable.problem!, /could not be read \(fetch failed\).*DNS answered 503/);

  // A redirect is not followed, even to a file that lists the key.
  const moved = web({ [WELL_KNOWN]: { status: 301, body: doc() } });
  const redirected = await checkOrganisation(DOMAIN, ORG.publicKey, { fetch: moved.fetch, resolver: "https://dns.example/resolve", now: at });
  assert.equal(redirected.ok, false);
  assert.match(redirected.problem!, /redirects, and a check does not follow redirects/);

  const nothing = web({});
  assert.equal((await checkOrganisation("Not A Domain", ORG.publicKey, { fetch: nothing.fetch })).problem, "not a host name that can be checked");
  assert.equal(nothing.asked.length, 0, "nothing is fetched for a name that can't be checked");
});

test("organisations: checking a mandate's organisation uses the domain it signed", async () => {
  const { mandate } = issueMandate(ORG, { organisationName: "Harrow Supplies", domain: DOMAIN, agent: AGENT.publicKey, side: "seller", unit: "GBP", limit: 1, expires: 2_000_000_000 });
  const w = web({ [WELL_KNOWN]: { body: doc() } });
  assert.equal((await checkMandateOrganisation(mandate, { fetch: w.fetch, now: at })).ok, true);
  const v1 = issueMandate(ORG, { organisationName: "x", agent: AGENT.publicKey, side: "seller", unit: "GBP", limit: 1, expires: 2_000_000_000 }).mandate;
  assert.match((await checkMandateOrganisation(v1)).problem!, /names no domain/);
});
