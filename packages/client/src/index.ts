/**
 * @mattering/client: the platform API from your own code, sealing locally.
 *
 *   const mattering = new Mattering({ apiKey: process.env.MATTERING_KEY });
 *   const bidder = await mattering.join("inv_…");   // makes and keeps the bidder's keys
 *   await bidder.bid(640);                          // sealed here; only the envelope leaves
 *   const result = await bidder.result();           // waits for the release
 *   const checked = await bidder.verify();          // recomputes it from the evidence
 *
 * What it does not take on trust from the server:
 *
 * - the beacon: it seals only to beacons you accept (drand quicknet unless you
 *   say otherwise), so a server cannot have bids sealed to a clock it runs;
 * - the policy: it must name this session, this participant's own keys, and
 *   seal bids as the session's confidentiality says;
 * - the terms: a session's term sheet is checked against its hash on joining
 *   and pinned, and every round's policy must name that same sheet, so the
 *   terms cannot change under a participant once it has joined;
 * - priced options: where the seller has priced its options (a version 2
 *   sheet), a buyer's choices are sealed with its offer, and each side's
 *   limit is checked here against the adjusted price before anything is sent;
 * - sealed prices per option: where the seller's room depends on one term
 *   (rule `midpoint-per-option`), it seals a price for each choice, and each
 *   price is checked here against its limit for that choice;
 * - the result: `verify` works it out from the log's evidence with
 *   `@mattering/core` and says whether it matches what the server reported;
 * - the agreement record: `verifyAgreement` checks the issuer's signature,
 *   that the record describes the session in the evidence, and, with keys
 *   that open the deciding round, that it gives the same price.
 *
 * Keys stay in this process. `secrets()` returns them for you to store, and
 * `resume` picks a session up again from them.
 */
import {
  QUICKNET,
  adjustedPrice,
  generateKeyPair,
  issueMandate,
  lowestAdjustedPrice,
  prepareBid,
  sameBeacon,
  termSheetHash,
  termSheetProblem,
  verifyAuction,
  hasOptions,
  type AdjustedPrice,
  type AnyMandateOpening,
  type AcceptanceProof,
  type AuctionExtras,
  type AuctionInputs,
  type BeaconInfo,
  type KeyPair,
  type Mandate,
  type MandateOpening,
  type NegotiationPolicy,
  type OptionTerm,
  type SealedAuctionPolicy,
  type Side,
  type TermChoices,
  type TermSheet,
  type VerifierPolicy,
} from "@mattering/core";
import { discloseStep, prepareOffer, verifyNegotiation, withFileKeys, type SealedPrices, type StepInputs } from "@mattering/core/negotiation";
import { bidOpenerAs, bidOpenerWithFileKeys, discloseBids, generateRecipientKeys, prepareBidTo } from "@mattering/core/recipients";
import { verifyAgreement, type AgreementRecord, type AgreementVerification } from "@mattering/core/agreement";
import { Setup } from "./setup.ts";

export { Setup, definitionOf } from "./setup.ts";
export type { Draft, DraftCheck, DraftItemCheck, DraftItemInput, DraftKind, DraftState, HouseTermsView, ResolvedProduct, SetupScope, Versioned } from "./setup.ts";
export const DEFAULT_BASE_URL = "https://mattering.ai/api/v1";

export { adjustedPrice, lowestAdjustedPrice };
export type { AdjustedPrice, AgreementRecord, AgreementVerification, SealedPrices, TermChoices };

/** The choice each option term defaults to: the one the base price assumes. Empty if the sheet has no options. */
export function defaultChoices(sheet: TermSheet): TermChoices {
  return Object.fromEntries((sheet.options ?? []).map((o) => [o.term, o.default])) as TermChoices;
}

/**
 * Every combination of a version 2 sheet's choices, with what it makes of
 * this base price, cheapest first: what a buyer would pay, and what a seller
 * could receive, before either commits to a base.
 */
export function priceTable(sheet: TermSheet, basePrice: number): { choices: TermChoices; adjusted: AdjustedPrice }[] {
  let combinations: TermChoices[] = [{}];
  for (const option of sheet.options ?? []) combinations = combinations.flatMap((c) => option.choices.map((choice) => ({ ...c, [option.term]: choice.id })));
  if (!sheet.options?.length) return [];
  return combinations.map((choices) => ({ choices, adjusted: adjustedPrice(sheet, basePrice, choices) })).sort((a, b) => a.adjusted.price - b.adjusted.price);
}

export interface MatteringOptions {
  /** An integrator's API key. Needed to create sessions and to act as their organiser; not to join one. */
  apiKey?: string;
  /** A setup key (`mk_setup_test_…`, Mattering Cloud): reads your company's set-up and writes drafts for your people to approve. See `setup`. */
  setupKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Beacons a policy may seal to. Default: drand quicknet. */
  acceptedBeacons?: BeaconInfo[];
  /** How often to look while waiting. Default 2 seconds. */
  pollMs?: number;
  /** Attempts per request on a network failure, a 5xx or a 429, with the same Idempotency-Key. Default 4. */
  attempts?: number;
  /** Agreement record issuer keys to trust, such as the one at mattering.ai/.well-known/mattering.json. `verifyAgreement` says whether a record's issuer is one of them. */
  trustedIssuers?: string[];
}

/** A refusal from the API, with its code (`late`, `duplicate`, `beyond-mandate`, …). */
export class MatteringApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "MatteringApiError";
  }
}

