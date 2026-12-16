/**
 * The client checks a tender as the platform runs it: the organiser's
 * acceptance after no winner, from the published test vector, trusting
 * nothing the server said.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type AcceptanceProof, type AuctionInputs, type BeaconInfo } from "@mattering/core";
import { Mattering, type EvidenceBundle } from "../packages/client/src/index.ts";

const load = (name: string) => JSON.parse(readFileSync(new URL(`../test-vectors/${name}`, import.meta.url), "utf8")).vectors;
const beacon = load("beacon.json").testBeacon.info as BeaconInfo;
const v = load("auction-v5.json");

test("client: a tender's acceptance after no winner verifies from the evidence", async () => {
  const client = new Mattering({ baseUrl: "https://api.example", acceptedBeacons: [beacon] });
  const evidence = v.evidence as AuctionInputs;
  const bundle: EvidenceBundle = { format: "mattering.session-evidence/1", sessionId: "ses_tender", mechanism: "sealed-bid-auction", rounds: [evidence], fileKeys: v.fileKeys, acceptance: v.acceptance as AcceptanceProof };
  const checked = await client.verify(bundle, { winner: { amount: v.expected.winner.amount }, reserveMet: false });
  assert.deepEqual([checked.ok, checked.matchesReported], [true, true]);
  assert.deepEqual(checked.outcome, { winner: v.expected.winner, reserveMet: false, acceptedAfterNoWinner: true });

  const { acceptance: _proof, ...without } = bundle;
  const unproven = await client.verify(without, { winner: { amount: v.expected.winner.amount }, reserveMet: false });
  assert.deepEqual([unproven.ok, unproven.matchesReported], [true, false], "without the proof there is no winner, so a reported winner does not match");

});
