/**
 * Search keys (SerpApi, Serper) added in the portal, in their own SQLite file (data/serpapi-keys.sqlite, or SERPAPI_KEYS_DB).
 * The API process and the command line both open it, so a key added in the portal is used by the next CLI run.
 *
 * Keys are stored encrypted (AES-256-GCM). The encryption secret is SERPAPI_KEYS_SECRET from .env, or a random
 * secret made once in data/serpapi-keys.secret. Keep that file: without it the stored keys cannot be read.
 * The full key never leaves the backend; lists show the last 4 characters only.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { decryptText, encryptText, newId, sha256 } from "../../api/auth/crypto.js";
import { SERVICES, type ServiceName } from "./services.js";

export type KeyStatus = "unknown" | "active" | "used_up" | "invalid";

export interface KeyState {
  status: KeyStatus;
  searches_left: number | null;
  searches_per_month: number | null;
  /** Until when a used-up key is skipped (ISO). */
  used_up_until: string | null;
  checked_at: string | null;
  last_error: string | null;
}

export interface StoredKey extends KeyState {
  id: string;
  label: string;
  service: ServiceName;
  last4: string;
  enabled: boolean;
  created_at: string;
}

interface Row extends Omit<StoredKey, "enabled"> { enabled: number; key_enc: string; key_hash: string }

const now = () => new Date().toISOString();

function secretFor(dbPath: string, env: NodeJS.ProcessEnv): string {
  const fromEnv = env.SERPAPI_KEYS_SECRET?.trim();
  if (fromEnv) return fromEnv;
  if (dbPath === ":memory:") return "test-secret-for-memory-db";
  const file = resolve(dirname(dbPath), "serpapi-keys.secret");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  mkdirSync(dirname(file), { recursive: true });
  const s = randomBytes(32).toString("base64");
  writeFileSync(file, s, { mode: 0o600 });
  return s;
}

export function defaultKeysDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SERPAPI_KEYS_DB?.trim() || resolve(process.cwd(), "data", "serpapi-keys.sqlite");
}

export class SerpKeyStore {
  private readonly db: DatabaseSync;
  private readonly secret: string;

  constructor(path = defaultKeysDbPath(), env: NodeJS.ProcessEnv = process.env) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS serpapi_keys (
        id TEXT PRIMARY KEY, label TEXT NOT NULL, key_enc TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, last4 TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'unknown',
        searches_left INTEGER, searches_per_month INTEGER, used_up_until TEXT, checked_at TEXT, last_error TEXT,
        created_at TEXT NOT NULL
      );
    `);
    // Lists made before Serper existed: every key there is a SerpApi key.
    const cols = (this.db.prepare("PRAGMA table_info(serpapi_keys)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes("service")) this.db.exec("ALTER TABLE serpapi_keys ADD COLUMN service TEXT NOT NULL DEFAULT 'serpapi'");
    this.secret = secretFor(path, env);
  }

  private pub(r: Row): StoredKey {
    const { key_enc: _e, key_hash: _h, enabled, ...rest } = r;
    return { ...rest, service: (rest.service ?? "serpapi") as ServiceName, enabled: enabled === 1 };
  }

  list(): StoredKey[] {
    return (this.db.prepare("SELECT * FROM serpapi_keys ORDER BY created_at").all() as unknown as Row[]).map((r) => this.pub(r));
  }

  /** Enabled keys with the plain key, for the backend only. Keys that cannot be decrypted are skipped. */
  usable(): Array<StoredKey & { key: string }> {
    const out: Array<StoredKey & { key: string }> = [];
    for (const r of this.db.prepare("SELECT * FROM serpapi_keys WHERE enabled = 1 ORDER BY created_at").all() as unknown as Row[]) {
      try { out.push({ ...this.pub(r), key: decryptText(r.key_enc, this.secret) }); }
      catch { this.setState(r.id, { status: "invalid", last_error: "Stored key cannot be read (encryption secret changed). Delete it and add it again." }); }
    }
    return out;
  }

  add(label: string, key: string, service: ServiceName = "serpapi"): StoredKey {
    if (!SERVICES.includes(service)) throw Object.assign(new Error(`Unknown service "${service}". Use: ${SERVICES.join(", ")}.`), { statusCode: 400 });
    const k = key.trim();
    if (!/^[A-Za-z0-9]{20,128}$/.test(k)) throw Object.assign(new Error("That does not look like an API key (20 or more letters and digits)."), { statusCode: 400 });
    const hash = sha256(k);
    if (this.db.prepare("SELECT 1 FROM serpapi_keys WHERE key_hash = ?").get(hash)) {
      throw Object.assign(new Error("This key is already in the list."), { statusCode: 409 });
    }
    const id = newId();
    this.db.prepare("INSERT INTO serpapi_keys (id,label,service,key_enc,key_hash,last4,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(id, label.trim() || `Key …${k.slice(-4)}`, service, encryptText(k, this.secret), hash, k.slice(-4), now());
    return this.get(id)!;
  }

  get(id: string): StoredKey | undefined {
    const r = this.db.prepare("SELECT * FROM serpapi_keys WHERE id = ?").get(id) as unknown as Row | undefined;
    return r ? this.pub(r) : undefined;
  }

  setEnabled(id: string, enabled: boolean): void {
    this.db.prepare("UPDATE serpapi_keys SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  }

  rename(id: string, label: string): void {
    this.db.prepare("UPDATE serpapi_keys SET label = ? WHERE id = ?").run(label.trim(), id);
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM serpapi_keys WHERE id = ?").run(id);
  }

  setState(id: string, s: Partial<KeyState>): void {
    const cols = Object.keys(s) as Array<keyof KeyState>;
    if (!cols.length) return;
    this.db.prepare(`UPDATE serpapi_keys SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`)
      .run(...cols.map((c) => (s[c] ?? null) as string | number | null), id);
  }

  close(): void { this.db.close(); }
}
