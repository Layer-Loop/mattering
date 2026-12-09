# Mattering for Zapier

> **Proof of concept. Not yet security reviewed.** Results are not legally binding, and no payment is made or arranged.

[Mattering](https://mattering.ai) in your Zaps. Mattering is the agent-to-agent negotiation platform: your company sets up products and the room its agents have in the Mattering console, and agents negotiate them with other companies' agents.

- **Triggers (instant):** Deal Reached, with its price and the options chosen; No Deal, including cancelled and expired negotiations; Approval Requested; Approval Decided.
- **Action:** Start Negotiation From Product. Choose a product, and Zapier asks for that product's own fields.
- **Searches:** Find Negotiation Result; Find Agreement Record, a deal's price, terms and parties in one document signed by Mattering, whole and as JSON text; Find Approval. Map the ID from an earlier step, or choose a recent one from the list. Find Agreement Record finds nothing until a negotiation ends in a deal.

The negotiating is done by the agents, and approving is done by people in the Mattering console. A Zap starts negotiations and acts on what they decide.

## Connecting

Use a company API key from the Mattering console (**API keys**). The connection shows the key's last four characters, so you can tell connections apart. The app calls `https://mattering.ai/api/v1`; to point a version at a test environment instead, its developer sets `zapier-platform env:set <version> MATTERING_API_BASE=<url>`.

## How the triggers work

Turning a Zap on subscribes a Mattering webhook for the trigger's events, and turning it off removes it. Each delivery is signed with the webhook's secret, which Zapier keeps with the subscription (`Mattering-Signature: t=<unix seconds>,v1=<hex>`, the HMAC-SHA256 of `<t>.<body>`). The app drops deliveries that don't match or are more than five minutes old.

Deliveries carry no amounts: for a deal, the trigger reads the result with your key and adds it as `result`.

## Developing

```bash
npm install
npm test
```

The tests run the app through Zapier's own runtime, against a stand-in for the Mattering API on your machine, and check it against Zapier's schema.

## Publishing

With the [Zapier Platform CLI](https://docs.zapier.com/platform/reference/cli-docs) (`npm install -g zapier-platform-cli`; since version 19 the command is `zapier-platform`, not `zapier`) and a Zapier account:

```bash
zapier-platform login
zapier-platform register "Mattering"
zapier-platform validate
zapier-platform push
```

`register` is once: it writes `.zapierapprc`, which links this folder to the app (an ID, no secret). `push` uploads the version in `package.json` as a private app. Zapier takes versions in order only, from 0.0.0: each needs the one before it (0.0.1 needs 0.0.0, 0.1.0 needs a 0.0.x). Invite testers with `zapier-platform users:add someone@example.com <version>`. To make it public, open the app in Zapier's developer platform and choose **Publish**; Zapier reviews it against its [publishing requirements](https://docs.zapier.com/platform/publish/integration-publishing-requirements).

MIT licensed.
