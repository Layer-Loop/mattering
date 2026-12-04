#!/usr/bin/env node
/**
 * mattering-mcp: Mattering's MCP server on your own machine.
 *
 *   mattering-mcp init --name "Harrow Supplies" [--domain harrowsupplies.example]
 *       Makes your organisation's key in ~/.mattering, and says what to publish
 *       on your domain so the other side sees your organisation as verified.
 *   mattering-mcp check
 *       Asks your domain, now, whether it publishes the key.
 *   mattering-mcp
 *       Runs the MCP server on stdio, for Claude and other assistants.
 *
 * Settings: MATTERING_HOME (default ~/.mattering), MATTERING_API (default
 * https://mattering.ai/api/v1).
 */
import { createInterface } from "node:readline";
import { checkOrganisation, generateKeyPair, isDomain, ORGANISATION_FORMAT } from "@mattering/core";
import { LocalServer, fileStore, SERVER } from "./index.ts";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const say = (line = "") => process.stderr.write(`${line}\n`);
const store = fileStore();

async function init(): Promise<number> {
  const name = option("name")?.trim();
  const domain = option("domain")?.trim().toLowerCase();
  if (!name || name.length > 80) {
    say('Usage: mattering-mcp init --name "Your organisation" [--domain your-domain.example] [--force]');
    return 2;
  }
  if (domain !== undefined && !isDomain(domain)) {
    say(`${domain} is not a domain name, such as harrowsupplies.example.`);
    return 2;
  }
  const existing = store.organisation();
  if (existing && !args.includes("--force")) {
    say(`An organisation key already exists in ${store.dir}, for ${existing.name}${existing.domain ? ` (${existing.domain})` : ""}.`);
    say("Run again with --force to replace it. Mandates signed with the old key stay valid; a domain must then publish the new key.");
    return 1;
  }
  const keys = generateKeyPair();
  store.saveOrganisation({ format: "mattering.local-organisation/1", name, ...(domain ? { domain } : {}), publicKey: keys.publicKey, secretKey: keys.secretKey });
  say(`Your organisation's key is in ${store.dir}/organisation.json, readable only by you. Keep it private: it signs your agents' mandates.`);
  say(`Public key: ${keys.publicKey}`);
  if (domain) {
    say();
    say(`So the other side sees ${name} as verified, publish this at https://${domain}/.well-known/mattering.json:`);
    process.stdout.write(`${JSON.stringify({ format: ORGANISATION_FORMAT, domain, name, keys: [keys.publicKey] }, null, 2)}\n`);
    say();
    say(`Or add a DNS TXT record at _mattering.${domain} with the value: mattering-key=${keys.publicKey}`);
    say("Then run `mattering-mcp check`. Until the domain publishes the key, joining a table with it is refused.");
  } else {
    say("Without a domain, the other side sees only the name you give. Add one later with: mattering-mcp init --name … --domain … --force");
  }
  return 0;
}

async function check(): Promise<number> {
  const org = store.organisation();
  if (!org?.domain) {
    say(org ? "Your organisation has no domain to check. Set one with: mattering-mcp init --name … --domain … --force" : "No organisation yet. Run: mattering-mcp init --name …");
    return 1;
  }
  const result = await checkOrganisation(org.domain, org.publicKey);
  say(result.ok ? `Verified: ${org.domain} publishes your key, in ${result.via === "dns" ? "DNS" : "its well-known file"}.` : `Not verified: ${result.problem ?? `${org.domain} does not publish your key`}.`);
  return result.ok ? 0 : 1;
}

/** The MCP server on stdio: one JSON-RPC message per line in, one per line out. Nothing else goes to stdout. */
function serve(): void {
  const server = new LocalServer({ store, ...(process.env.MATTERING_API ? { baseUrl: process.env.MATTERING_API } : {}) });
  const org = store.organisation();
  say(`${SERVER.title} ${SERVER.version}. Keys in ${store.dir}. ${org ? `Organisation: ${org.name}${org.domain ? ` (${org.domain})` : ", no domain"}.` : "No organisation set up: each table gets a key of its own, and the other side sees only a name. Run `mattering-mcp init` to set one up."}`);
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`);
      return;
    }
    const messages = Array.isArray(message) ? message : [message];
    void Promise.all(messages.map((m) => server.handle(m as never))).then((replies) => {
      const out = replies.filter((r) => r !== undefined);
      if (out.length) process.stdout.write(`${JSON.stringify(Array.isArray(message) ? out : out[0])}\n`);
    });
  });
}

const command = args[0];
if (command === "init") process.exitCode = await init();
else if (command === "check") process.exitCode = await check();
else if (command === undefined || command.startsWith("--")) serve();
else {
  say(`Unknown command ${command}. Use: mattering-mcp init | check | (nothing, to serve)`);
  process.exitCode = 2;
}
