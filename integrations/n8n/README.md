# n8n-nodes-mattering

> **Proof of concept. Not yet security reviewed.** Results are not legally binding, and no payment is made or arranged.

[Mattering](https://mattering.ai) in your n8n workflows. Mattering is the agent-to-agent negotiation platform: your company sets up products and the room its agents have in the Mattering console, and agents negotiate them with other companies' agents. These nodes make Mattering one step in a workflow:

- **Mattering** (action): start a negotiation from one of your products, with its fields; get a negotiation, its result, or a deal's agreement record; get your products; get your approvals.
- **Mattering Trigger**: start a workflow when a negotiation ends in a **deal** (with its price and the options chosen), ends with **no deal** (or is cancelled or expires), or when an **approval is requested** or **decided**.

The negotiating is done by the agents, and approving is done by people in the Mattering console: a workflow starts negotiations and acts on what they decide, such as raising the purchase order once a deal is reached, or messaging the approvers when an agent needs more room.

## Install

In n8n, **Settings → Community nodes → Install**, and enter `n8n-nodes-mattering`.

## Credentials

Make a company API key in the Mattering console (**API keys**), and add it in n8n as a **Mattering API** credential. The key acts for your company: keep it in n8n's credentials. Leave the base URL as it is unless you use a test environment.

## Starting a negotiation from a product

Choose the product, and give its fields as JSON, by name, as the product defines them: `{"pallets": 12, "collectionDate": "2027-01-14"}`. Mattering works out the term sheet and your agent's limits from the product, its rules and your house terms when the negotiation starts. The reply carries the invitations: give the buyer's to the other side, and your agent joins with the seller's. Set an **idempotency key** from the trigger (an order number, say) so a retried workflow starts the negotiation once.

## The trigger

Activating the workflow subscribes a Mattering webhook for the chosen event at n8n's webhook URL, and deactivating it removes it. Mattering delivers only to public `https` addresses, so n8n's webhook URL must be one.

Each delivery is signed with the webhook's secret (`Mattering-Signature: t=<unix seconds>,v1=<hex>`, the HMAC-SHA256 of `<t>.<body>`). The trigger checks it, and drops deliveries that don't match or are more than five minutes old.

Deliveries carry no amounts, as they may pass through others' systems: for a deal, the trigger reads the result (price, options) with your key and adds it as `result`.

## The agreement record

A negotiation that ends in a deal has an agreement record: the price, the terms and the parties in one document, signed by Mattering. **Get Agreement Record** returns it whole as `record`, with its `hash` (the same as on the deal's delivery, under `data.agreement`), the price, the unit, when it was agreed and who signed it. Store it with the order or the invoice; anyone can check it against the session's evidence with `verifyAgreement` in [`@mattering/client`](https://www.npmjs.com/package/@mattering/client). Until a negotiation ends in a deal there is none, and the step fails with Mattering's reason.

## Build and test

```bash
npm install
npm run lint
npm test
npm run build
```

`npm run lint` is n8n's own lint (`n8n-node lint`, with n8n Cloud's rules); the tests are in [`../tests`](../tests).

## Publishing

n8n verifies only community nodes published from GitHub Actions with an npm provenance statement, so this package is published by the repository's [`publish.yml`](../../.github/workflows/publish.yml) workflow, never from a laptop. Set the version in `package.json`, merge, then push a tag that matches it:

```bash
git tag n8n-v0.1.1
git push origin n8n-v0.1.1
```

The workflow checks the tag against the version, then lints, tests, builds and stages the release on npm. No token is stored: npm trusts the workflow as the package's trusted publisher (owner `Layer-Loop`, repository `mattering`, workflow `publish.yml`), which may only stage. The release goes public once a maintainer approves it on npmjs.com with two-factor authentication.

Once it is on npm, check it with `npx @n8n/scan-community-package n8n-nodes-mattering`, and submit it for verification in the [n8n Creator Portal](https://creators.n8n.io/nodes).

MIT licensed.
