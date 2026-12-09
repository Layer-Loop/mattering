/**
 * Mattering: one step in a workflow. Start a negotiation from one of the
 * company's products, read a negotiation and its result, and read products
 * and approvals. The negotiating is done by the agents; approving is done by
 * people, in the Mattering console.
 */
import type { IDataObject, IExecuteFunctions, JsonObject, ILoadOptionsFunctions, INodeExecutionData, INodePropertyOptions, INodeType, INodeTypeDescription } from "n8n-workflow";
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from "n8n-workflow";
import { mattering } from "./shared";

export class Mattering implements INodeType {
  description: INodeTypeDescription = {
    displayName: "Mattering",
    name: "mattering",
    icon: { light: "file:mattering.svg", dark: "file:mattering.dark.svg" },
    group: ["transform"],
    version: 1,
    subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
    description: "Start agent-to-agent negotiations from your products and read their results",
    defaults: { name: "Mattering" },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: "matteringApi", required: true }],
    properties: [
      {
        displayName: "Resource",
        name: "resource",
        type: "options",
        noDataExpression: true,
        options: [
          { name: "Negotiation", value: "negotiation" },
          { name: "Product", value: "product" },
          { name: "Approval", value: "approval" },
        ],
        default: "negotiation",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        noDataExpression: true,
        displayOptions: { show: { resource: ["negotiation"] } },
        options: [
          { name: "Start From Product", value: "start", action: "Start a negotiation from a product", description: "Start a negotiation whose terms come from one of your products, with its fields" },
          { name: "Get", value: "get", action: "Get a negotiation", description: "Its phase, invitations and rounds" },
          { name: "Get Agreement Record", value: "agreement", action: "Get the agreement record of a negotiation", description: "A deal's price, terms and parties in one document signed by Mattering, for a finance, contract or order system" },
          { name: "Get Result", value: "result", action: "Get the result of a negotiation", description: "Whether there was a deal, at what price and on which options" },
        ],
        default: "start",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        noDataExpression: true,
        displayOptions: { show: { resource: ["product"] } },
        options: [
          { name: "Get Many", value: "getAll", action: "Get many products" },
          { name: "Get", value: "get", action: "Get a product", description: "With the fields a negotiation needs, and its term sheet" },
        ],
        default: "getAll",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        noDataExpression: true,
        displayOptions: { show: { resource: ["approval"] } },
        options: [
          { name: "Get Many", value: "getAll", action: "Get many approvals" },
          { name: "Get", value: "get", action: "Get an approval", description: "With its limits and the term sheet. People approve in the Mattering console." },
        ],
        default: "getAll",
      },
      {
        displayName: "Product Name or ID",
        name: "product",
        type: "options",
        typeOptions: { loadOptionsMethod: "getProducts" },
        required: true,
        default: "",
        displayOptions: { show: { resource: ["negotiation"], operation: ["start"] } },
        description: 'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
      },
      {
        displayName: "Product Name or ID",
        name: "product",
        type: "options",
        typeOptions: { loadOptionsMethod: "getProducts" },
        required: true,
        default: "",
        displayOptions: { show: { resource: ["product"], operation: ["get"] } },
        description: 'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
      },
      {
        displayName: "Buyer",
        name: "buyerLabel",
        type: "string",
        required: true,
        default: "",
        displayOptions: { show: { resource: ["negotiation"], operation: ["start"] } },
        description: "The other side's name, as both sides will see it",
      },
      {
        displayName: "Seller",
        name: "sellerLabel",
        type: "string",
        required: true,
        default: "",
        displayOptions: { show: { resource: ["negotiation"], operation: ["start"] } },
        description: "Your company's name, as both sides will see it",
      },
      {
        displayName: "Additional Options",
        name: "options",
        type: "collection",
        placeholder: "Add option",
        default: {},
        displayOptions: { show: { resource: ["negotiation"], operation: ["start"] } },
        options: [
          { displayName: "Product Fields", name: "fields", type: "json", default: "{}", description: 'The product\'s field values, by name, such as {"pallets": 12, "collectionDate": "2027-01-14"}. A product with no fields needs none.' },
          { displayName: "Rounds", name: "rounds", type: "number", typeOptions: { minValue: 1, maxValue: 10 }, default: 3, description: "How many rounds of sealed offers before there is no deal" },
          { displayName: "Seconds per Round", name: "biddingSeconds", type: "number", typeOptions: { minValue: 30 }, default: 300 },
          { displayName: "Idempotency Key", name: "idempotencyKey", type: "string", default: "", description: "The same key starts the negotiation once, however often the workflow retries. Use something from the trigger, such as an order number." },
        ],
      },
      {
        displayName: "Negotiation ID",
        name: "sessionId",
        type: "string",
        required: true,
        default: "",
        placeholder: "ses_…",
        displayOptions: { show: { resource: ["negotiation"], operation: ["get", "result", "agreement"] } },
      },
      {
        displayName: "Approval ID",
        name: "approvalId",
        type: "string",
        required: true,
        default: "",
        placeholder: "apr_…",
        displayOptions: { show: { resource: ["approval"], operation: ["get"] } },
      },
      {
        displayName: "Filters",
        name: "filters",
        type: "collection",
        placeholder: "Add filter",
        default: {},
        displayOptions: { show: { resource: ["approval"], operation: ["getAll"] } },
        options: [
          {
            displayName: "Status",
            name: "status",
            type: "options",
            default: "pending",
            options: [
              { name: "Approved", value: "approved" },
              { name: "Expired", value: "expired" },
              { name: "Pending", value: "pending" },
              { name: "Refused", value: "refused" },
              { name: "Used", value: "used" },
            ],
          },
        ],
      },
    ],
    usableAsTool: true,
  };

  methods = {
    loadOptions: {
      async getProducts(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
        const listed = (await mattering.call(this, "GET", "/products")) as { products: { id: string; identifier: string; name: string }[] };
        return listed.products.map((p) => ({ name: `${p.name} (${p.identifier})`, value: p.identifier }));
      },
    },
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const out: INodeExecutionData[] = [];
    for (let i = 0; i < items.length; i++) {
      try {
        const resource = this.getNodeParameter("resource", i) as string;
        const operation = this.getNodeParameter("operation", i) as string;
        let reply: IDataObject | IDataObject[];
        if (resource === "negotiation" && operation === "start") reply = await start.call(this, i);
        else if (resource === "negotiation" && operation === "agreement") reply = await agreement.call(this, i);
        else if (resource === "negotiation") {
          const id = encodeURIComponent(this.getNodeParameter("sessionId", i) as string);
          reply = (await mattering.call(this, "GET", operation === "result" ? `/sessions/${id}/result` : `/sessions/${id}`)) as IDataObject;
        } else if (resource === "product" && operation === "getAll") reply = ((await mattering.call(this, "GET", "/products")) as { products: IDataObject[] }).products;
        else if (resource === "product") reply = (await mattering.call(this, "GET", `/products/${encodeURIComponent(this.getNodeParameter("product", i) as string)}`)) as IDataObject;
        else if (operation === "getAll") {
          const { status } = this.getNodeParameter("filters", i, {}) as { status?: string };
          reply = ((await mattering.call(this, "GET", "/approvals", undefined, status ? { status } : undefined)) as { approvals: IDataObject[] }).approvals;
        } else reply = (await mattering.call(this, "GET", `/approvals/${encodeURIComponent(this.getNodeParameter("approvalId", i) as string)}`)) as IDataObject;
        for (const json of Array.isArray(reply) ? reply : [reply]) out.push({ json, pairedItem: { item: i } });
      } catch (error) {
        if (this.continueOnFail()) {
          out.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
          continue;
        }
        // A problem with the inputs is already the node's; anything else is Mattering's answer.
        throw error instanceof NodeOperationError ? error : new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
      }
    }
    return [out];
  }
}

