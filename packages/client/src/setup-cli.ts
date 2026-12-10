/**
 * mattering-setup: keep your company's set-up on Mattering (Mattering Cloud)
 * as files in your own repository, and propose changes to it from there.
 *
 *   MATTERING_SETUP_KEY=mk_setup_test_… npx -p @mattering/client mattering-setup pull
 *   … edit the files …
 *   npx -p @mattering/client mattering-setup push            # writes a draft and prints its check
 *   npx -p @mattering/client mattering-setup push --submit   # and, if it passes, puts it in front of people
 *
 * Nothing pushed goes live by itself: a person with the finance role, or the
 * organisation's administrator, approves it in the console.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Mattering, MatteringApiError } from "./index.ts";
import { definitionOf, type Draft, type DraftItemCheck, type DraftItemInput, type DraftKind, type ResolvedProduct, type SetupScope, type Versioned } from "./setup.ts";

const USAGE = `mattering-setup <command> [--dir <folder>]

  pull             write the live house terms, products and rule sets as files
  push [--submit]  write a draft of what changed in the files, print its check;
                   with --submit, submit it if it passes
  drafts           list this company's drafts and where they stand

  The folder (default ./mattering-setup) holds house-terms.json,
  products/<identifier>.json and rules/<identifier>.json, and
  .mattering-setup.json, which records the version each file was pulled from.

  The setup key is read from MATTERING_SETUP_KEY (made on the console's API
  keys page); MATTERING_BASE_URL overrides https://mattering.ai/api/v1.
  A products key drafts products; a house terms and rules key drafts those.
  To retire a product, set "retired": true in its file.`;

/** What a pull saw: the version and id behind each file, so a push can tell a change from a stale copy. */
interface Pulled {
  pulledAt: string;
  houseTerms: { version: number } | null;
  products: Record<string, { id: string; version: number }>;
  rules: Record<string, { id: string; version: number }>;
}

const LOCK = ".mattering-setup.json";

/** JSON with its keys in order, so two definitions compare by content, not by how they were typed. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown => (Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v);
  return JSON.stringify(sort(value));
}

const pretty = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const safeName = (identifier: string) => identifier.replace(/[^A-Za-z0-9._-]/g, "_");
const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: not JSON: ${(error as Error).message}`);
  }
};

export interface SetupIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export async function pull(mattering: Mattering, dir: string, io: SetupIo): Promise<void> {
  const [house, products, rules] = await Promise.all([mattering.setup.houseTerms(), mattering.setup.products(), mattering.setup.rules()]);
  mkdirSync(join(dir, "products"), { recursive: true });
  mkdirSync(join(dir, "rules"), { recursive: true });
  const pulled: Pulled = { pulledAt: new Date().toISOString(), houseTerms: house.houseTerms ? { version: house.houseTerms.version } : null, products: {}, rules: {} };
  if (house.houseTerms) writeFileSync(join(dir, "house-terms.json"), pretty(house.houseTerms.terms));
  for (const [kind, list] of [["products", products.products], ["rules", rules.rules]] as const) {
    const live = new Set<string>();
    for (const item of list) {
      const name = safeName(item.identifier);
      live.add(`${name}.json`);
      writeFileSync(join(dir, kind, `${name}.json`), pretty(definitionOf(item)));
      pulled[kind][name] = { id: item.id, version: item.version };
    }
    for (const file of readdirSync(join(dir, kind)).filter((f) => f.endsWith(".json") && !live.has(f))) io.err(`${kind}/${file}: not live; left as it is (a push would draft it as new)`);
  }
  writeFileSync(join(dir, LOCK), pretty(pulled));
  io.out(`Pulled ${house.houseTerms ? `house terms v${house.houseTerms.version}, ` : ""}${products.products.length} products and ${rules.rules.length} rule sets into ${dir}. This key drafts ${house.setupKey.scope === "products" ? "products" : "house terms and rule sets"}.`);
}

/** The items a push would draft: each file that differs from the live version, within the key's scope. */
export async function changes(mattering: Mattering, dir: string, io: SetupIo): Promise<{ scope: SetupScope; items: (DraftItemInput & { file: string })[]; stale: string[] }> {
  if (!existsSync(join(dir, LOCK))) throw new Error(`${dir}: nothing pulled here yet: run mattering-setup pull first`);
  const pulled = readJson(join(dir, LOCK)) as Pulled;
  const [house, products, rules] = await Promise.all([mattering.setup.houseTerms(), mattering.setup.products(), mattering.setup.rules()]);
  const scope = house.setupKey.scope;
  const mine: DraftKind[] = scope === "products" ? ["product"] : ["house-terms", "rules"];
  const items: (DraftItemInput & { file: string })[] = [];
  const stale: string[] = [];
  const skipped: string[] = [];
  const add = (item: DraftItemInput & { file: string }) => (mine.includes(item.kind) ? items.push(item) : skipped.push(item.file));

  const houseFile = join(dir, "house-terms.json");
  if (existsSync(houseFile)) {
    const terms = readJson(houseFile);
    const live = house.houseTerms;
    if ((live?.version ?? null) !== (pulled.houseTerms?.version ?? null)) stale.push(`house-terms.json: pulled ${pulled.houseTerms ? `version ${pulled.houseTerms.version}` : "before there were any"}; version ${live?.version} is live`);
    else if (canonical(terms) !== canonical(live?.terms)) add({ kind: "house-terms", definition: terms, file: "house-terms.json" });
  }
  for (const [folder, kind, list] of [["products", "product", products.products], ["rules", "rules", rules.rules]] as const) {
    if (!existsSync(join(dir, folder))) continue;
    const byId = new Map<string, Versioned>(list.map((x) => [x.id, x]));
    for (const file of readdirSync(join(dir, folder)).filter((f) => f.endsWith(".json")).sort()) {
      const name = file.slice(0, -5);
      const definition = readJson(join(dir, folder, file));
      const was = pulled[folder][name];
      const at = `${folder}/${file}`;
      if (!was) {
        const identifier = (definition as { identifier?: unknown } | null)?.identifier;
        if (list.some((x) => x.identifier === identifier)) stale.push(`${at}: ${String(identifier)} is live, but this file wasn't pulled: pull, then make the change`);
        else add({ kind, definition, file: at });
        continue;
      }
      const live = byId.get(was.id);
      if (!live) stale.push(`${at}: no longer live`);
      else if (live.version !== was.version) stale.push(`${at}: pulled version ${was.version}; version ${live.version} is live`);
      else if (canonical(definition) !== canonical(definitionOf(live))) add({ kind, target: was.id, definition, file: at });
    }
  }
  if (skipped.length) io.err(`Not drafted, as this key drafts ${scope === "products" ? "products" : "house terms and rule sets"} only: ${skipped.join(", ")}`);
  return { scope, items, stale };
}