/** A verified organisation as a session shows it: the domain that published the organisation key, and how and when that was checked. */
export interface ShownOrganisation {
  domain: string;
  verified: boolean;
  via?: "well-known" | "dns";
  checkedAt: string;
  /** The well-known file's display name: the organisation's own words. */
  name?: string;
}

/** A session as the API shows it to the caller. */
export interface SessionView {
  id: string;
  environment: string;
  mechanism: "sealed-bid-auction" | "negotiation" | "limit-match";
  phase: "created" | "open" | "closed" | "released" | "finished" | "cancelled" | "expired";
  terms: Record<string, unknown>;
  confidentiality: "organiser" | "parties" | "public";
  sealing: "client" | "server";
  /** Negotiations: anyone with the session id may watch it, and see each round's offers once they open. */
  watch?: boolean;
  trust: string;
  round?: { round: number; policyHash: string; closesAt: string; opensAt: string; bids: number };
  you?: {
    id: string;
    label: string;
    role: string;
    hasBid: boolean;
    limit?: number;
    /** Server-sealed negotiations, once ended: the opening of your own mandate's commitment, to show an auditor or use in a dispute. Only you see it. */
    limitOpening?: MandateOpening;
    /** Your own verified organisation, if your mandate named a domain. */
    organisation?: ShownOrganisation;
    /** Negotiations: the other side, and its verified organisation if it has one. */
    counterparty?: { label: string; role: string; hasBid: boolean; organisation?: ShownOrganisation } | null;
  };
  awaiting?: string;
  outcome?: Record<string, unknown>;
  receipt?: Record<string, unknown>;
  invitations?: { code: string | null; role: string; label: string; joined: boolean }[];
  [key: string]: unknown;
}

export interface SessionResult {
  id: string;
  phase: string;
  outcome: Record<string, unknown> | null;
  receipt: Record<string, unknown> | null;
  disclosure?: { fileKeys: Record<string, string> };
  awaiting?: string;
}

/** Every round's evidence from the public log, and the file keys of the opened bids where the caller may read them. */
export interface EvidenceBundle {
  format: string;
  sessionId: string;
  mechanism: SessionView["mechanism"];
  rounds: unknown[];
  fileKeys?: Record<string, string>;
  /** The session's term sheet, if it has one: every round's policy names its hash. */
  termSheet?: TermSheet;
  /** A tender whose organiser accepted a bid (after no winner, or confirming the winner): the proof of that acceptance. */
  acceptance?: AcceptanceProof;
}

export interface Verification {
  /** The evidence checks out and every bid in it could be judged. */
  ok: boolean;
  /** What the evidence gives, worked out here. */
  outcome?:
    | {
        winner: { submitter: string; amount: number } | null;
        reserveMet?: boolean;
        /** The organiser accepted this bid after no bid reached the reserve. */
        acceptedAfterNoWinner?: true;
        /** Subject to confirmation, and the organiser confirmed the winner. */
        confirmed?: true;
        /** Subject to confirmation, and not (or not yet) confirmed: the bid that would win. */
        provisional?: { submitter: string; amount: number };
      }
    | {
        deal: boolean;
        /** The deal's unit price: with priced options, the adjusted price. */
        price?: number;
        round: number;
        reason?: string;
        /** Priced options: the midpoint base price, the buyer's choices, the adjustments added up, and whether the seller's floor set the price. */
        basePrice?: number;
        /** Sealed prices per option: the seller's price for the buyer's choice of the sealed term, the one the midpoint used. */
        sellerPrice?: number;
        options?: TermChoices;
        basisPoints?: number;
        perUnit?: number;
        atFloor?: boolean;
      };
  /** Whether the server's reported outcome says the same. Undefined if there was nothing to compare. */
  matchesReported?: boolean;
  /** Why it is not ok, in a line. */
  problem?: string;
  /** The hash of the term sheet every round was for, if the session had one: what the result is a result for. */
  termSheet?: string;
}

/** An approval, as your company's API key sees it. */
export interface ApprovalView {
  id: string;
  status: "pending" | "approved" | "refused" | "used" | "expired";
  needed: 0 | 1 | 2;
  sessionId: string;
  side: Side;
  unit: string;
  limit: number;
  termSheetHash: string;
  decisions: { by: string; at: string; decision: "approve" | "refuse"; note?: string }[];
  createdAt: string;
  expiresAt: string;
  [key: string]: unknown;
}

/** What to keep to pick a participant's session up again. Secret: it can bid in the participant's name. */
export interface ParticipantSecrets {
  kind: "participant";
  sessionId: string;
  token: string;
  role: string;
  signingKey?: string;
  identity?: string;
  recipient?: string;
  opening?: AnyMandateOpening;
  /** The hash of the term sheet this participant joined on, if the session has one. Every round's policy must name it. */
  termSheet?: string;
}

/** What to keep to pick an organiser's session up again: its age identity, if the bids are sealed to it. */
export interface OrganiserSecrets {
  kind: "organiser";
  sessionId: string;
  identity?: string;
}

