/**
 * What the local MCP server keeps on this machine, in a folder only this user
 * can read (`~/.mattering`, or `MATTERING_HOME`):
 *
 * - `organisation.json`: the organisation's signing key, its name and, if it
 *   has one, the domain that publishes the key. Every mandate is issued here
 *   with it, so the key never leaves this machine.
 * - `sessions/<hash of the token>.json`: one per negotiation joined, with the
 *   participant's secrets (its signing key, its age identity, its mandate's
 *   opening) and the user's choices. The assistant only ever holds the token.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ParticipantSecrets } from "@mattering/client";

export interface StoredOrganisation {
  format: "mattering.local-organisation/1";
  name: string;
  /** The domain that publishes this organisation's key, if any: mandates then name it, and the venue checks it. */
  domain?: string;
  publicKey: string;
  secretKey: string;
}

export interface StoredSession {
  secrets: ParticipantSecrets;
  side: "buyer" | "seller";
  /** The one limit, or, at a table with a sealed term, the limit for each option of it. */
  limit?: number;
  limits?: Record<string, number>;
  autonomous: boolean;
  /** This side opened the table: it holds the other side's invite until that side joins. */
  opener: boolean;
  invite?: string;
}

export interface Store {
  organisation(): StoredOrganisation | undefined;
  saveOrganisation(org: StoredOrganisation): void;
  session(token: string): StoredSession | undefined;
  saveSession(session: StoredSession): void;
  readonly dir: string;
}

const tokenFile = (token: string): string => `${createHash("sha256").update(token).digest("hex").slice(0, 32)}.json`;

/** Write a file only this user can read, creating its folder the same way. */
function writePrivate(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function fileStore(dir: string = process.env.MATTERING_HOME ?? join(homedir(), ".mattering")): Store {
  const sessions = join(dir, "sessions");
  const ensure = () => {
    mkdirSync(sessions, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    chmodSync(sessions, 0o700);
  };
  const read = <T>(path: string): T | undefined => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined);
  return {
    dir,
    organisation: () => read<StoredOrganisation>(join(dir, "organisation.json")),
    saveOrganisation(org) {
      ensure();
      writePrivate(join(dir, "organisation.json"), org);
    },
    session: (token) => read<StoredSession>(join(sessions, tokenFile(token))),
    saveSession(session) {
      ensure();
      writePrivate(join(sessions, tokenFile(session.secrets.token)), session);
    },
  };
}

/** A store in memory, for tests. */
export function memoryStore(): Store {
  let org: StoredOrganisation | undefined;
  const sessions = new Map<string, StoredSession>();
  return {
    dir: "(memory)",
    organisation: () => org,
    saveOrganisation: (o) => void (org = o),
    session: (token) => sessions.get(token),
    saveSession: (s) => void sessions.set(s.secrets.token, s),
  };
}
