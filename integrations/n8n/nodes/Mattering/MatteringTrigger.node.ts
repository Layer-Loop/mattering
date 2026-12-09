/**
 * Mattering Trigger: start a workflow when a negotiation ends in a deal or
 * without one, or when an approval is requested or decided. n8n subscribes
 * a Mattering webhook when the workflow is activated and removes it when it
 * is deactivated; each delivery's signature is checked before the workflow
 * runs. Deliveries carry no amounts, so for a deal the node reads the
 * result (price, options) with the company's key.
 */
import type { IDataObject, IHookFunctions, INodeType, INodeTypeDescription, IWebhookFunctions, IWebhookResponseData } from "n8n-workflow";
import { NodeConnectionTypes } from "n8n-workflow";
import { matches, mattering, signatureHolds, TRIGGERS, type TriggerKey } from "./shared";

export class MatteringTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: "Mattering Trigger",
    name: "matteringTrigger",
    icon: { light: "file:mattering.svg", dark: "file:mattering.dark.svg" },
    group: ["trigger"],
    version: 1,
    subtitle: '={{$parameter["event"]}}',
    description: "Starts a workflow when a negotiation ends or an approval is needed",
    defaults: { name: "Mattering Trigger" },
    inputs: [],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: "matteringApi", required: true }],
    webhooks: [{ name: "default", httpMethod: "POST", responseMode: "onReceived", path: "webhook" }],
    properties: [
      {
        displayName: "Trigger On",
        name: "event",
        type: "options",
        required: true,
        default: "dealReached",
        options: (Object.keys(TRIGGERS) as TriggerKey[]).map((k) => ({ name: TRIGGERS[k].name, value: k, description: TRIGGERS[k].description })),
      },
      {
        displayName: "Mattering only delivers to public https addresses: n8n's webhook URL must be one.",
        name: "notice",
        type: "notice",
        default: "",
      },
    ],
  };

  webhookMethods = {
    default: {
      async checkExists(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData("node");
        if (!data.webhookId) return false;
        const listed = (await mattering.call(this, "GET", "/webhooks")) as { webhooks: { id: string; url: string }[] };
        if (listed.webhooks.some((w) => w.id === data.webhookId && w.url === this.getNodeWebhookUrl("default"))) return true;
        delete data.webhookId;
        delete data.secret;
        return false;
      },
      async create(this: IHookFunctions): Promise<boolean> {
        const event = this.getNodeParameter("event") as TriggerKey;
        const made = (await mattering.call(this, "POST", "/webhooks", { url: this.getNodeWebhookUrl("default")!, events: [...TRIGGERS[event].events] })) as { id: string; secret: string };
        const data = this.getWorkflowStaticData("node");
        data.webhookId = made.id;
        data.secret = made.secret;
        return true;
      },
      async delete(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData("node");
        if (data.webhookId) {
          try {
            await mattering.call(this, "DELETE", `/webhooks/${encodeURIComponent(String(data.webhookId))}`);
          } catch (error) {
            // Already gone, most likely: deactivating still succeeds.
            this.logger.warn(`Mattering: could not remove webhook ${String(data.webhookId)}: ${(error as Error).message}`);
          }
        }
        delete data.webhookId;
        delete data.secret;
        return true;
      },
    },
  };

  async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
    const request = this.getRequestObject() as unknown as { rawBody?: Buffer; body: unknown };
    const raw = request.rawBody ? request.rawBody.toString("utf8") : JSON.stringify(request.body);
    const secret = String(this.getWorkflowStaticData("node").secret ?? "");
    const header = this.getHeaderData()["mattering-signature"];
    if (!secret || !signatureHolds(secret, Array.isArray(header) ? header[0] : header, raw)) {
      this.getResponseObject().status(401).send("signature does not match");
      return { noWebhookResponse: true };
    }
    const event = this.getBodyData() as IDataObject & { type?: string; sessionId?: string; data?: { deal?: boolean } };
    const trigger = this.getNodeParameter("event") as TriggerKey;
    if (!matches(trigger, event)) return { webhookResponse: "ignored" };
    let json: IDataObject = event;
    // Amounts are never in a delivery: a deal's price and options come from the result.
    if (trigger === "dealReached" && event.sessionId) {
      const result = (await mattering.call(this, "GET", `/sessions/${encodeURIComponent(event.sessionId)}/result`)) as IDataObject;
      json = { ...event, result };
    }
    return { workflowData: [this.helpers.returnJsonArray([json])] };
  }
}
