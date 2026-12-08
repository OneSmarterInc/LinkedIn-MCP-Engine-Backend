import Fastify from "fastify";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZodError } from "zod";
import { expect, it, vi } from "vitest";
import { registerFacultySearch } from "../../src/api/faculty-search.js";
import { acquireLock } from "../../src/core/locks.js";
import { runDirectory } from "../../src/core/directory/run.js";

vi.mock("../../src/lib/serpapi/client.js", () => ({
  getSerpClient: () => ({ checkAll: async () => {}, keys: () => [{ status: "active" }] }),
}));
vi.mock("../../src/core/directory/run.js", () => ({ runDirectory: vi.fn() }));

it("validates coverage and shares a lock with terminal runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "faculty-lock-"));
  const app = Fastify();
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ZodError) return reply.code(400).send();
    return reply.send(error);
  });
  registerFacultySearch(app, { LOCK_DIR: dir, DIR_MAX_SEARCHES: "5" });
  const start = (states: string[] | "all") => app.inject({ method: "POST", url: "/api/faculty-search", payload: { states } });
  const release = await acquireLock("faculty-search", { dir, label: "terminal", staleMs: Infinity });
  try {
    expect((await start(["ZZ"])).statusCode).toBe(400);
    expect((await start(["OH"])).statusCode).toBe(409);
  } finally {
    await release();
  }

  let finish!: () => void;
  vi.mocked(runDirectory).mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve({} as Awaited<ReturnType<typeof runDirectory>>);
  }));
  try {
    expect((await start(["OH"])).statusCode).toBe(202);
    expect(runDirectory).toHaveBeenCalledWith(expect.objectContaining({ states: ["OH"], maxSearches: 5 }));
    await expect(acquireLock("faculty-search", { dir, label: "terminal", staleMs: Infinity })).rejects.toMatchObject({ statusCode: 409 });
    expect((await start("all")).statusCode).toBe(409);
  } finally {
    finish?.();
    await app.close();
  }
  const unlocked = await acquireLock("faculty-search", { dir, staleMs: Infinity });
  await unlocked();
});
