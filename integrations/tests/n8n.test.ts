/**
 * The n8n nodes against a stand-in for n8n and for the Mattering API: the
 * requests each operation sends, the webhook n8n subscribes and removes, and
 * deliveries checked by their signature, signed as Mattering Cloud signs them.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { Mattering } from "../n8n/nodes/Mattering/Mattering.node";
import { MatteringTrigger } from "../n8n/nodes/Mattering/MatteringTrigger.node";

type Sent = { method: string; url: string; body?: any; qs?: any; headers?: any };

function api(replies: Record<string, unknown>) {
  const sent: Sent[] = [];
  const helpers = {
    httpRequestWithAuthentication: async function (this: unknown, credential: string, options: Sent) {
      assert.equal(credential, "matteringApi");
      sent.push(options);
      const key = `${options.method} ${options.url.replace("https://mattering.example/api/v1", "")}`;
      if (!(key in replies)) throw new Error(`unexpected ${key}`);
      return replies[key];
    },
    returnJsonArray: (items: unknown[]) => items.map((json) => ({ json })),
  };
  return { sent, helpers, getCredentials: async () => ({ apiKey: "mk_test_x", baseUrl: "https://mattering.example/api/v1/" }) };
}

function executing(params: Record<string, unknown>, replies: Record<string, unknown>) {
  const a = api(replies);
  const context = {
    ...a,
    getInputData: () => [{ json: {} }],
    getNodeParameter: (name: string, _i: number, fallback?: unknown) => (name in params ? params[name] : fallback),
    continueOnFail: () => false,
    getNode: () => ({ name: "Mattering" }),
  };
  return { context, sent: a.sent };
}

test("n8n: start a negotiation from a product, with its fields, once however often the workflow retries", async () => {
  const created = { id: "ses_0123456789abcdef01234567", phase: "created", invitations: [{ role: "buyer", code: "inv_b" }, { role: "seller", code: "inv_s" }] };
  const { context, sent } = executing({ resource: "negotiation", operation: "start", product: "LDS-BRS", buyerLabel: "Harrow Supplies", sellerLabel: "Northern Haulage", options: { fields: '{"pallets": 12, "collectionDate": "2027-01-14"}', rounds: 2, idempotencyKey: "order-5521" } }, { "POST /sessions": created });
  const out = await new Mattering().execute.call(context as never);
  assert.deepEqual(out[0]![0]!.json, created);
  assert.deepEqual(sent[0], {
    method: "POST",
    url: "https://mattering.example/api/v1/sessions",
    json: true,
    body: { mechanism: "negotiation", sealing: "server", product: "LDS-BRS", fields: { pallets: 12, collectionDate: "2027-01-14" }, terms: { rounds: 2 }, timing: { biddingSeconds: 300 }, invitations: [{ role: "buyer", label: "Harrow Supplies" }, { role: "seller", label: "Northern Haulage" }] },
    headers: { "Idempotency-Key": "order-5521" },
  } as never);
  const bad = executing({ resource: "negotiation", operation: "start", product: "LDS-BRS", buyerLabel: "A", sellerLabel: "B", options: { fields: "{pallets: 12" } }, {});
  await assert.rejects(new Mattering().execute.call(bad.context as never), /Fields: want a JSON object/);
});

test("n8n: read a result, products and approvals", async () => {
  const run = async (params: Record<string, unknown>, replies: Record<string, unknown>) => {
    const { context, sent } = executing(params, replies);
    const out = await new Mattering().execute.call(context as never);
    return { json: out[0]!.map((x) => x.json), sent };
  };
  const result = await run({ resource: "negotiation", operation: "result", sessionId: "ses_1" }, { "GET /sessions/ses_1/result": { outcome: { deal: true, price: 900 } } });
  assert.deepEqual(result.json, [{ outcome: { deal: true, price: 900 } }]);
  // A deal's agreement record: whole, with its hash from the result.
  const record = { format: "mattering.agreement/1", price: { unit: "GBP", price: 940 }, agreedAt: { round: 2, beaconRound: 34676224, time: "2027-01-12T10:15:00Z" }, issuer: { key: "6d80", name: "Mattering Cloud (demonstration)" }, signature: "0f3a" };
  const agreement = await run({ resource: "negotiation", operation: "agreement", sessionId: "ses_1" }, { "GET /sessions/ses_1/agreement": record, "GET /sessions/ses_1/result": { outcome: { deal: true, price: 940 }, agreement: { hash: "a619c05c" } } });
  assert.deepEqual(agreement.json, [{ sessionId: "ses_1", hash: "a619c05c", price: 940, unit: "GBP", agreedAt: "2027-01-12T10:15:00Z", signedBy: "Mattering Cloud (demonstration)", record }]);
  const products = await run({ resource: "product", operation: "getAll" }, { "GET /products": { products: [{ identifier: "A" }, { identifier: "B" }] } });
  assert.deepEqual(products.json, [{ identifier: "A" }, { identifier: "B" }], "one item per product");
  const pending = await run({ resource: "approval", operation: "getAll", filters: { status: "pending" } }, { "GET /approvals": { approvals: [{ id: "apr_1" }] } });
  assert.deepEqual([pending.json, pending.sent[0]!.qs], [[{ id: "apr_1" }], { status: "pending" }]);
});

const sign = (secret: string, body: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;

function hooking(event: string, replies: Record<string, unknown>, staticData: Record<string, unknown> = {}) {
  const a = api(replies);
  const context = { ...a, getNodeParameter: () => event, getNodeWebhookUrl: () => "https://n8n.example/webhook/abc/webhook", getWorkflowStaticData: () => staticData };
  return { context, sent: a.sent, staticData };
}

test("n8n trigger: activating subscribes a Mattering webhook for the chosen events, and deactivating removes it", async () => {
  const methods = new MatteringTrigger().webhookMethods.default;
  const on = hooking("noDeal", { "POST /webhooks": { id: "whk_1", secret: "whsec_s" }, "GET /webhooks": { webhooks: [{ id: "whk_1", url: "https://n8n.example/webhook/abc/webhook" }] }, "DELETE /webhooks/whk_1": {} });
  assert.equal(await methods.checkExists.call(on.context as never), false);
  assert.equal(await methods.create.call(on.context as never), true);
  assert.deepEqual(on.sent[0]!.body, { url: "https://n8n.example/webhook/abc/webhook", events: ["session.finished", "session.cancelled", "session.expired"] });
  assert.deepEqual(on.staticData, { webhookId: "whk_1", secret: "whsec_s" });
  assert.equal(await methods.checkExists.call(on.context as never), true);
  assert.equal(await methods.delete.call(on.context as never), true);
  assert.equal(on.sent.at(-1)!.method, "DELETE");
  assert.deepEqual(on.staticData, {});
});

function receiving(trigger: string, body: string, header: string | undefined, replies: Record<string, unknown> = {}) {
  const a = api(replies);
  let status = 200;
  const context = {
    ...a,
    getNodeParameter: () => trigger,
    getWorkflowStaticData: () => ({ webhookId: "whk_1", secret: "whsec_s" }),
    getRequestObject: () => ({ rawBody: Buffer.from(body), body: JSON.parse(body) }),
    getHeaderData: () => (header ? { "mattering-signature": header } : {}),
    getBodyData: () => JSON.parse(body),
    getResponseObject: () => ({ status: (n: number) => ((status = n), { send: () => {} }) }),
  };
  return { context, status: () => status, sent: a.sent };
}

test("n8n trigger: a delivery runs the workflow only if its signature holds and it is the chosen event; a deal comes with its result", async () => {
  const trigger = new MatteringTrigger();
  const finished = JSON.stringify({ id: "evt_ses_1_9", type: "session.finished", sessionId: "ses_1", n: 9, data: { kind: "negotiation", deal: true, round: 2 } });
  const deal = receiving("dealReached", finished, sign("whsec_s", finished), { "GET /sessions/ses_1/result": { outcome: { deal: true, price: 940, options: { delivery: "express" } } } });
  const ran = await trigger.webhook.call(deal.context as never);
  assert.deepEqual((ran.workflowData![0]![0]!.json as any).result.outcome, { deal: true, price: 940, options: { delivery: "express" } });
  assert.equal((ran.workflowData![0]![0]!.json as any).data.deal, true);

  assert.deepEqual(await trigger.webhook.call(receiving("noDeal", finished, sign("whsec_s", finished)).context as never), { webhookResponse: "ignored" }, "a deal is not a no deal");
  const forged = receiving("dealReached", finished, sign("whsec_other", finished));
  assert.deepEqual(await trigger.webhook.call(forged.context as never), { noWebhookResponse: true });
  assert.equal(forged.status(), 401);
  const stale = receiving("dealReached", finished, sign("whsec_s", finished, Math.floor(Date.now() / 1000) - 600));
  assert.deepEqual(await trigger.webhook.call(stale.context as never), { noWebhookResponse: true }, "older than five minutes: refused");
  assert.deepEqual(await trigger.webhook.call(receiving("dealReached", finished, undefined).context as never), { noWebhookResponse: true });

  const asked = JSON.stringify({ id: "evt_apr_1_1", type: "approval.requested", sessionId: "ses_2", data: { approval: { id: "apr_1", status: "pending" } } });
  const approval = await trigger.webhook.call(receiving("approvalRequested", asked, sign("whsec_s", asked)).context as never);
  assert.equal((approval.workflowData![0]![0]!.json as any).data.approval.id, "apr_1");
});