export interface JoinOptions {
  /** The name this participant goes by in the session, where the organiser's invitation left it open. One short line. */
  label?: string;
  /**
   * Negotiations: this side's limit. Server-sealed: required; the server
   * issues the mandate and holds it. Client-sealed with `organisation`: a
   * mandate is issued here, signed with the organisation's key.
   */
  limit?: number;
  /**
   * Negotiations under the rule `midpoint-per-option`: this side's limit for
   * each choice of the sealed term, instead of one `limit`, such as
   * `{ term: "payment", choices: { "net-30": 762, "net-14": 702 } }`. A choice
   * left out is one this side has no authority to deal on. Client-sealed with
   * `organisation`: a version 3 mandate is issued here. Server-sealed: sent
   * for the server to issue it, where the platform supports the rule.
   */
  limits?: { term: OptionTerm; choices: Record<string, number> };
  /**
   * Client-sealed negotiations: the organisation's key and name, to issue this
   * agent's mandate here. With `domain`, the mandate names it (version 2), and
   * the server checks on joining that the domain publishes the organisation's
   * key, in https://<domain>/.well-known/mattering.json or DNS.
   */
  organisation?: { keys: KeyPair; name: string; domain?: string; expires?: number };
  /** Client-sealed negotiations: a mandate already issued for `signingKey`, and its opening. */
  mandate?: { mandate: Mandate; opening: AnyMandateOpening; signingKey: string };
  /** An approval from your company's people for this negotiation (`approvals.request`). Sent with your API key. */
  approval?: string;
  /**
   * The hash of the term sheet this participant's owner approved
   * (`termSheetHash`). Joining is refused unless the session's term sheet is
   * that one. Without it, the session's sheet (if any) is checked against its
   * own hash and pinned.
   */
  expectTermSheet?: string;
  /**
   * Server-sealed negotiations: show this side's limit to anyone watching
   * once the negotiation has ended. Off by default: a limit shown afterwards
   * tells the other side how far this side would go.
   */
  discloseLimit?: boolean;
}

/** The session's term sheet, checked against the hash the session states, or a refusal. */
function sheetOf(view: SessionView): string | undefined {
  const terms = view.terms as { sheet?: TermSheet; sheetHash?: string };
  if (terms.sheet === undefined) {
    if (terms.sheetHash !== undefined) throw new MatteringApiError("untrusted-terms", "the session names a term sheet but does not show it", 0);
    return undefined;
  }
  let hash: string;
  try {
    hash = termSheetHash(terms.sheet);
  } catch (error) {
    throw new MatteringApiError("untrusted-terms", `the session's term sheet is malformed: ${(error as Error).message}`, 0);
  }
  if (terms.sheetHash !== hash) throw new MatteringApiError("untrusted-terms", "the session's term sheet does not match the hash it states", 0);
  return hash;
}

const ID = /^(?:tok|inv)_([0-9a-f]{24})_[0-9a-f]{32}$/;
const sessionOf = (code: string): string => {
  const m = ID.exec(code);
  if (!m) throw new MatteringApiError("invalid", "not an invitation or token from Mattering", 400);
  return `ses_${m[1]}`;
};
const randomKey = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ENDED = ["finished", "cancelled", "expired"];

class Api {
  constructor(private readonly options: Required<Pick<MatteringOptions, "baseUrl" | "attempts">> & { fetch: typeof fetch }) {}

