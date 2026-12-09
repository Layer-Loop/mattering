/**
 * What the action node and the trigger node share: calls to the Mattering
 * API with the company's key, and the check of a webhook delivery's
 * signature (the same scheme as Mattering Cloud's `verifyDelivery`).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IDataObject, IExecuteFunctions, IHookFunctions, ILoadOptionsFunctions, IWebhookFunctions } from "n8n-workflow";

export type Caller = IExecuteFunctions | IHookFunctions | ILoadOptionsFunctions | IWebhookFunctions;

export async function mattering<T = IDataObject>(this: Caller, method: "GET" | "POST" | "DELETE", path: string, body?: IDataObject, qs?: IDataObject): Promise<T> {
  const credentials = await this.getCredentials("matteringApi");
  const base = String(credentials.baseUrl || "https://mattering.ai/api/v1").replace(/\/+$/, "");
  return this.helpers.httpRequestWithAuthentication.call(this, "matteringApi", {
    method,
    url: `${base}${path}`,
    json: true,
    ...(body ? { body } : {}),
    ...(qs ? { qs } : {}),
  });
}

/** `t=<unix seconds>,v1=<hex>`: the HMAC-SHA256 of `<t>.<body>` under the webhook's secret, no older than five minutes. */
export function signatureHolds(secret: string, header: string | undefined, body: string, now = Date.now(), toleranceSeconds = 300): boolean {
  if (!header) return false;
  const t = Number(/(?:^|,)t=(\d+)/.exec(header)?.[1]);
  const v1 = /(?:^|,)v1=([0-9a-f]+)/.exec(header)?.[1];
  if (!Number.isFinite(t) || !v1 || Math.abs(now / 1000 - t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return expected.length === v1.length && timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
}

/** The triggers a workflow chooses, and the Mattering events each listens to. */
export const TRIGGERS = {
  dealReached: { name: "Deal Reached", description: "A negotiation ended in a deal: the price and the options chosen come with it", events: ["session.finished"] },
  noDeal: { name: "No Deal", description: "A negotiation ended without a deal, was cancelled or expired", events: ["session.finished", "session.cancelled", "session.expired"] },
  approvalRequested: { name: "Approval Requested", description: "An agent asked the company's people to approve its limits", events: ["approval.requested"] },
  approvalDecided: { name: "Approval Decided", description: "An approval was approved or refused", events: ["approval.decided"] },
} as const;
export type TriggerKey = keyof typeof TRIGGERS;

/** Whether an event is one the chosen trigger fires on. */
export function matches(trigger: TriggerKey, event: { type?: string; data?: { deal?: boolean } }): boolean {
  if (!(TRIGGERS[trigger].events as readonly string[]).includes(String(event.type))) return false;
  if (event.type === "session.finished") return trigger === "dealReached" ? event.data?.deal === true : event.data?.deal === false;
  return true;
}
