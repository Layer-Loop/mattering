/**
 * @mattering/client against the platform API, in one process: an organiser
 * and its counterparties each with their own client, sealing locally, as they
 * would from their own machines.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { MatteringError, checkOrganisation, closeTime, generateKeyPair, scheduleClock, termSheetHash, type BeaconInfo, type OrganisationCheck, type TermSheet } from "@mattering/core";
import { TestBeacon, WallTestClock } from "@mattering/core/testing";
import { memoryStore } from "@mattering/witness";
import { Mattering, MatteringApiError, type EvidenceBundle, type Participant } from "@mattering/client";
import { LocalLogHost } from "../apps/showcase/src/log-host.ts";
import { localPlatform } from "../apps/platform/src/api.ts";

const ROUND_MS = 100;
const KEY = "mk_test_clientsdk00000000000";
const BASE = "https://api.example/api/v1";
const timers: ReturnType<typeof setInterval>[] = [];
after(() => timers.forEach(clearInterval));

interface Sent {
  method: string;
  path: string;
  body: string;
  idempotencyKey: string | null;
}

async function platform(options: { loseFirstBidReply?: boolean; checkOrganisation?: (domain: string, key: string) => Promise<OrganisationCheck> } = {}) {
  const clock = new WallTestClock(new TestBeacon(), Date.now() - 10 * ROUND_MS, ROUND_MS);
  const sourceFor = () => clock.source();
  const log = await LocalLogHost.open({
    store: memoryStore(),
    source: sourceFor(),
    origin: "client.example/log",
    minCosignIntervalMs: ROUND_MS,
    ownCosigner: { name: "client.example/cosigner", secretKey: generateKeyPair().secretKey, state: {}, persist: async () => {}, clock: scheduleClock(sourceFor()) },
  });
  const p = localPlatform({
    keys: { [KEY]: "Northbank Receivables" },
    base: "/api/v1",
    session: { ...(options.checkOrganisation ? { checkOrganisation: options.checkOrganisation } : {}), mode: "simulated", sourceFor, timeOfRound: (r) => clock.timeOfRound(r), log, roundMs: ROUND_MS, releaseAfter: 3, timeScale: 0.05, fetch: async () => ({ ok: true, status: 200 }) },
  });
  // The host's timers.
  timers.push(setInterval(() => void p.work().catch(() => {}), 50));
  const sent: Sent[] = [];
  let lose = options.loseFirstBidReply ?? false;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method === "POST") sent.push({ method: request.method, path: url.pathname, body: await request.clone().text(), idempotencyKey: request.headers.get("idempotency-key") });
    const response = await p.fetch(request);
    // The request arrives and is acted on, but its reply never comes back.
    if (lose && url.pathname.endsWith("/bids")) {
      lose = false;
      throw new TypeError("network connection lost");
    }
    return response;
  };
  const beacon = clock.testBeacon.info as BeaconInfo;
  const client = (apiKey?: string) => new Mattering({ baseUrl: BASE, fetch: fetch as typeof globalThis.fetch, acceptedBeacons: [beacon], pollMs: 50, ...(apiKey ? { apiKey } : {}) });
  return { client, sent, beacon, fetch, host: p.host };
}

test("client: a funding auction with the SDK; funders seal locally, the desk's own key opens the bids, and everyone checks the result", async () => {
  const w = await platform();
  const desk = w.client(KEY);
  const session = await desk.sessions.create({
    mechanism: "sealed-bid-auction",
    terms: { item: "Funding of invoice INV-88213: £250,000, due 2027-03-01", unit: "bps", minBid: 50, maxBid: 1500, rule: "lowest-bid", reserve: 900 },
    timing: { biddingSeconds: 30 },
    invitations: [{ label: "Funder A" }, { label: "Funder B" }, { label: "Funder C" }],
  });
  assert.ok(session.secrets().identity, "the desk's age identity was made here");
  assert.ok(!w.sent.some((s) => s.body.includes(session.secrets().identity!)), "and never sent");

  // Each funder has its own client and no API key: just the invitation.
  const funders: Participant[] = [];
  for (const inv of session.invitations) funders.push(await w.client().join(inv.code!));
  await session.open();
  const amounts = [731, 677, 905];
  await Promise.all(
    funders.map(async (f, i) => {
      const next = await f.next();
      assert.equal(next.kind, "bid");
      await f.bid(amounts[i]!);
    }),
  );
  const funderPosts = w.sent.filter((s) => s.path.endsWith("/bids"));
  assert.equal(funderPosts.length, 3);
  assert.ok(funderPosts.every((s) => !/"amount"/.test(s.body)), "no amount ever left a funder's machine");

  // The desk's client opens the bids with its own key and publishes; funders just wait.
  const result = await session.result();
  assert.deepEqual([(result.outcome as any).winner.label, (result.outcome as any).winner.amount], ["Funder B", 677]);
  const checked = await session.verify();
  assert.deepEqual([checked.ok, checked.matchesReported, (checked.outcome as any).winner.amount], [true, true, 677]);
  const asFunder = await funders[0]!.result();
  assert.equal((asFunder.outcome as any).winner.label, "Funder B");
  const funderCheck = await funders[0]!.verify();
  assert.equal(funderCheck.ok, false, "a funder cannot open the other bids under organiser confidentiality");
});

test("client: a negotiation with the SDK; each firm issues its agent's mandate locally, and the clients disclose each round themselves", async () => {
  const w = await platform();
  const desk = w.client(KEY);
  const session = await desk.sessions.create({
    mechanism: "negotiation",
    terms: { item: "Receivable RCV-4471: £120,000, due in 60 days", unit: "GBP", minPrice: 100_000, maxPrice: 120_000, rounds: 3 },
    timing: { biddingSeconds: 30 },
    invitations: [{ role: "buyer", label: "Northbank Capital" }, { role: "seller", label: "Harrow Supplies" }],
  });
  const expires = closeTime(w.beacon, 10_000_000);
  const code = (role: string) => session.invitations.find((i) => i.role === role)!.code!;
  const buyer = await w.client().join(code("buyer"), { limit: 116_000, organisation: { keys: generateKeyPair(), name: "Northbank Capital", expires } });
  const seller = await w.client().join(code("seller"), { limit: 112_000, organisation: { keys: generateKeyPair(), name: "Harrow Supplies", expires } });
  assert.equal(buyer.role, "buyer");
  await buyer.checkIn();

  // The agent's own safeguard: an offer beyond its mandate is refused before anything is sent.
  assert.equal((await buyer.next()).kind, "bid");
  await assert.rejects(buyer.offer(117_000), MatteringError);

  const plan = { buyer: [104_000, 114_000], seller: [118_000, 113_000] };
  const run = async (side: Participant, prices: number[]) => {
    for (;;) {
      const next = await side.next();
      if (next.kind !== "bid") return next;
      await side.offer(prices[next.round - 1]!);
    }
  };
  const [b, s] = await Promise.all([run(buyer, plan.buyer), run(seller, plan.seller)]);
  assert.equal(b.kind, "finished");
  assert.deepEqual(b.kind === "finished" && b.result.outcome, { kind: "negotiation", round: 2, deal: true, price: 113_500, buyerOffer: 114_000, sellerOffer: 113_000 });
  assert.equal(s.kind, "finished");
  assert.equal(w.sent.filter((x) => x.path.endsWith("/disclose")).length >= 2, true, "a side disclosed each opened round");
  // Given only an item, the session still opens with a term sheet: the item alone, named by every round.
  const itemOnly = termSheetHash({ format: "mattering.term-sheet/1", title: "Receivable RCV-4471: £120,000, due in 60 days" });
  for (const side of [buyer, seller]) assert.deepEqual(await side.verify(), { ok: true, outcome: { deal: true, price: 113_500, round: 2 }, matchesReported: true, termSheet: itemOnly });
  const resumed = w.client().resume(seller.secrets());
  assert.equal((await resumed.state()).phase, "finished", "a participant picks up again from its secrets");
});

test("client: it will not seal to a beacon it does not accept, and a retried bid after a lost reply is the same bid", async () => {
  const w = await platform({ loseFirstBidReply: true });
  const desk = w.client(KEY);
  const create = { mechanism: "sealed-bid-auction", terms: { item: "x", unit: "GBP", minBid: 1, maxBid: 100, rule: "highest-bid" }, timing: { biddingSeconds: 30 }, confidentiality: "public", invitations: [{}, {}] };
  const session = await desk.sessions.create(create);
  // A client left on its default, drand quicknet, joins a session whose clock is a test beacon.
  const strict = new Mattering({ baseUrl: BASE, fetch: w.fetch as typeof fetch, pollMs: 50 });
  const careful = await strict.join(session.invitations[0]!.code!);
  const trusting = await w.client().join(session.invitations[1]!.code!);
  await session.open();
  await assert.rejects(careful.bid(50), (e: unknown) => e instanceof MatteringApiError && e.code === "untrusted-policy");
  assert.equal(w.sent.filter((s) => s.path.endsWith("/bids")).length, 0, "nothing was sent");

  // The first reply is lost; the client retries with the same Idempotency-Key and gets the same receipt.
  const receipt = await trusting.bid(60);
  const posts = w.sent.filter((s) => s.path.endsWith("/bids"));
  assert.equal(posts.length, 2);
  assert.equal(posts[0]!.idempotencyKey, posts[1]!.idempotencyKey);
  assert.equal((receipt as { round: number }).round, 1);
  assert.equal((await session.state()).round!.bids, 1, "one bid, not two");
});

test("client: a firm that names its domain is verified on joining, the other side sees it, and one whose domain doesn't publish its key is refused", async () => {
  const harrow = generateKeyPair();
  // A stand-in for the web: harrowsupplies.example publishes Harrow's organisation key; nothing else is published.
  const published = { "https://harrowsupplies.example/.well-known/mattering.json": JSON.stringify({ format: "mattering.organisation/1", domain: "harrowsupplies.example", name: "Harrow Supplies Ltd", keys: [harrow.publicKey] }) } as Record<string, string>;
  const fakeWeb = async (url: string) => (published[url] ? new Response(published[url]) : new Response("", { status: 404 }));
  const w = await platform({ checkOrganisation: (domain, key) => checkOrganisation(domain, key, { fetch: fakeWeb, resolver: "https://dns.example/resolve" }) });
  const desk = w.client(KEY);
  const session = await desk.sessions.create({ mechanism: "negotiation", terms: { item: "x", unit: "GBP", minPrice: 1, maxPrice: 200_000, rounds: 1 }, timing: { biddingSeconds: 30 }, invitations: [{ role: "buyer", label: "Northbank" }, { role: "seller", label: "Harrow" }] });
  const code = (role: string) => session.invitations.find((i) => i.role === role)!.code!;
  const expires = closeTime(w.beacon, 10_000_000);

  // A firm naming a domain that does not publish its key is refused, and says why.
  await assert.rejects(w.client().join(code("seller"), { limit: 100_000, organisation: { keys: generateKeyPair(), name: "Harrow Supplies", domain: "harrowsupplies.example", expires } }), (e: unknown) => e instanceof MatteringApiError && e.code === "unverified" && /well-known file does not list this key/.test(e.message));
  // Harrow's real key is verified.
  const seller = await w.client().join(code("seller"), { limit: 100_000, organisation: { keys: harrow, name: "Harrow Supplies", domain: "harrowsupplies.example", expires } });
  const buyer = await w.client().join(code("buyer"), { limit: 120_000, organisation: { keys: generateKeyPair(), name: "Northbank", expires } });
  const mine = (await seller.state()).you!;
  assert.deepEqual([mine.organisation?.domain, mine.organisation?.verified, mine.organisation?.via, mine.organisation?.name], ["harrowsupplies.example", true, "well-known", "Harrow Supplies Ltd"]);
  const theirs = (await buyer.state()).you!.counterparty!;
  assert.deepEqual([theirs.label, theirs.organisation?.domain, theirs.organisation?.verified], ["Harrow", "harrowsupplies.example", true], "the buyer sees who it faces, verified");
  assert.equal((await seller.state()).you!.counterparty!.organisation, undefined, "a firm that named no domain is not shown as verified");

  // A server that can't check organisations refuses a mandate naming a domain, rather than accepting it unchecked.
  const unchecked = await platform();
  const s2 = await unchecked.client(KEY).sessions.create({ mechanism: "negotiation", terms: { item: "x", unit: "GBP", minPrice: 1, maxPrice: 200_000, rounds: 1 }, invitations: [{ role: "buyer" }, { role: "seller" }] });
  await assert.rejects(unchecked.client().join(s2.invitations.find((i) => i.role === "seller")!.code!, { limit: 100_000, organisation: { keys: harrow, name: "Harrow Supplies", domain: "harrowsupplies.example", expires } }), (e: unknown) => e instanceof MatteringApiError && e.code === "unsupported");
});

test("client: an auction for a term sheet; bidders join on those terms, every bid is signed against them, and a participant refuses a round for other terms", async () => {
  const w = await platform();
  const desk = w.client(KEY);
  const sheet: TermSheet = { format: "mattering.term-sheet/1", title: "500 galvanised steel brackets, type B-112", quantity: { amount: 500, unit: "units" }, delivery: "Within 14 days", priceCovers: "Price per unit, delivery included" };
  const hash = termSheetHash(sheet);
  await assert.rejects(desk.sessions.create({ mechanism: "sealed-bid-auction", terms: { sheet: { ...sheet, colour: "blue" }, unit: "GBP", minBid: 1, maxBid: 100, rule: "lowest-bid" }, invitations: [{ label: "A" }, { label: "B" }] }), (e: unknown) => e instanceof MatteringApiError && e.code === "invalid" && /terms\.sheet/.test(e.message));
  await assert.rejects(desk.sessions.create({ mechanism: "sealed-bid-auction", terms: { sheet, item: "Something else", unit: "GBP", minBid: 1, maxBid: 100, rule: "lowest-bid" }, invitations: [{ label: "A" }, { label: "B" }] }), (e: unknown) => e instanceof MatteringApiError && /terms\.item/.test(e.message));

  const session = await desk.sessions.create({ mechanism: "sealed-bid-auction", terms: { sheet, unit: "GBP", minBid: 1, maxBid: 100, rule: "lowest-bid" }, timing: { biddingSeconds: 30 }, invitations: [{ label: "Supplier A" }, { label: "Supplier B" }] });
  const [a, b] = session.invitations.map((i) => i.code!);
  // A supplier whose owner approved other terms will not join.
  await assert.rejects(w.client().join(a!, { expectTermSheet: termSheetHash({ ...sheet, quantity: { amount: 400, unit: "units" } }) }), (e: unknown) => e instanceof MatteringApiError && e.code === "untrusted-terms");
  const supplierA = await w.client().join(a!, { expectTermSheet: hash });
  const supplierB = await w.client().join(b!);
  assert.equal(supplierB.secrets().termSheet, hash, "a participant pins the terms it joined on");
  await session.open();
  await supplierA.next();
  await supplierA.bid(41);
  // A participant pinned to other terms, as if the terms had changed after it joined, refuses to bid.
  const moved = w.client().resume({ ...supplierB.secrets(), termSheet: termSheetHash({ ...sheet, delivery: "Within 90 days" }) });
  await assert.rejects(moved.bid(39), (e: unknown) => e instanceof MatteringApiError && e.code === "untrusted-policy" && /other terms/.test(e.message));
  await supplierB.bid(44);

  await session.result();
  const checked = await session.verify();
  assert.deepEqual([checked.ok, checked.termSheet, (checked.outcome as any).winner.amount], [true, hash, 41], "the result is a result for these terms");
  // Evidence with another sheet does not check out.
  const evidence = (await w.client(KEY).request("GET", `/sessions/${session.id}/evidence`, { auth: KEY })) as EvidenceBundle;
  assert.equal(evidence.termSheet?.title, sheet.title);
  const swapped = await w.client(KEY).verify({ ...evidence, termSheet: { ...sheet, quantity: { amount: 400, unit: "units" } } }, null, session.secrets().identity);
  assert.deepEqual([swapped.ok, swapped.problem], [false, "terms: the term sheet is not the one the policy names"]);
});

test("client: limits stay sealed after a server-sealed negotiation; a side that chooses to disclose its own is the only one shown, and each side gets its own opening", async () => {
  const w = await platform();
  const desk = w.client(KEY);
  const session = await desk.sessions.create({ mechanism: "negotiation", sealing: "server", watch: true, terms: { item: "x", unit: "GBP", minPrice: 1, maxPrice: 1000, rounds: 1 }, timing: { biddingSeconds: 30 }, invitations: [{ role: "buyer", label: "Buyer" }, { role: "seller", label: "Seller" }] });
  const code = (role: string) => session.invitations.find((i) => i.role === role)!.code!;
  const buyer = await w.client().join(code("buyer"), { limit: 700 });
  const seller = await w.client().join(code("seller"), { limit: 400, discloseLimit: true });
  await buyer.checkIn();
  for (const [p, price] of [[buyer, 600], [seller, 500]] as const) {
    await p.next();
    await p.offer(price);
  }
  await buyer.result();
  const watched = (await w.host.session(session.id).call({ method: "GET", path: "/watch/disclosure", query: { round: "1" }, caller: { role: "public" } })).body as { openings: Record<string, { limit: number }> };
  assert.deepEqual(Object.keys(watched.openings), ["seller"], "only the side that chose to disclose its limit is shown");
  assert.equal(watched.openings.seller!.limit, 400);
  const mine = (await buyer.state()).you!;
  assert.equal(mine.limitOpening?.limit, 700, "each side can fetch its own opening, for an auditor or a dispute");
  assert.equal((await seller.state()).you!.counterparty && "limitOpening" in (await seller.state()).you!.counterparty!, false, "and never the other side's");
});
