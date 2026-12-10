# Setting up through the API, with people approving

Mattering Cloud. Your company's agents negotiate from what your people set up: **house terms** (the options you offer on every product, such as payment terms), **products** (what is sold, the published price range and your private limits) and **rule sets** (finance's decision tables, which set limits by lead time, volume and so on). These can be set up in the console, or prepared from your own systems, and by a coding agent, through the API.

One rule holds either way: **an integration prepares; a person decides.** Every change made through the API is a draft until a member of your company with the finance role, or your organisation's administrator, approves it in the console. Mattering never approves anything itself.

**Demonstration environment.** Proof of concept, not security reviewed.

## Who can do what

| Credential | Made where | Can | Can't |
| --- | --- | --- | --- |
| **Console member** | Signing in to the console | What their role allows: sales edits products; finance edits house terms and rule sets, and approves; others' edits to house terms and rule sets become drafts | Approve their own proposed change |
| **Setup key** (`mk_setup_test_…`) | The console's API keys page | Read house terms, products and rule sets in full; write, check, submit and withdraw drafts within its scope | Start or join negotiations; approve anything; change the policy, keys, webhooks, domains or settings |
| **Company API key** (`mk_test_…`) | The console's API keys page | Start and join negotiations, ask for approvals, read products and results, manage webhooks | Write drafts |
| **Participant token** (`tok_…`) | Joining one negotiation | Seal, check in, disclose or cancel in that negotiation | Anything else |

A setup key is made for one **scope**: *products*, or *house terms and rule sets*. A pricing tool that only ever needs products gets a key that can't touch your house terms. A change spanning both is made by people in the console.

The key that negotiates can't write drafts, so an agent holding it can't give itself more room; a setup key can't negotiate. The prefixes differ, so a person or a secret scanner can tell them apart.

## Drafts

A draft is a proposed new version of one or more items, in the format the reads return:

```http
POST /api/v1/drafts
Authorization: Bearer mk_setup_test_…

{ "items": [{ "kind": "product", "target": "B-112", "definition": { "identifier": "B-112", "baseLimit": 740, … } }] }
```

- **Checked at once,** with the code the console saves with: the same refusals, in the same words. A product is worked out with its example values: the term sheet the other side would read and your limits per option. A rule set's tests run. House terms and rule sets list the live products they reach, worked out as if the change were live, and any that would stop working.
- **Kept if it fails,** with why, so you can fix it. It can't be submitted until it passes.
- **Several items, one change.** Checked as if all were live together; approved or refused together.
- **Written against a version.** If someone saves a newer version first, the draft is stale and is refused.
- **One draft per item.** A newer draft replaces an open one; a submitted one is withdrawn first.
- **Submitted when ready.** It then waits on the console's Approvals page, where your approver sees it beside the live version, with the limits before and after for the example values, marked with more or less room.
- **Expires** after 30 days if not submitted, or 30 days after submitting if not decided.

| Route | What it does |
| --- | --- |
| `GET /house-terms`, `GET /products`, `GET /products/{id}`, `GET /rules`, `GET /rules/{id}` | The live set-up, in full, with versions |
| `POST /drafts` | Write a draft: `{ items: [{ kind: "product" \| "house-terms" \| "rules", target?, definition }] }` |
| `GET /drafts`, `GET /drafts/{id}` | Drafts and their state: `open`, `submitted`, `approved`, `refused`, `withdrawn`, `expired` |
| `POST /drafts/{id}/check` | Work it out again, optionally for a `start` day and a template's `fields` |
| `POST /drafts/{id}/submit` | Put it in front of people |
| `DELETE /drafts/{id}` | Withdraw it |

Approving makes each item its next version; negotiations already running keep the version they started with. The company's webhooks hear `draft.submitted` and `draft.decided`, with ids and states, never definitions or amounts. The formats and every refusal are in the OpenAPI description, at `/api/v1/openapi.json`.

## From your code

```ts
import { Mattering, definitionOf } from "@mattering/client";

const mattering = new Mattering({ setupKey: process.env.MATTERING_SETUP_KEY });
const { product } = await mattering.setup.product("B-112");
const draft = await mattering.setup.drafts.write([{ kind: "product", target: product.id, definition: { ...definitionOf(product), baseLimit: 740 } }]);
if (!draft.check.ok) throw new Error(draft.check.items.map((c) => c.problem).join("; "));
await mattering.setup.drafts.submit(draft.id);
const decided = await mattering.setup.drafts.wait(draft.id); // approved or refused, by a person
```

## From your repository: `mattering-setup`

Keep your set-up as files beside your code, and propose changes from there:

```bash
export MATTERING_SETUP_KEY=mk_setup_test_…   # from the console's API keys page
npx -p @mattering/client mattering-setup pull            # house-terms.json, products/*.json, rules/*.json
npx -p @mattering/client mattering-setup push            # drafts what changed, prints its check
npx -p @mattering/client mattering-setup push --submit   # and, if it passes, submits it
npx -p @mattering/client mattering-setup drafts          # where your drafts stand
```

A push drafts only the files that differ from what is live, as one change, and only those in the key's scope. If the live set-up has moved on since the pull, it sends nothing and says which files are stale. To retire a product, set `"retired": true` in its file.

## From an assistant: `mattering-mcp setup`

The same, as MCP tools, on the user's own machine and apart from the negotiation tools: `read_setup`, `read_setup_item`, `draft_setup_change`, `check_setup_draft`, `submit_setup_draft` (only once the user asks), `get_setup_draft` and `withdraw_setup_draft`. Never on the open server at `mattering.ai/mcp`, which has no sign-in.

```bash
claude mcp add mattering-setup -e MATTERING_SETUP_KEY=mk_setup_test_… -- npx -y @mattering/mcp setup
```

## Recipe: a product set up by a coding agent

1. In the console, a developer makes a setup key for products and puts it where the agent runs, as `MATTERING_SETUP_KEY`. Never in the repository.
2. The agent runs `mattering-setup pull`, reads an existing product as an example, and writes `products/<identifier>.json` for the new one from your description of the deal: what is sold, the unit, the published range, the base limit, the options and, for a template, its fields with example values.
3. It runs `mattering-setup push` and reads the check: each refusal says what to fix; when it passes, the check shows the term sheet's range and the limits per option for the example values. It fixes and pushes again until it passes.
4. It runs `mattering-setup push --submit`, and tells you the draft's id.
5. Your approver opens Approvals in the console, sees the new product with its limits, and approves or refuses it. Until then nothing an agent could negotiate from has changed.