  async request<T>(method: string, path: string, opts: { auth?: string | undefined; body?: unknown; idempotent?: boolean } = {}): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (opts.auth) headers.authorization = `Bearer ${opts.auth}`;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    // Every POST carries a key, so that a retry after a lost reply is the same request, not a second one.
    if (method === "POST" && opts.idempotent !== false) headers["idempotency-key"] = randomKey();
    let last: unknown;
    for (let attempt = 0; attempt < this.options.attempts; attempt++) {
      if (attempt > 0) await sleep(250 * 2 ** attempt);
      let response: Response;
      try {
        response = await this.options.fetch(`${this.options.baseUrl}${path}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) });
      } catch (error) {
        last = error;
        continue;
      }
      const body = (await response.json().catch(() => ({}))) as { error?: { code: string; message: string } };
      if (response.ok) return body as T;
      const error = new MatteringApiError(body.error?.code ?? "http", body.error?.message ?? `HTTP ${response.status}`, response.status);
      if (response.status < 500 && response.status !== 429) throw error;
      last = error;
    }
    throw last instanceof Error ? last : new Error(String(last));
  }
}

export class Mattering {
  private readonly api: Api;
  readonly verifier: VerifierPolicy;
  readonly pollMs: number;

  constructor(private readonly options: MatteringOptions = {}) {
    this.api = new Api({ baseUrl: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, ""), attempts: options.attempts ?? 4, fetch: options.fetch ?? fetch.bind(globalThis) });
    this.verifier = { acceptedBeacons: options.acceptedBeacons ?? [QUICKNET] };
    this.pollMs = options.pollMs ?? 2000;
  }

  /** @internal As the organiser, with the API key. */
  asOrganiser<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.api.request<T>(method, path, { auth: this.needKey(), ...(body !== undefined ? { body } : {}) });
  }

  /** @internal */
  request<T>(method: string, path: string, opts: { auth?: string | undefined; body?: unknown } = {}): Promise<T> {
    return this.api.request<T>(method, path, opts);
  }

  private needKey(): string {
    if (!this.options.apiKey) throw new MatteringApiError("unauthorised", "this needs an integrator's API key: new Mattering({ apiKey })", 401);
    return this.options.apiKey;
  }

  readonly sessions = {
    /**
     * Create a session as its organiser. A client-sealed auction under
     * "organiser" confidentiality (the defaults) needs the organiser's own age
     * key: give `organiserRecipient`, or one is made here and kept in the
     * returned session, never sent.
     */
    create: async (input: Record<string, unknown>): Promise<OrganiserSession> => {
      const auction = input.mechanism === "sealed-bid-auction";
      const ownKey = auction && (input.sealing ?? "client") === "client" && (input.confidentiality ?? "organiser") === "organiser" && input.organiserRecipient === undefined;
      const keys = ownKey ? await generateRecipientKeys() : undefined;
      const view = await this.request<SessionView>("POST", "/sessions", { auth: this.needKey(), body: { ...input, ...(keys ? { organiserRecipient: keys.recipient } : {}) } });
      return new OrganiserSession(this, view.id, view, keys?.identity);
    },
    /** A session this integrator organises, by id; with its age identity if the bids are sealed to it. */
    get: async (id: string, identity?: string): Promise<OrganiserSession> => new OrganiserSession(this, id, await this.request<SessionView>("GET", `/sessions/${id}`, { auth: this.needKey() }), identity),
  };

  /**
   * Approvals (Mattering Cloud): before your company's agent joins a
   * negotiation, a person at your company approves what it may agree, in the
   * console. `request` asks for one negotiation, by its invitation: with the
   * limit the agent will join with (server-sealed), or with the agent's signed
   * mandate and its opening (sealed on your side). Your people see the terms and
   * the limit; the other side never does. Within your company's policy it may be
   * approved at once. Join with `join(invitation, { approval: id, … })`.
   */
  readonly approvals = {
    request: (invitation: string, request: { limit?: number; mandate?: { mandate: Mandate; opening: MandateOpening }; note?: string; hours?: number }) =>
      this.request<ApprovalView>("POST", "/approvals", { auth: this.needKey(), body: { invitation, ...(request.limit !== undefined ? { limit: request.limit } : {}), ...(request.mandate ? { mandate: request.mandate.mandate, opening: request.mandate.opening } : {}), ...(request.note ? { note: request.note } : {}), ...(request.hours ? { hours: request.hours } : {}) } }),
    get: (id: string) => this.request<ApprovalView>("GET", `/approvals/${id}`, { auth: this.needKey() }),
    list: (status?: ApprovalView["status"]) => this.request<{ approvals: ApprovalView[] }>("GET", `/approvals${status ? `?status=${status}` : ""}`, { auth: this.needKey() }),
    /** Wait until your people have decided: approved, refused or expired. */
    wait: (id: string, timeoutMs?: number) => this.until(async () => {
      const a = await this.approvals.get(id);
      return a.status === "pending" ? undefined : a;
    }, timeoutMs),
  };

  /**
   * Setting up (Mattering Cloud), with a setup key: read house terms, products
   * and rule sets in full, and write drafts of changes, checked as the console
   * checks a save. Nothing goes live until a person approves it in the console.
   */
  readonly setup = new Setup(
    (method, path, opts) => this.request(method, path, opts),
    () => {
      if (!this.options.setupKey) throw new MatteringApiError("unauthorised", "setting up needs a setup key: new Mattering({ setupKey }), made on the console's API keys page", 401);
      return this.options.setupKey;
    },
    (look, timeoutMs) => this.until(look, timeoutMs),
  );

  readonly webhooks = {
    create: (url: string, events?: string[]) => this.request<{ id: string; url: string; secret: string }>("POST", "/webhooks", { auth: this.needKey(), body: { url, ...(events ? { events } : {}) } }),
    list: () => this.request<{ webhooks: { id: string; url: string; events: string[] }[] }>("GET", "/webhooks", { auth: this.needKey() }),
    delete: (id: string) => this.request<{ deleted: string }>("DELETE", `/webhooks/${id}`, { auth: this.needKey() }),
  };

  /**
   * Join a session with an invitation. Client-sealed: a signing key is made
   * here (and for negotiations an age key, and a mandate if you give the
   * organisation's key), and only the public halves are sent.
   */
  async join(invitation: string, options: JoinOptions = {}): Promise<Participant> {
    const sessionId = sessionOf(invitation);
    const before = await this.request<SessionView>("GET", `/sessions/${sessionId}`);
    const negotiation = before.mechanism !== "sealed-bid-auction";
    const body: Record<string, unknown> = { invitation };
    // The terms are checked and pinned before anything else: a participant joins on these terms and no others.
    const sheet = sheetOf(before);
    if (options.expectTermSheet !== undefined && options.expectTermSheet !== sheet) {
      throw new MatteringApiError("untrusted-terms", sheet ? "the session's term sheet is not the one expected" : "the session has no term sheet, and one was expected", 0);
    }
    const secrets: Omit<ParticipantSecrets, "token" | "role"> = { kind: "participant", sessionId, ...(sheet ? { termSheet: sheet } : {}) };
    if (before.sealing === "server") {
      if (negotiation) {
        if ((options.limit === undefined) === (options.limits === undefined)) throw new MatteringApiError("invalid", "a server-sealed negotiation needs this side's limit: join(invitation, { limit }), or its limits per choice: { limits }", 400);
        if (options.limits) body.limits = options.limits;
        else body.limit = options.limit;
        if (options.discloseLimit) body.discloseLimit = true;
      }
    } else {
      const signer = options.mandate ? generateKeyPair(options.mandate.signingKey) : generateKeyPair();
      secrets.signingKey = signer.secretKey;
      body.publicKey = signer.publicKey;
      if (negotiation) {
        const box = await generateRecipientKeys();
        secrets.identity = box.identity;
        secrets.recipient = box.recipient;
        body.recipient = box.recipient;
        if (options.mandate) {
          body.mandate = options.mandate.mandate;
          secrets.opening = options.mandate.opening;
        } else if (options.organisation) {
          if ((options.limit === undefined) === (options.limits === undefined)) throw new MatteringApiError("invalid", "issuing a mandate needs this side's limit, or its limits per choice, not both", 400);
          // A mandate names the side; the invitation says which.
          const { role } = await this.request<{ role: Side }>("GET", `/sessions/${sessionId}/invitation?code=${encodeURIComponent(invitation)}`);
          const common = {
            organisationName: options.organisation.name,
            ...(options.organisation.domain ? { domain: options.organisation.domain } : {}),
            agent: signer.publicKey,
            side: role,
            unit: String(before.terms.unit),
            expires: options.organisation.expires ?? Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
          };
          const issued = options.limits
            ? issueMandate(options.organisation.keys, { ...common, term: options.limits.term, limits: options.limits.choices })
            : issueMandate(options.organisation.keys, { ...common, limit: options.limit! });
          body.mandate = issued.mandate;
          secrets.opening = issued.opening;
        }
      }
    }
    if (options.label !== undefined) body.label = options.label;
    if (options.approval) body.approval = options.approval;
    // With your company's key, the venue knows it is your company's agent and applies your policy.
    const joined = await this.request<{ token: string; participant: { role: string } }>("POST", "/join", { body, auth: this.options.apiKey });
    return new Participant(this, { ...secrets, token: joined.token, role: joined.participant.role }, before);
  }

  /**
   * A session's term sheet before joining, checked against the hash the
   * session states: what an offer would be for, and, where the seller has
   * priced options, the prices to weigh (`priceTable`). Joining with
   * `expectTermSheet: hash` then refuses any other terms.
   */
  async terms(invitation: string): Promise<{ sheet?: TermSheet; hash?: string }> {
    const view = await this.request<SessionView>("GET", `/sessions/${sessionOf(invitation)}`);
    const hash = sheetOf(view);
    return hash ? { sheet: (view.terms as { sheet: TermSheet }).sheet, hash } : {};
  }

  /** Pick up a participant's session from its secrets. */
  resume(secrets: ParticipantSecrets): Participant;
  /** Pick up an organiser's session from its secrets. Needs the API key. */
  resume(secrets: OrganiserSecrets): OrganiserSession;
  resume(secrets: ParticipantSecrets | OrganiserSecrets): Participant | OrganiserSession {
    return secrets.kind === "participant" ? new Participant(this, secrets) : new OrganiserSession(this, secrets.sessionId, undefined, secrets.identity);
  }

  /**
   * Work the outcome out from the evidence, trusting no one: with the file
   * keys in the bundle (or the organiser's identity), on the beacons this
   * client accepts. Given what the server reported, says whether it matches.
   */
  async verify(bundle: EvidenceBundle, reported?: Record<string, unknown> | null, identity?: string): Promise<Verification> {
    if (bundle.rounds.length === 0) return { ok: false, problem: "no rounds in the evidence" };
    // Every round was for the term sheet the evidence shows, or none was.
    for (const round of bundle.rounds as { policy: { termSheet?: string } }[]) {
      const problem = termSheetProblem(round.policy, bundle.termSheet);
      if (problem) return { ok: false, problem: `terms: ${problem}` };
    }
    const terms = bundle.termSheet ? { termSheet: termSheetHash(bundle.termSheet) } : {};
    if (bundle.mechanism === "sealed-bid-auction") {
      // A best-and-final round is judged with the round it follows; an accepted bid, with the proof of its acceptance.
      const rounds = bundle.rounds as AuctionInputs[];
      const opener = bundle.fileKeys ? bidOpenerWithFileKeys(bundle.fileKeys) : identity ? bidOpenerAs(identity) : undefined;
      const extras: AuctionExtras = {};
      if (rounds.length > 1) {
        const first = await verifyAuction(rounds[0]!, this.verifier, opener);
        if (!first.ok) return { ok: false, problem: `round 1: ${first.checks.find((c) => !c.ok)?.name ?? "the evidence does not check out"}` };
        extras.follows = { policy: rounds[0]!.policy, result: first };
      }
      if (bundle.acceptance) extras.acceptance = bundle.acceptance;
      const result = await verifyAuction(rounds.at(-1)!, this.verifier, opener, extras);
      if (!result.ok) return { ok: false, problem: result.checks.find((c) => !c.ok)?.name ?? "the evidence does not check out" };
      const outcome = {
        winner: result.winner ? { submitter: result.winner.submitter, amount: result.winner.amount } : null,
        ...(result.reserveMet !== undefined ? { reserveMet: result.reserveMet } : {}),
        ...(result.acceptedAfterNoWinner ? { acceptedAfterNoWinner: true as const } : {}),
        ...(result.confirmed ? { confirmed: true as const } : {}),
        ...(result.provisional ? { provisional: { submitter: result.provisional.submitter, amount: result.provisional.amount } } : {}),
      };
      const said = reported as { winner?: { amount: number } | null; reserveMet?: boolean } | null | undefined;
      return { ok: true, outcome, ...terms, ...(said ? { matchesReported: (said.winner?.amount ?? null) === (outcome.winner?.amount ?? null) && said.reserveMet === outcome.reserveMet } : {}) };
    }
    if (!bundle.fileKeys) return { ok: false, problem: "no file keys: only the parties, or those they disclose to, can open the offers" };
    // The sheet goes with every round: under priced options it sets the deal's price.
    const rounds = (bundle.rounds as StepInputs[]).map((r) => (bundle.termSheet ? { ...r, termSheet: bundle.termSheet } : r));
    const result = await verifyNegotiation(rounds, withFileKeys(bundle.fileKeys), this.verifier);
    if (!result.ok || !result.outcome) return { ok: false, problem: result.problem ?? "the evidence does not check out" };
    const o = result.outcome;
    const perOption = (rounds.at(-1) as StepInputs).policy.rule === "midpoint-per-option";
    const priced = o.deal && o.basePrice !== undefined ? { basePrice: o.basePrice, ...(perOption ? { sellerPrice: o.sellerOffer! } : {}), options: o.options!, basisPoints: o.basisPoints!, perUnit: o.perUnit!, atFloor: o.atFloor! } : {};
    const outcome: { deal: boolean; price?: number; round: number; reason?: string } = o.deal ? { deal: true, price: o.price, round: o.step, ...priced } : { deal: false, round: o.step, reason: o.reason };
    const said = reported as { deal?: boolean; price?: number; round?: number } | null | undefined;
    return { ok: true, outcome, ...terms, ...(said ? { matchesReported: said.deal === outcome.deal && said.round === outcome.round && (said.price ?? null) === (outcome.price ?? null) } : {}) };
  }

  /**
   * Check an agreement record as far as what is given allows: the issuer's
   * signature (level 1); with the session's evidence bundle, that it
   * describes that session (level 2); with file keys, from the bundle or
   * disclosed here with `identity`, that the deciding round gives the same
   * agreement (level 3).
   */
  async verifyAgreement(record: unknown, bundle?: EvidenceBundle, identity?: string): Promise<AgreementVerification> {
    const options = { verifier: this.verifier, ...(this.options.trustedIssuers ? { trustedIssuers: this.options.trustedIssuers } : {}) };
    if (!bundle) return verifyAgreement(record, options);
    let fileKeys = bundle.fileKeys;
    if (!fileKeys && identity && bundle.rounds.length > 0) {
      try {
        fileKeys =
          bundle.mechanism === "sealed-bid-auction"
            ? Object.assign({}, ...(await Promise.all((bundle.rounds as AuctionInputs[]).map((round) => discloseBids(round, identity, this.verifier)))))
            : await discloseStep(bundle.rounds.at(-1) as StepInputs, identity, this.verifier);
      } catch {
        fileKeys = undefined; // Malformed evidence: the checks themselves will say so.
      }
    }
    return verifyAgreement(record, { ...options, evidence: { rounds: bundle.rounds, ...(fileKeys ? { fileKeys } : {}), ...(bundle.acceptance ? { acceptance: bundle.acceptance } : {}) } });
  }

  /** @internal An agreement record, or null if the session has none (no deal yet, or none at all). */
  async agreementAt(get: () => Promise<AgreementRecord>): Promise<AgreementRecord | null> {
    try {
      return await get();
    } catch (error) {
      if (error instanceof MatteringApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** @internal Wait until `done` gives a value, looking every `pollMs`. */
  async until<T>(look: () => Promise<T | undefined>, timeoutMs = 24 * 3600 * 1000): Promise<T> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const value = await look();
      if (value !== undefined) return value;
      if (Date.now() > end) throw new MatteringApiError("timeout", "gave up waiting", 408);
      await sleep(this.pollMs);
    }
  }
}

/** What a participant should do next. */
export type Next = { kind: "bid"; round: number; closesAt: string } | { kind: "finished"; result: SessionResult } | { kind: "ended"; phase: "cancelled" | "expired" };

export class Participant {
  constructor(
    private readonly mattering: Mattering,
    private readonly saved: ParticipantSecrets,
    private cached?: SessionView,
  ) {}

  get sessionId(): string {
    return this.saved.sessionId;
  }
  get role(): string {
    return this.saved.role;
  }
  /** Everything needed to resume. Secret. */
  secrets(): ParticipantSecrets {
    return { ...this.saved };
  }

  private get(path: string) {
    return this.mattering.request<never>("GET", `/sessions/${this.sessionId}${path}`, { auth: this.saved.token });
  }
  private post<T>(path: string, body?: unknown) {
    return this.mattering.request<T>("POST", `/sessions/${this.sessionId}${path}`, { auth: this.saved.token, body: body ?? {} });
  }

  async state(): Promise<SessionView> {
    this.cached = await this.get("");
    return this.cached;
  }

  checkIn(): Promise<SessionView> {
    return this.post("/check-in");
  }
  /** Walk away from a negotiation. */
  leave(): Promise<SessionView> {
    return this.post("/cancel");
  }

  /** The round's policy, checked before anything is sealed under it. */
  private async policy(view: SessionView): Promise<SealedAuctionPolicy | NegotiationPolicy> {
    const { policy } = (await this.get("/round")) as { policy: SealedAuctionPolicy | NegotiationPolicy };
    const accepted = this.mattering.verifier.acceptedBeacons;
    if (!accepted.some((b) => sameBeacon(b, policy.beacon))) throw new MatteringApiError("untrusted-policy", "the round's policy seals to a beacon this client does not accept", 0);
    if (policy.termSheet !== this.saved.termSheet) throw new MatteringApiError("untrusted-policy", "the round's policy names other terms than the ones this participant joined on", 0);
    if ("auctionId" in policy) {
      if (policy.auctionId !== this.sessionId) throw new MatteringApiError("untrusted-policy", "the round's policy is for another auction", 0);
      if ((view.confidentiality === "public") !== (policy.recipients.length === 0)) throw new MatteringApiError("untrusted-policy", `the session says ${view.confidentiality} but the policy ${policy.recipients.length ? "seals the bids to named recipients" : "opens the bids to everyone"}`, 0);
    } else {
      if (policy.negotiationId !== this.sessionId) throw new MatteringApiError("untrusted-policy", "the round's policy is for another negotiation", 0);
      const me = policy[this.role as Side];
      if (this.saved.recipient && me.recipient !== this.saved.recipient) throw new MatteringApiError("untrusted-policy", "the round's policy does not seal offers to this side's own key", 0);
    }
    return policy;
  }

  /** Seal a bid (auctions) and submit it. Client-sealed: sealed here, and only the envelope and signature leave. */
  async bid(amount: number): Promise<Record<string, unknown>> {
    const view = await this.state();
    if (view.sealing === "server") return this.post("/bids", { amount });
    const policy = (await this.policy(view)) as SealedAuctionPolicy;
    const keys = generateKeyPair(this.saved.signingKey!);
    return this.post("/bids", policy.recipients.length ? await prepareBidTo(policy, amount, keys) : await prepareBid(policy, amount, keys));
  }

  /**
   * The term sheet this participant joined on, checked again against the hash
   * it pinned. Undefined if the session has none.
   */
  async terms(): Promise<TermSheet | undefined> {
    return this.sheet(await this.state());
  }

  private sheet(view: SessionView): TermSheet | undefined {
    if (sheetOf(view) !== this.saved.termSheet) throw new MatteringApiError("untrusted-terms", "the session now shows other terms than the ones this participant joined on", 0);
    return (view.terms as { sheet?: TermSheet }).sheet;
  }

  /**
   * Seal an offer (negotiations) for the current round and submit it. Refused
   * here first if beyond this side's mandate.
   *
   * Where the seller has priced options (rule `midpoint-then-options`),
   * `price` is the base price, and the buyer names one choice for every option
   * term (`defaultChoices(sheet)` gives the ones the base assumes). The buyer's
   * limit is checked against the adjusted price; the seller's, which names no
   * choices, against the lowest the buyer's choices could make it.
   *
   * Where the seller's room depends on one term (rule `midpoint-per-option`),
   * the seller gives a price for each choice of the sealed term instead of
   * one price (`{ "net-30": 820, "net-14": 760 }`); a choice it leaves out is
   * one it will not deal on at this step. Each price is checked against the
   * limit for its choice. The buyer offers as under priced options, choosing
   * for the sealed term too.
   */
  async offer(price: number | SealedPrices, choices?: TermChoices): Promise<Record<string, unknown>> {
    const view = await this.state();
    // Server-sealed: the server holds the keys, seals, and checks the limits on the adjusted price.
    if (view.sealing === "server") return this.post("/bids", { ...(typeof price === "number" ? { price } : { prices: price }), ...(choices ? { options: choices } : {}) });
    const policy = (await this.policy(view)) as NegotiationPolicy;
    const keys = generateKeyPair(this.saved.signingKey!);
    if (!hasOptions(policy.rule)) {
      if (typeof price !== "number") throw new MatteringApiError("invalid", "this negotiation's rule takes one price, not a price per choice", 400);
      if (choices) throw new MatteringApiError("invalid", "this negotiation's rule takes no options", 400);
      return this.post("/bids", await prepareOffer(policy, this.role as Side, price, keys, this.saved.opening));
    }
    const termSheet = this.sheet(view);
    if (!termSheet) throw new MatteringApiError("untrusted-terms", "the session's rule needs a term sheet, and it shows none", 0);
    return this.post("/bids", await prepareOffer(policy, this.role as Side, price, keys, this.saved.opening, { termSheet, ...(choices ? { choices } : {}) }));
  }

  /** Disclose the opened round's file keys, if the session is waiting for a side to. Harmless if the other side got there first. */
  private async discloseIfAsked(view: SessionView): Promise<boolean> {
    if (view.phase !== "released" || !this.saved.identity || !view.awaiting) return false;
    const bundle = (await this.get("/evidence")) as EvidenceBundle;
    const fileKeys = await discloseStep(bundle.rounds.at(-1) as StepInputs, this.saved.identity, this.mattering.verifier);
    try {
      await this.post("/disclose", { fileKeys });
    } catch (error) {
      if (!(error instanceof MatteringApiError && error.code === "wrong-phase")) throw error;
    }
    return true;
  }

  /**
   * The session now, having first disclosed an opened round's file keys if the
   * session is waiting for this side to: for a caller that polls in its own
   * loop rather than waiting in `next`.
   */
  async refresh(): Promise<SessionView> {
    const view = await this.state();
    return (await this.discloseIfAsked(view)) ? this.state() : view;
  }

  /**
   * Wait until there is something to do: a round to bid in, or the end.
   * Discloses opened rounds along the way where this side holds the key.
   */
  next(): Promise<Next> {
    return this.mattering.until(async () => {
      const view = await this.state();
      if (await this.discloseIfAsked(view)) return undefined;
      if (view.phase === "finished") return { kind: "finished", result: await this.result() } as Next;
      if (view.phase === "cancelled" || view.phase === "expired") return { kind: "ended", phase: view.phase } as Next;
      const selfSealing = view.mechanism === "limit-match" && view.sealing === "server";
      if (view.phase === "open" && view.round && !view.you?.hasBid && !selfSealing && Date.parse(view.round.closesAt) > Date.now()) return { kind: "bid", round: view.round.round, closesAt: view.round.closesAt } as Next;
      return undefined;
    });
  }

  /** Wait for the result, disclosing along the way where asked. */
  async result(): Promise<SessionResult> {
    return this.mattering.until(async () => {
      const view = await this.state();
      if (await this.discloseIfAsked(view)) return undefined;
      if (!ENDED.includes(view.phase)) return undefined;
      return (await this.get("/result")) as SessionResult;
    });
  }

  /** Check the result against the evidence, with the keys this participant may have. */
  async verify(): Promise<Verification> {
    const [bundle, result] = await Promise.all([this.get("/evidence") as Promise<EvidenceBundle>, this.get("/result") as Promise<SessionResult>]);
    return this.mattering.verify(bundle, result.outcome, this.saved.identity);
  }

  /** The session's signed agreement record, once it ended in a deal; null otherwise. */
  agreement(): Promise<AgreementRecord | null> {
    return this.mattering.agreementAt(() => this.get("/agreement") as Promise<AgreementRecord>);
  }

  /** Check the session's agreement record against its evidence, opened with this participant's keys: level 3 where they open the deciding round. */
  async verifyAgreement(record?: AgreementRecord): Promise<AgreementVerification> {
    const [found, bundle] = await Promise.all([record ? Promise.resolve(record) : this.agreement(), this.get("/evidence") as Promise<EvidenceBundle>]);
    if (!found) throw new MatteringApiError("no-agreement", "this session has no agreement record", 404);
    return this.mattering.verifyAgreement(found, bundle, this.saved.identity);
  }
}

export class OrganiserSession {
  constructor(
    private readonly mattering: Mattering,
    readonly id: string,
    private cached: SessionView | undefined,
    private readonly identity?: string,
  ) {}

  /** The invitations to hand out, as the session was created. */
  get invitations(): { code: string | null; role: string; label: string; joined: boolean }[] {
    return this.cached?.invitations ?? [];
  }
  secrets(): OrganiserSecrets {
    return { kind: "organiser", sessionId: this.id, ...(this.identity ? { identity: this.identity } : {}) };
  }

  private call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.mattering.asOrganiser<T>(method, `/sessions/${this.id}${path}`, body);
  }

  async state(): Promise<SessionView> {
    this.cached = await this.call<SessionView>("GET", "");
    return this.cached;
  }
  open(): Promise<SessionView> {
    return this.call("POST", "/open", {});
  }
  cancel(): Promise<SessionView> {
    return this.call("POST", "/cancel", {});
  }
  events(after = 0): Promise<{ events: { n: number; type: string; at: number; data?: Record<string, unknown> }[]; last: number; phase: string }> {
    return this.call("GET", `/events?after=${after}`);
  }
  evidence(): Promise<EvidenceBundle> {
    return this.call("GET", "/evidence");
  }

  /** Open the bids sealed to this organiser here, and disclose their file keys so the result is published. */
  async disclose(): Promise<SessionView> {
    if (!this.identity) throw new MatteringApiError("no-identity", "the bids are sealed to the organiser's age key, which this client does not hold", 0);
    const bundle = await this.evidence();
    return this.call("POST", "/disclose", { fileKeys: await discloseBids(bundle.rounds[0] as AuctionInputs, this.identity, this.mattering.verifier) });
  }

  /** Wait for the result; if it waits on this organiser's disclosure and the key is here, disclose. */
  result(): Promise<SessionResult> {
    return this.mattering.until(async () => {
      const view = await this.state();
      if (view.phase === "released" && view.awaiting && this.identity && view.mechanism === "sealed-bid-auction") {
        await this.disclose();
        return undefined;
      }
      if (!ENDED.includes(view.phase)) return undefined;
      return this.call<SessionResult>("GET", "/result");
    });
  }

  async verify(): Promise<Verification> {
    const [bundle, result] = await Promise.all([this.evidence(), this.call<SessionResult>("GET", "/result")]);
    return this.mattering.verify(bundle, result.outcome, this.identity);
  }

  /** The session's signed agreement record, once it ended in a deal or with a winner; null otherwise. */
  agreement(): Promise<AgreementRecord | null> {
    return this.mattering.agreementAt(() => this.call<AgreementRecord>("GET", "/agreement"));
  }

  /** Check the session's agreement record against its evidence, with the organiser's key where it holds one. */
  async verifyAgreement(record?: AgreementRecord): Promise<AgreementVerification> {
    const [found, bundle] = await Promise.all([record ? Promise.resolve(record) : this.agreement(), this.evidence()]);
    if (!found) throw new MatteringApiError("no-agreement", "this session has no agreement record", 404);
    return this.mattering.verifyAgreement(found, bundle, this.identity);
  }
}
