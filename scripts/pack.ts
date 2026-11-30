/**
 * Builds @mattering/core and @mattering/client as they would be published to
 * npm, packs them, and checks the packed tarballs work in an empty project:
 *
 *   npm run pack
 *
 * Writes `.npm/core/` and `.npm/client/` (the packages) and
 * `.npm/mattering-core-<version>.tgz` and `.npm/mattering-client-<version>.tgz`.
 * In this repository the workspace uses the TypeScript source directly; only
 * the published copies are compiled. Core is built first: the client is
 * compiled against core's published declarations, as an installed copy sees
 * them. Publishing is a separate, deliberate step, core first:
 *
 *   npm publish .npm/core --access public
 *   npm publish .npm/client --access public
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (cmd: string, args: string[], cwd = root): string => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

interface Spec {
  dir: string;
  description: string;
  keywords: string[];
}
const SPECS: Spec[] = [
  {
    dir: "core",
    description: "Seal data until a future time, locked to drand's public beacon, and let anyone check the seal and the opening. Proof of concept, not security reviewed.",
    keywords: ["time-lock", "tlock", "drand", "sealed-bid", "commitment", "transparency-log", "verifiable"],
  },
  {
    dir: "client",
    description: "The SDK for Mattering's platform: sealed negotiations and sealed-bid auctions between agents, sealed on your own machine and checked against the public evidence. Proof of concept, not security reviewed.",
    keywords: ["ai-agents", "agent-to-agent", "negotiation", "sealed-bid", "auction", "drand", "verifiable"],
  },
];

mkdirSync(join(root, ".npm"), { recursive: true });
const tarballs: Record<string, string> = {};
const versions: Record<string, string> = {};

for (const spec of SPECS) {
  const source = join(root, "packages", spec.dir);
  const out = join(root, ".npm", spec.dir);
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8")) as { name: string; version: string; exports: Record<string, string>; dependencies: Record<string, string> };
  versions[manifest.name] = manifest.version;

  rmSync(out, { recursive: true, force: true });
  run("npx", ["tsc", "-p", join(source, "tsconfig.build.json")]);

  // Each entry point, from its TypeScript source to the compiled file and its types.
  const exports: Record<string, { types: string; default: string }> = {};
  for (const [entry, file] of Object.entries(manifest.exports)) {
    const base = file.replace(/^\.\/src\//, "./dist/").replace(/\.ts$/, "");
    exports[entry] = { types: `${base}.d.ts`, default: `${base}.js` };
  }
  // Workspace packages are pinned to the exact version being published with them.
  const dependencies = Object.fromEntries(Object.entries(manifest.dependencies).map(([name, range]) => [name, versions[name] ?? range]));
  const published = {
    name: manifest.name,
    version: manifest.version,
    description: spec.description,
    keywords: spec.keywords,
    license: "MIT",
    author: "Layer & Loop Ltd",
    homepage: "https://mattering.ai",
    repository: { type: "git", url: "git+https://github.com/Layer-Loop/mattering.git", directory: `packages/${spec.dir}` },
    bugs: "https://github.com/Layer-Loop/mattering/issues",
    type: "module",
    engines: { node: ">=22" },
    sideEffects: false,
    exports,
    files: ["dist", "README.md", "LICENSE"],
    dependencies,
  };
  writeFileSync(join(out, "package.json"), JSON.stringify(published, null, 2) + "\n");
  cpSync(join(source, "README.md"), join(out, "README.md"));
  cpSync(join(root, "LICENSE"), join(out, "LICENSE"));

  const tarball = run("npm", ["pack", "--pack-destination", join(root, ".npm"), "--silent"], out).trim().split("\n").at(-1)!;
  tarballs[spec.dir] = join(root, ".npm", tarball);
  console.log(`packed ${tarballs[spec.dir]}`);
}

// Install both tarballs into an empty project and use them, as a stranger would.
const trial = mkdtempSync(join(tmpdir(), "mattering-trial-"));
try {
  writeFileSync(join(trial, "package.json"), JSON.stringify({ name: "trial", private: true, type: "module" }));
  run("npm", ["install", "--silent", "--no-audit", "--no-fund", tarballs.core!, tarballs.client!], trial);
  writeFileSync(
    join(trial, "core.mjs"),
    `import { seal, open, verifyEnvelope, MatteringError, termSheetHash } from "@mattering/core";
import { TestBeacon } from "@mattering/core/testing";
import { generateRecipientKeys, sealTo, openAs } from "@mattering/core/recipients";
import { verifyNegotiationStep } from "@mattering/core/negotiation";
import { fetchRelease } from "@mattering/core/drand-http";
const beacon = new TestBeacon();
const policy = { acceptedBeacons: [beacon.info] };
const payload = new TextEncoder().encode("from the packed package");
const sealed = await seal({ payload, round: 7, beacon: beacon.info });
if (!verifyEnvelope(sealed, policy).ok) throw new Error("does not verify");
try { await open(sealed, beacon.release(6), policy); throw new Error("opened early"); } catch (e) { if (!(e instanceof MatteringError)) throw e; }
if (new TextDecoder().decode(await open(sealed, beacon.release(7), policy)) !== "from the packed package") throw new Error("wrong payload");
const me = await generateRecipientKeys();
const toMe = await sealTo({ payload, round: 7, beacon: beacon.info, recipients: [me.recipient] });
if (new TextDecoder().decode(await openAs(toMe, beacon.release(7), me.identity, policy)) !== "from the packed package") throw new Error("recipients");
if (typeof verifyNegotiationStep !== "function" || typeof fetchRelease !== "function") throw new Error("entry points");
const sheet = { format: "mattering.term-sheet/1", title: "500 steel brackets", quantity: { amount: 500, unit: "units" } };
if (!/^[0-9a-f]{64}$/.test(termSheetHash(sheet)) || termSheetHash(sheet) === termSheetHash({ ...sheet, quantity: { amount: 400, unit: "units" } })) throw new Error("term sheets");
console.log("core: sealed, refused early, opened on time, sealed to a recipient and opened as it, and hashed a term sheet");
`,
  );
  console.log(run("node", ["core.mjs"], trial).trim());
  // The client works out an auction's result from its evidence, with the core it was installed with.
  writeFileSync(
    join(trial, "client.mjs"),
    `import { Mattering, MatteringApiError } from "@mattering/client";
import { AUCTION_POLICY_FORMAT, Witness, generateKeyPair, policyHash, prepareBid } from "@mattering/core";
import { TestBeacon } from "@mattering/core/testing";
const beacon = new TestBeacon();
const witness = new Witness();
const policy = { format: AUCTION_POLICY_FORMAT, auctionId: "trial", unit: "GBP", beacon: beacon.info, closeRound: 50, releaseRound: 53, witness: witness.publicKey, origin: witness.origin, logFrom: 0, cosigners: [], cosignerThreshold: 0, minBid: 1, maxBid: 100, rule: "highest-bid", recipients: [], tieBreak: "release-round-signature" };
const envelopes = new Map();
for (const amount of [40, 75, 60]) {
  const bid = await prepareBid(policy, amount, generateKeyPair());
  witness.submit(bid.submission);
  envelopes.set(bid.submission.envelopeId, bid.envelope);
}
const closing = witness.close(policyHash(policy), beacon.info, beacon.release(50));
const evidence = { policy, entries: witness.entries(), closing, envelopes, release: beacon.release(53) };
const checked = await new Mattering({ acceptedBeacons: [beacon.info] }).verify({ format: "mattering.session-evidence/1", sessionId: "trial", mechanism: "sealed-bid-auction", rounds: [evidence] }, { winner: { amount: 75 } });
if (!checked.ok || checked.outcome.winner.amount !== 75 || checked.matchesReported !== true) throw new Error("client verify: " + JSON.stringify(checked));
// And it refuses what is not an invitation, before asking any server.
try { await new Mattering().join("not-an-invitation"); throw new Error("accepted a bad invitation"); } catch (e) { if (!(e instanceof MatteringApiError)) throw e; }
console.log("client: worked out an auction's winner from its evidence, and refused a bad invitation");
`,
  );
  console.log(run("node", ["client.mjs"], trial).trim());
  // The types resolve for a TypeScript user too.
  writeFileSync(
    join(trial, "types.ts"),
    `import { seal, type Envelope } from "@mattering/core";\nimport type { StepInputs } from "@mattering/core/negotiation";\nimport { Mattering, type Participant, type Verification } from "@mattering/client";\nconst e: Promise<Envelope> = seal({ payload: new Uint8Array(1), round: 1 });\nconst m = new Mattering({ baseUrl: "https://example.test/api/v1" });\nexport type T = [StepInputs, Participant, Verification];\nvoid e; void m;\n`,
  );
  writeFileSync(join(trial, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true, strict: true, module: "nodenext", moduleResolution: "nodenext", target: "es2022", lib: ["es2024", "dom"], types: [] }, include: ["types.ts"] }));
  run(join(root, "node_modules", ".bin", "tsc"), ["-p", trial], trial);
  console.log("types: both packages' types resolve");
} finally {
  rmSync(trial, { recursive: true, force: true });
}
console.log(`\nReady to publish, core first:\n  npm publish .npm/core --access public\n  npm publish .npm/client --access public`);
