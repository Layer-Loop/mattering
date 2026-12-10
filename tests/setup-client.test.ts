/**
 * Setting up through the SDK and `mattering-setup`, against a stand-in for the
 * hosted API's setup routes (Mattering Cloud): read in full, pull to files,
 * push what changed as one draft, refuse a stale copy, keep to the key's scope.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Mattering, MatteringApiError } from "@mattering/client";
import { main } from "../packages/client/src/setup-cli.ts";

const KEY = "mk_setup_test_" + "a".repeat(32);

/** The hosted setup routes, in memory: enough to see what the SDK and the command send. */
function standIn(scope: "products" | "terms-rules") {
  const stamp = { updatedAt: "2026-12-10T09:00:00.000Z", updatedBy: "finance@example.test" };
  const state = {
    house: { terms: { payment: { default: "net-30", choices: [{ id: "net-30", value: 30 }] } }, version: 1, ...stamp } as { terms: unknown; version: number } | null,
    products: [{ id: "prd_0000000000000001", identifier: "B-112", name: "Steel bracket B-112", title: "Steel bracket B-112", unit: "GBP pence", minPrice: 600, maxPrice: 1000, baseLimit: 762, version: 2, ...stamp }] as Record<string, unknown>[],
    rules: [] as Record<string, unknown>[],
    drafts: [] as Record<string, any>[],
    sent: [] as { method: string; path: string; body?: any; auth: string | null }[],
  };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = new Headers(init?.headers).get("authorization");
    state.sent.push({ method, path, body, auth });
    if (auth !== `Bearer ${KEY}`) return reply(401, { error: { code: "unauthorised", message: "that setup key is not recognised" } });
    const setupKey = { scope };
    if (method === "GET" && path === "/house-terms") return reply(200, { houseTerms: state.house, versions: [], setupKey });
    if (method === "GET" && path === "/products") return reply(200, { products: state.products, setupKey });
    if (method === "GET" && path === "/rules") return reply(200, { rules: state.rules, setupKey });
    if (method === "POST" && path === "/drafts") {
      const allowed = scope === "products" ? ["product"] : ["house-terms", "rules"];
      if (body.items.some((i: { kind: string }) => !allowed.includes(i.kind))) return reply(403, { error: { code: "forbidden", message: "out of scope" } });
      const items = body.items.map((i: any) => ({ kind: i.kind, identifier: i.definition?.identifier ?? "house terms", ok: !(i.definition?.baseLimit < 0), ...(i.definition?.baseLimit < 0 ? { problem: "product.baseLimit: want a number from 0" } : { resolved: { unit: "GBP pence", minPrice: 600, maxPrice: 1000, sellerLimits: { limit: i.definition?.baseLimit ?? 0 } } }) }));
      const draft = { id: `drf_${String(state.drafts.length).padStart(20, "0")}`, state: "open", items: body.items, by: { name: "Pricing bot", scope }, createdAt: "2026-12-10T10:00:00.000Z", check: { ok: items.every((c: any) => c.ok), checkedAt: "", items } };
      state.drafts.push(draft);
      return reply(201, { draft });
    }
    if (method === "GET" && path.startsWith("/drafts")) return path === "/drafts" ? reply(200, { drafts: [...state.drafts].reverse() }) : reply(200, { draft: state.drafts.find((d) => path.endsWith(d.id)) });
    const submit = /^\/drafts\/(drf_\d{20})\/submit$/.exec(path);
    if (method === "POST" && submit) {
      const d = state.drafts.find((x) => x.id === submit[1])!;
      d.state = "submitted";
      return reply(200, { draft: d });
    }
    return reply(404, { error: { code: "not-found", message: path } });
  };
  return { state, fetch };
}

function run(fetch: typeof globalThis.fetch, dir: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  return main([...args, "--dir", dir], { MATTERING_SETUP_KEY: KEY, MATTERING_BASE_URL: "https://api.example/api/v1" }, { out: (l) => out.push(l), err: (l) => err.push(l) }, fetch).then((code) => ({ code, out: out.join("\n"), err: err.join("\n") }));
}

