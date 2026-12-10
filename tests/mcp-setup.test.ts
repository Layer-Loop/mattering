/**
 * The setup tools of @mattering/mcp (`mattering-mcp setup`): a server of their
 * own, apart from the negotiation tools, with a setup key. They read the
 * company's set-up, draft and check changes, and submit only when the user
 * asked; nothing they write is said to be live.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SETUP_TOOLS, SetupServer, TOOLS } from "../packages/mcp/src/index.ts";

const KEY = "mk_setup_test_" + "b".repeat(32);

function standIn() {
  const stamp = { updatedAt: "2026-12-10T09:00:00.000Z", updatedBy: "finance@example.test" };
  const product = { id: "prd_0000000000000001", identifier: "B-112", name: "Steel bracket B-112", title: "Steel bracket B-112", unit: "GBP pence", minPrice: 600, maxPrice: 1000, baseLimit: 762, version: 2, ...stamp };
  const drafts: Record<string, any>[] = [];
  const sent: { method: string; path: string; body?: any }[] = [];
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method, path, body });
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${KEY}`) return reply(401, { error: { code: "unauthorised", message: "no" } });
    const setupKey = { scope: "products" };
    if (path === "/house-terms") return reply(200, { houseTerms: null, versions: [], setupKey });
    if (path === "/products") return reply(200, { products: [product], setupKey });
    if (path === "/products/B-112") return reply(200, { product, versions: [], setupKey });
    if (path === "/rules") return reply(200, { rules: [], setupKey });
    if (method === "POST" && path === "/drafts") {
      if (body.items.some((i: { kind: string }) => i.kind !== "product")) return reply(403, { error: { code: "forbidden", message: "items[0]: this setup key drafts products, not rules" } });
      const items = body.items.map((i: any) => ({ kind: "product", identifier: i.definition.identifier, ok: true, resolved: { unit: "GBP pence", minPrice: 600, maxPrice: 1000, sellerLimits: { limit: i.definition.baseLimit } } }));
      const draft = { id: `drf_${String(drafts.length).padStart(20, "0")}`, state: "open", items: body.items, by: { name: "Pricing bot", scope: "products" }, createdAt: "", check: { ok: true, checkedAt: "", items } };
      drafts.push(draft);
      return reply(201, { draft });
    }
    const m = /^\/drafts\/(drf_\d{20})(\/submit)?$/.exec(path);
    const d = m && drafts.find((x) => x.id === m[1]);
    if (d && m[2] && method === "POST") return reply(200, { draft: Object.assign(d, { state: "submitted" }) });
    if (d && method === "DELETE") return reply(200, { draft: Object.assign(d, { state: "withdrawn" }) });
    if (d) return reply(200, { draft: d });
    if (path === "/drafts") return reply(200, { drafts });
    return reply(404, { error: { code: "not-found", message: path } });
  };
  return { fetch, sent, drafts };
}

const call = async (server: SetupServer, name: string, args: Record<string, unknown> = {}) => (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as { result: { content: { text: string }[]; structuredContent?: any; isError?: boolean } };

test("mcp setup: a server of its own: setup tools only, and none of them among the negotiation tools", async () => {
  const { fetch } = standIn();
  const server = new SetupServer({ setupKey: KEY, baseUrl: "https://api.example/api/v1", fetch, client: { attempts: 1 } });
  const init = (await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })) as { result: { serverInfo: { name: string }; instructions: string } };
  assert.equal(init.result.serverInfo.name, "mattering-setup");
  assert.match(init.result.instructions, /Nothing you write goes live/);
  const listed = ((await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  assert.deepEqual(listed, ["read_setup", "read_setup_item", "draft_setup_change", "check_setup_draft", "submit_setup_draft", "get_setup_draft", "withdraw_setup_draft"]);
  assert.equal(listed.some((n) => TOOLS.some((t) => t.name === n)), false);
  assert.equal(TOOLS.some((t) => SETUP_TOOLS.some((s) => s.name === t.name)), false, "the negotiation server has no setup tools");
});

test("mcp setup: read, draft and check; submit only when the user asked; a refusal comes back as one", async () => {
  const { fetch, sent, drafts } = standIn();
  const server = new SetupServer({ setupKey: KEY, baseUrl: "https://api.example/api/v1", fetch, client: { attempts: 1 } });
  const overview = await call(server, "read_setup");
  assert.match(overview.result.content[0]!.text, /This key drafts products\. House terms: none yet; 1 products; 0 rule sets\./);
  const item = (await call(server, "read_setup_item", { kind: "product", id: "B-112" })).result.structuredContent;
  assert.deepEqual([item.id, item.version, item.definition.id, item.definition.baseLimit], ["prd_0000000000000001", 2, undefined, 762]);

  const drafted = await call(server, "draft_setup_change", { items: [{ kind: "product", target: item.id, definition: { ...item.definition, baseLimit: 740 } }] });
  const text = drafted.result.content[0]!.text;
  assert.match(text, /Nothing here is live until a person approves it/);
  assert.match(text, /Draft drf_0+ is open\. It passes\. Tell your user what it changes; submit it only if they ask\./);
  assert.match(text, /passes: product B-112 \(range 600 to 1000 GBP pence; seller's limit 740 GBP pence\)/);
  const id = drafts[0]!.id;

  const early = await call(server, "submit_setup_draft", { draftId: id, askedByUser: false });
  assert.equal(early.result.isError, true);
  assert.match(early.result.content[0]!.text, /^Not yet: show your user the check/);
  assert.equal(sent.some((s) => s.path.endsWith("/submit")), false);
  const submitted = await call(server, "submit_setup_draft", { draftId: id, askedByUser: true });
  assert.match(submitted.result.content[0]!.text, /is submitted\. Waiting for a person in the console; not live\./);
  assert.equal((await call(server, "withdraw_setup_draft", { draftId: id })).result.structuredContent.draft.state, "withdrawn");

  const refused = await call(server, "draft_setup_change", { items: [{ kind: "rules", definition: {} }] });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0]!.text, /Refused by Mattering \(forbidden\): items\[0\]: this setup key drafts products, not rules/);
  assert.equal((await call(server, "get_setup_draft", { draftId: "nope" })).result.isError, true);
  // Items are named as a person would: the house terms once, a product and a rule set by kind and identifier.
  assert.match((await call(server, "get_setup_draft")).result.content[0]!.text, /drf_0+ withdrawn: product B-112$/m);
  drafts[0]!.check.items = [{ kind: "house-terms", identifier: "house terms", ok: true }, { kind: "rules", identifier: "freight-lead-time", ok: false, problem: "a test fails" }];
  const named = (await call(server, "get_setup_draft", { draftId: id })).result.content[0]!.text;
  assert.match(named, /^passes: house terms$/m);
  assert.match(named, /^FAILS: rule set freight-lead-time — a test fails$/m);
});