/** Start a negotiation from a product: the platform turns the product and its fields into the term sheet and the seller's limits. */
async function start(this: IExecuteFunctions, i: number): Promise<IDataObject> {
  const options = this.getNodeParameter("options", i, {}) as { fields?: string | IDataObject; rounds?: number; biddingSeconds?: number; idempotencyKey?: string };
  const raw = options.fields ?? "{}";
  let fields: IDataObject;
  try {
    fields = typeof raw === "string" ? (raw.trim() ? JSON.parse(raw) : {}) : raw;
  } catch {
    throw new NodeOperationError(this.getNode(), 'Product Fields: want a JSON object, such as {"pallets": 12}', { itemIndex: i });
  }
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) throw new NodeOperationError(this.getNode(), "Product Fields: want a JSON object", { itemIndex: i });
  const body: IDataObject = {
    mechanism: "negotiation",
    sealing: "server",
    product: this.getNodeParameter("product", i) as string,
    ...(Object.keys(fields).length ? { fields } : {}),
    terms: { rounds: options.rounds ?? 3 },
    timing: { biddingSeconds: options.biddingSeconds ?? 300 },
    invitations: [
      { role: "buyer", label: this.getNodeParameter("buyerLabel", i) as string },
      { role: "seller", label: this.getNodeParameter("sellerLabel", i) as string },
    ],
  };
  const credentials = await this.getCredentials("matteringApi");
  const base = String(credentials.baseUrl || "https://mattering.ai/api/v1").replace(/\/+$/, "");
  return this.helpers.httpRequestWithAuthentication.call(this, "matteringApi", {
    method: "POST",
    url: `${base}/sessions`,
    json: true,
    body,
    ...(options.idempotencyKey ? { headers: { "Idempotency-Key": options.idempotencyKey } } : {}),
  });
}

/** A deal's agreement record, whole, with the hash a payment or contract cites (the same as on the Deal Reached delivery). */
async function agreement(this: IExecuteFunctions, i: number): Promise<IDataObject> {
  const id = encodeURIComponent(this.getNodeParameter("sessionId", i) as string);
  const record = (await mattering.call(this, "GET", `/sessions/${id}/agreement`)) as { price: { price: number; unit: string }; agreedAt: { time: string }; issuer: { name: string } } & IDataObject;
  const result = (await mattering.call(this, "GET", `/sessions/${id}/result`)) as { agreement?: { hash: string } };
  return { sessionId: decodeURIComponent(id), hash: result.agreement?.hash ?? null, price: record.price.price, unit: record.price.unit, agreedAt: record.agreedAt.time, signedBy: record.issuer.name, record };
}
