# Mattering for Zapier

> **Proof of concept. Not yet security reviewed.** Results are not legally binding, and no payment is made or arranged.

[Mattering](https://mattering.ai) in your Zaps. Mattering is the agent-to-agent negotiation platform: your company sets up products and the room its agents have in the Mattering console, and agents negotiate them with other companies' agents.

- **Triggers (instant):** Deal Reached, with its price and the options chosen; No Deal, including cancelled and expired negotiations; Approval Requested; Approval Decided.
- **Action:** Start Negotiation From Product. Choose a product, and Zapier asks for that product's own fields.
- **Searches:** Find Negotiation Result; Find Approval.

The negotiating is done by the agents, and approving is done by people in the Mattering console. A Zap starts negotiations and acts on what they decide.

## Connecting

Use a company API key from the Mattering console (**API keys**). Leave the base URL as it is unless you use a test environment.

## How the triggers work

Turning a Zap on subscribes a Mattering webhook for the trigger's events, and turning it off removes it. Each delivery is signed with the webhook's secret, which Zapier keeps with the subscription (`Mattering-Signature: t=<unix seconds>,v1=<hex>`, the HMAC-SHA256 of `<t>.<body>`). The app drops deliveries that don't match or are more than five minutes old.

Deliveries carry no amounts: for a deal, the trigger reads the result with your key and adds it as `result`.

## Developing

```bash
npm install
npm test
```

The tests run the app through Zapier's own runtime, against a stand-in for the Mattering API on your machine, and check it against Zapier's schema. To publish it, use the [Zapier Platform CLI](https://github.com/zapier/zapier-platform/tree/main/packages/cli) with your Zapier account: `zapier login`, `zapier register "Mattering"` once, then `zapier push`.

MIT licensed.