test("setup: the SDK reads with a setup key and writes drafts; without one it says which key it wants", async () => {
  const { fetch, state } = standIn("products");
  const plain = new Mattering({ baseUrl: "https://api.example/api/v1", fetch, attempts: 1 });
  await assert.rejects(plain.setup.products(), (e: unknown) => e instanceof MatteringApiError && e.status === 401 && /needs a setup key/.test(e.message));
  const m = new Mattering({ setupKey: KEY, baseUrl: "https://api.example/api/v1", fetch, attempts: 1 });
  const { products, setupKey } = await m.setup.products();
  assert.deepEqual([products[0]!.identifier, setupKey.scope], ["B-112", "products"]);
  const draft = await m.setup.drafts.write([{ kind: "product", target: "B-112", definition: { identifier: "B-112", baseLimit: 740 } }]);
  assert.equal(draft.check.ok, true);
  assert.equal((await m.setup.drafts.submit(draft.id)).state, "submitted");
  assert.equal(state.sent.filter((s) => s.method === "POST").every((s) => s.auth === `Bearer ${KEY}`), true);
});

test("setup: mattering-setup pulls to files, pushes only what changed as one draft, and submits it if it passes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mattering-setup-"));
  try {
    const { fetch, state } = standIn("products");
    const pulled = await run(fetch, dir, "pull");
    assert.equal(pulled.code, 0, pulled.err);
    assert.match(pulled.out, /Pulled house terms v1, 1 products and 0 rule sets/);
    const file = join(dir, "products", "B-112.json");
    const onDisk = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(onDisk.id, undefined, "the definition only: no id, version or stamps");
    assert.equal(onDisk.baseLimit, 762);

    assert.match((await run(fetch, dir, "push")).out, /Nothing to push/);
    writeFileSync(file, JSON.stringify({ ...onDisk, baseLimit: 740 }));
    writeFileSync(join(dir, "products", "B-113.json"), JSON.stringify({ ...onDisk, identifier: "B-113", baseLimit: 700 }));
    // A products key leaves the house terms alone, and says so.
    writeFileSync(join(dir, "house-terms.json"), JSON.stringify({ payment: { default: "net-14", choices: [{ id: "net-14", value: 14 }] } }));
    const pushed = await run(fetch, dir, "push", "--submit");
    assert.equal(pushed.code, 0, pushed.err);
    assert.match(pushed.err, /Not drafted, as this key drafts products only: house-terms\.json/);
    const sent = state.drafts[0]!.items;
    assert.deepEqual(sent.map((i: any) => [i.kind, i.target, i.definition.identifier, i.definition.baseLimit]), [["product", "prd_0000000000000001", "B-112", 740], ["product", undefined, "B-113", 700]]);
    assert.match(pushed.out, /ok   products\/B-112\.json \(B-112\)/);
    assert.match(pushed.out, /Submitted: drf_0+ waits on the console's Approvals page/);
    assert.equal(state.drafts[0]!.state, "submitted");

    // A failing check: exit 1, and not submitted.
    writeFileSync(file, JSON.stringify({ ...onDisk, baseLimit: -1 }));
    const failing = await run(fetch, dir, "push", "--submit");
    assert.equal(failing.code, 1);
    assert.match(failing.out, /FAIL products\/B-112\.json \(B-112\): product\.baseLimit: want a number from 0/);
    assert.equal(state.drafts[1]!.state, "open");

    // Someone saves a newer version: the copy is stale, and nothing is sent.
    (state.products[0] as { version: number }).version = 3;
    const before = state.drafts.length;
    const stale = await run(fetch, dir, "push");
    assert.equal(stale.code, 1);
    assert.match(stale.err, /products\/B-112\.json: pulled version 2; version 3 is live/);
    assert.equal(state.drafts.length, before);

    assert.match((await run(fetch, dir, "drafts")).out, /drf_0+1 {2}open/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup: mattering-setup needs a setup key from the environment, and a pull before a push", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mattering-setup-"));
  try {
    const { fetch } = standIn("terms-rules");
    const err: string[] = [];
    assert.equal(await main(["pull"], {}, { out: () => {}, err: (l) => err.push(l) }, fetch), 2);
    assert.match(err.join(""), /Set MATTERING_SETUP_KEY/);
    const early = await run(fetch, dir, "push");
    assert.deepEqual([early.code, /nothing pulled here yet/.test(early.err)], [1, true]);
    await run(fetch, dir, "pull");
    writeFileSync(join(dir, "house-terms.json"), JSON.stringify({ payment: { default: "net-14", choices: [{ id: "net-14", value: 14 }] } }));
    const pushed = await run(fetch, dir, "push");
    assert.equal(pushed.code, 0, pushed.err);
    assert.match(pushed.out, /It passes\. Push with --submit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