const limitsLine = (r: ResolvedProduct): string =>
  "limit" in r.sellerLimits ? `limit ${r.sellerLimits.limit} ${r.unit}` : `limits ${Object.entries(r.sellerLimits.choices).map(([c, l]) => `${c} ${l}`).join(", ")} ${r.unit}`;

function printCheck(c: DraftItemCheck, file: string, io: SetupIo): void {
  io.out(`  ${c.ok ? "ok  " : "FAIL"} ${file}${c.identifier ? ` (${c.identifier})` : ""}${c.problem ? `: ${c.problem}` : ""}`);
  if (c.resolved) io.out(`       ${c.example ? "for its example values: " : ""}range ${c.resolved.minPrice} to ${c.resolved.maxPrice} ${c.resolved.unit}; ${limitsLine(c.resolved)}${c.resolved.rule ? `; rule ${c.resolved.rule.identifier} row ${c.resolved.rule.row}` : ""}`);
  if (c.tests) io.out(`       tests: ${c.tests.filter((t) => t.pass).length} of ${c.tests.length} pass${c.tests.filter((t) => !t.pass).map((t) => `; ${t.name}: ${t.problem}`).join("")}`);
  for (const p of c.products ?? []) io.out(`       reaches ${p.identifier}: ${p.ok ? (p.resolved ? limitsLine(p.resolved) : "a template without examples") : `would stop working: ${p.problem}`}`);
}

export async function push(mattering: Mattering, dir: string, submit: boolean, io: SetupIo): Promise<number> {
  const { items, stale } = await changes(mattering, dir, io);
  if (stale.length) {
    io.err("Not pushed: the live set-up has moved on since the pull.");
    for (const s of stale) io.err(`  ${s}`);
    io.err("Pull again (your edits are overwritten: keep them first), and redo the change.");
    return 1;
  }
  if (!items.length) {
    io.out("Nothing to push: the files match what is live.");
    return 0;
  }
  const draft = await mattering.setup.drafts.write(items.map(({ file: _file, ...item }) => item));
  io.out(`Draft ${draft.id}: ${items.length} ${items.length === 1 ? "item" : "items"}, checked as one change.`);
  draft.check.items.forEach((c, k) => printCheck(c, items[k]!.file, io));
  if (!draft.check.ok) {
    io.err("It doesn't pass: fix the files and push again (this draft is replaced).");
    return 1;
  }
  if (!submit) {
    io.out(`It passes. Push with --submit to put it in front of your people, or submit ${draft.id} from your code.`);
    return 0;
  }
  const submitted = await mattering.setup.drafts.submit(draft.id);
  io.out(`Submitted: ${submitted.id} waits on the console's Approvals page. Nothing is live until a person approves it.`);
  return 0;
}

const describe = (d: Draft) => d.check.items.map((c) => c.identifier ?? c.kind).join(", ");

export async function list(mattering: Mattering, io: SetupIo): Promise<void> {
  const drafts = await mattering.setup.drafts.list(20);
  if (!drafts.length) io.out("No drafts yet.");
  for (const d of drafts) io.out(`${d.id}  ${d.state.padEnd(9)}  ${d.createdAt.slice(0, 16).replace("T", " ")}  ${describe(d)}${d.decidedBy ? `  (${d.state} by ${d.decidedBy}${d.note ? `: “${d.note}”` : ""})` : ""}${d.by.member ? `  proposed by ${d.by.member}` : ""}`);
}

export async function main(argv: string[], env: Record<string, string | undefined>, io: SetupIo, fetchImpl?: typeof fetch): Promise<number> {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { dir: { type: "string", default: "mattering-setup" }, submit: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false } } });
  const command = positionals[0];
  if (values.help || !command || !["pull", "push", "drafts"].includes(command)) {
    (command && !values.help ? io.err : io.out)(USAGE);
    return command && !values.help ? 2 : 0;
  }
  const setupKey = env.MATTERING_SETUP_KEY;
  if (!setupKey) {
    io.err("Set MATTERING_SETUP_KEY to a setup key (mk_setup_test_…), made on the console's API keys page.");
    return 2;
  }
  const mattering = new Mattering({ setupKey, ...(env.MATTERING_BASE_URL ? { baseUrl: env.MATTERING_BASE_URL } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  try {
    if (command === "pull") await pull(mattering, values.dir, io);
    else if (command === "push") return await push(mattering, values.dir, values.submit, io);
    else await list(mattering, io);
    return 0;
  } catch (error) {
    io.err(error instanceof MatteringApiError ? `Refused (${error.code}): ${error.message}` : (error as Error).message);
    return 1;
  }
}
