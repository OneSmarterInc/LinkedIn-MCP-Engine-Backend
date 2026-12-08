/**
 * The portal's Search keys page (SerpApi and Serper): list, add, rename, switch off/on, delete, and a free check.
 * Administrators only (the guard is in auth/routes.ts). The full key is never sent back; lists show the last 4.
 * After any change the shared client is reset, so the next search in this process reads the new list.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { SerpKeyStore, defaultKeysDbPath } from "../lib/serpapi/key-store.js";
import { loadPoolKeys, PooledSerpClient, resetSerpClient, type FetchLike } from "../lib/serpapi/client.js";
import { SERVICE, SERVICES } from "../lib/serpapi/services.js";

type Audit = (req: FastifyRequest, action: string, target?: string, detail?: string) => void;

export function registerSerpKeyRoutes(app: FastifyInstance, o: { env: NodeJS.ProcessEnv; audit: Audit; fetchFn?: FetchLike }): void {
  let store: SerpKeyStore | undefined;
  const keys = () => (store ??= new SerpKeyStore(defaultKeysDbPath(o.env), o.env));
  app.addHook("onClose", async () => store?.close());

  /** Keys set in .env (read-only on the page): service, last 4 and, after a check, their state. */
  const envKeys = (checked?: PooledSerpClient) =>
    (checked?.keys() ?? loadPoolKeys(o.env).map(({ key, ...k }) => ({ ...k, last4: key.slice(-4) })))
      .filter((k) => k.source === "env")
      .map((k) => ({ label: k.label, service: k.service, last4: k.last4, status: k.status, searches_left: k.searches_left, last_error: k.last_error }));
  const services = SERVICES.map((name) => ({ name, label: SERVICE[name].label }));
  const list = () => ({ keys: keys().list(), env_keys: envKeys(), services });
  const notFound = () => Object.assign(new Error("No such key."), { statusCode: 404 });

  /** Free account check of every key (portal and .env); portal key states are saved. */
  const check = async () => {
    const client = new PooledSerpClient(loadPoolKeys(o.env, keys()), o.fetchFn, keys());
    await client.checkAll(true);
    return { keys: keys().list(), env_keys: envKeys(client), services };
  };

  app.get("/api/serpapi-keys", async () => list());

  app.post("/api/serpapi-keys/check", async () => check());

  app.post("/api/serpapi-keys", async (req) => {
    const b = z.object({ label: z.string().trim().max(60).default(""), key: z.string().trim().min(20).max(128), service: z.enum(SERVICES as [string, ...string[]]).default("serpapi") }).parse(req.body);
    const added = keys().add(b.label, b.key, b.service as (typeof SERVICES)[number]);
    o.audit(req, "serpapi_key_add", added.label, `${added.service} …${added.last4}`);
    resetSerpClient();
    return check();
  });

  app.patch("/api/serpapi-keys/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = z.object({ label: z.string().trim().min(1).max(60).optional(), enabled: z.boolean().optional() }).parse(req.body);
    const k = keys().get(id);
    if (!k) throw notFound();
    if (b.label !== undefined) keys().rename(id, b.label);
    if (b.enabled !== undefined) keys().setEnabled(id, b.enabled);
    o.audit(req, b.enabled === false ? "serpapi_key_off" : b.enabled === true ? "serpapi_key_on" : "serpapi_key_rename", k.label, `…${k.last4}`);
    resetSerpClient();
    return list();
  });

  app.post("/api/serpapi-keys/:id/delete", async (req) => {
    const id = (req.params as { id: string }).id;
    const k = keys().get(id);
    if (!k) throw notFound();
    keys().remove(id);
    o.audit(req, "serpapi_key_delete", k.label, `…${k.last4}`);
    resetSerpClient();
    return list();
  });
}
