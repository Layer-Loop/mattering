/**
 * Setting up through the API (Mattering Cloud): read your company's house
 * terms, products and rule sets, and write drafts of changes to them, with a
 * setup key (`mk_setup_test_…`) made on the console's API keys page.
 *
 * Nothing written here goes live by itself. A draft is checked as the console
 * checks a save; submitted, it waits on the console's Approvals page until a
 * person with the finance role, or the organisation's administrator, approves
 * or refuses it. A setup key can't start or join negotiations, and the
 * company's API key can't write drafts.
 */

/** What a setup key may draft: products, or house terms and rule sets. It reads everything. */
export type SetupScope = "products" | "terms-rules";
export type DraftKind = "product" | "house-terms" | "rules";
export type DraftState = "open" | "submitted" | "approved" | "refused" | "withdrawn" | "expired";

/** One item of a draft: the full definition, in the format the reads return. */
export interface DraftItemInput {
  kind: DraftKind;
  /** The product's or rule set's id or identifier; leave it out for a new one, and for house terms. */
  target?: string;
  definition: unknown;
}

/** A product as worked out for its example values (or the values a check was given). */
export interface ResolvedProduct {
  product: { id: string; identifier: string; name: string; version: number };
  unit: string;
  minPrice: number;
  maxPrice: number;
  /** The seller's limits: one, or one per option of the sealed term. Never shown to the other side. */
  sellerLimits: { limit: number } | { term: string; choices: Record<string, number> };
  rule?: { id: string; identifier: string; version: number; row: number; hash: string };
  sheet: Record<string, unknown>;
  [more: string]: unknown;
}

export interface DraftItemCheck {
  kind: DraftKind;
  target?: string;
  identifier?: string;
  ok: boolean;
  /** Why not, in the console's own words. */
  code?: string;
  problem?: string;
  /** A product, worked out. */
  resolved?: ResolvedProduct;
  /** Worked out with a template's example values. */
  example?: boolean;
  /** A rule set's tests, run. */
  tests?: { name: string; pass: boolean; row: number | null; problem?: string }[];
  /** House terms and rule sets: the live products they reach, worked out as if the whole draft were live. */
  products?: { id: string; identifier: string; ok: boolean; problem?: string; resolved?: ResolvedProduct }[];
}

export interface DraftCheck {
  ok: boolean;
  checkedAt: string;
  start?: string;
  items: DraftItemCheck[];
}

export interface Draft {
  id: string;
  state: DraftState;
  items: { kind: DraftKind; target?: string; base: number | null; definition: unknown }[];
  /** The setup key that wrote it, or the member who proposed it in the console. */
  by: { name: string; scope: string; member?: string };
  createdAt: string;
  submittedAt?: string;
  endedAt?: string;
  replacedBy?: string;
  decidedBy?: string;
  note?: string;
  /** Once approved: the version each item became. */
  versions?: { kind: DraftKind; id: string; identifier: string; version: number }[];
  check: DraftCheck;
}

/** An item as the reads return it: its definition, and the fields Mattering keeps beside it. */
export interface Versioned {
  id: string;
  identifier: string;
  version: number;
  updatedAt: string;
  updatedBy: string;
  [definition: string]: unknown;
}

export interface HouseTermsView {
  terms: Record<string, unknown>;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

const KEPT_BESIDE = ["id", "version", "updatedAt", "updatedBy"];

/** A product or rule set as a draft takes it back: without the fields Mattering keeps beside the definition. */
export function definitionOf(item: Versioned): Record<string, unknown> {
  return Object.fromEntries(Object.entries(item).filter(([k]) => !KEPT_BESIDE.includes(k)));
}

type Request = <T>(method: string, path: string, opts?: { auth?: string | undefined; body?: unknown }) => Promise<T>;
type Until = <T>(look: () => Promise<T | undefined>, timeoutMs?: number) => Promise<T>;

export class Setup {
  constructor(
    private readonly request: Request,
    private readonly key: () => string,
    private readonly until: Until,
  ) {}

  // Async, so a missing key is a rejected promise like any other refusal.
  private async get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path, { auth: this.key() });
  }

  /** The live house terms (null before the first version), their versions, and what this key may draft. */
  houseTerms(): Promise<{ houseTerms: HouseTermsView | null; versions: { version: number; updatedAt: string; updatedBy: string }[]; setupKey: { scope: SetupScope } }> {
    return this.get("/house-terms");
  }

  /** Every product, in full. */
  products(): Promise<{ products: Versioned[]; setupKey: { scope: SetupScope } }> {
    return this.get("/products");
  }

  /** One product, by its id or identifier, with its versions. */
  product(id: string): Promise<{ product: Versioned; versions: unknown[]; setupKey: { scope: SetupScope } }> {
    return this.get(`/products/${encodeURIComponent(id)}`);
  }

  /** Every rule set, in full. */
  rules(): Promise<{ rules: Versioned[]; setupKey: { scope: SetupScope } }> {
    return this.get("/rules");
  }

  /** One rule set, by its id or identifier: with its hash, its tests run, the products that name it and its versions. */
  ruleSet(id: string): Promise<{ rules: Versioned; hash: string; tests: DraftItemCheck["tests"]; usedBy: { id: string; identifier: string }[]; versions: unknown[]; setupKey: { scope: SetupScope } }> {
    return this.get(`/rules/${encodeURIComponent(id)}`);
  }

  readonly drafts = {
    /**
     * Write a draft of one or more items, checked at once, all of it as if live together. A draft that fails its
     * check is kept, with why, so you can fix it; it can't be submitted until it passes. A newer draft of an item
     * replaces an open one.
     */
    write: async (items: DraftItemInput[]): Promise<Draft> => (await this.request<{ draft: Draft }>("POST", "/drafts", { auth: this.key(), body: { items } })).draft,
    list: async (limit?: number): Promise<Draft[]> => (await this.get<{ drafts: Draft[] }>(`/drafts${limit ? `?limit=${limit}` : ""}`)).drafts,
    get: async (id: string): Promise<Draft> => (await this.get<{ draft: Draft }>(`/drafts/${id}`)).draft,
    /** Work an open draft out again; with `start` and a template's `fields`, for that day and those values. */
    check: async (id: string, values: { start?: string; fields?: Record<string, unknown> } = {}): Promise<DraftCheck> => (await this.request<{ check: DraftCheck }>("POST", `/drafts/${id}/check`, { auth: this.key(), body: values })).check,
    /** Put an open draft in front of people. Checked again first; refused (`check-failed`) with the problems. */
    submit: async (id: string): Promise<Draft> => (await this.request<{ draft: Draft }>("POST", `/drafts/${id}/submit`, { auth: this.key() })).draft,
    withdraw: async (id: string): Promise<Draft> => (await this.request<{ draft: Draft }>("DELETE", `/drafts/${id}`, { auth: this.key() })).draft,
    /** Wait until a submitted draft is decided, or otherwise ends: approved, refused, withdrawn or expired. */
    wait: (id: string, timeoutMs?: number): Promise<Draft> =>
      this.until(async () => {
        const d = await this.drafts.get(id);
        return d.state === "open" || d.state === "submitted" ? undefined : d;
      }, timeoutMs),
  };
}
