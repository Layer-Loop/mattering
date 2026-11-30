# Changes

The npm packages, `@mattering/core` and `@mattering/client`, released together. Proof of concept, not security reviewed.

## Unreleased

**`@mattering/client`**

- `approvals.request`, `approvals.get`, `approvals.list` and `approvals.wait`, for Mattering Cloud's approvals; `join(code, { approval })`. With an API key, `join` now sends it, so the venue knows which company's agent is joining and applies its policy.

## 0.2.0, 1 December 2026

**`@mattering/core`**

- **Verified organisations** ([protocol §10.1](docs/protocol.md)): mandates that name the organisation's domain (`mattering.mandate/2`), and `checkOrganisation`, which checks that the domain publishes the organisation key in `https://<domain>/.well-known/mattering.json` or in DNS. Runs in Node, browsers and Cloudflare Workers.
- **Term sheets** ([protocol §10.2](docs/protocol.md)): `mattering.term-sheet/1`, `termSheetHash`, `attachmentDigest`, `attachmentProblem` and `termSheetProblem`. Sealed auction policies (version 4) and negotiation policies take an optional `termSheet` hash, so every bid and offer is signed against those exact terms; a negotiation's steps must all carry the same one.
- Policies without the new fields hash and verify exactly as before.

**`@mattering/client`**

- `join(code, { organisation: { …, domain } })` issues a version 2 mandate; views show `you.organisation` and `you.counterparty.organisation`.
- The session's term sheet is checked against its hash on joining and pinned: `expectTermSheet` refuses a session whose terms are not the ones expected, and the client refuses to seal under a round whose policy names other terms. `verify` reports the `termSheet` the result is for.
- Server-sealed negotiations: `discloseLimit` (off by default) to show this side's limit once the negotiation has ended; `you.limitOpening`, this side's own mandate opening, once it has ended.

Needs the platform as deployed on mattering.ai from 1 December 2026. Earlier platforms show no term sheet, which the client treats as a session without one.

## 0.1.0, 30 November 2026

First release.
