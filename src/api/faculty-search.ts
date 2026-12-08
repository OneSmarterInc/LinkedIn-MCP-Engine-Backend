import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pickDepartments } from "../core/directory/departments.js";
import { runDirectory } from "../core/directory/run.js";
import { directoryPaths, type Progress } from "../core/directory/run-state.js";
import { directorySettings, FACULTY_WORKBOOK } from "../core/directory/settings.js";
import { US_STATES } from "../core/directory/universities.js";
import { readJson } from "../core/json-file.js";
import { acquireLock, lockDir } from "../core/locks.js";
import { logger } from "../lib/logger.js";
import { getSerpClient } from "../lib/serpapi/client.js";

const selection = z.object({ states: z.union([z.literal("all"), z.array(z.enum(US_STATES)).min(1).max(US_STATES.length)]) });

export function registerFacultySearch(app: FastifyInstance, env: NodeJS.ProcessEnv) {
  let active: Promise<void> | undefined;
  let starting = false;
  let stopping = false;
  let startedAt: string | undefined;
  let error: string | undefined;
  const workbookExists = () => stat(FACULTY_WORKBOOK).then((file) => file.isFile(), () => false);

  const status = async () => {
    const saved = await readJson<Progress | undefined>(directoryPaths().progress, undefined);
    const progress = startedAt && saved && saved.started_at < startedAt ? undefined : saved;
    return { running: Boolean(active || starting), stateOptions: US_STATES, progress, error, workbook: await workbookExists() };
  };

  app.get("/api/faculty-search", status);
  app.post("/api/faculty-search", async (req, reply) => {
    const { states: requested } = selection.parse(req.body);
    const states = requested === "all" ? [...US_STATES] : [...new Set(requested)];
    if (starting || active || stopping) return reply.code(409).send({ error: "A faculty search is already starting or running." });
    starting = true;
    try {
      const release = await acquireLock("faculty-search", { dir: lockDir(env), label: "portal", staleMs: Infinity });
      startedAt = new Date().toISOString();
      error = undefined;
      active = (async () => {
        try {
          const client = getSerpClient(env);
          await client.checkAll(true);
          if (!client.keys().some((key) => key.status !== "invalid" && key.status !== "used_up")) {
            error = "No search keys can run this search. Check Search keys and try again.";
            return;
          }
          await runDirectory({
            states, departments: pickDepartments(), xlsxPath: FACULTY_WORKBOOK, client,
            ...directorySettings(env), linkedin: true, shouldStop: () => stopping,
          });
        } catch (cause) {
          logger.error({ err: cause }, "Faculty search failed");
          error = "The faculty search stopped unexpectedly. Start it again to resume from saved progress.";
        } finally {
          await release();
          active = undefined;
        }
      })();
    } finally {
      starting = false;
    }
    return reply.code(202).send(await status());
  });

  app.get("/api/faculty-search/workbook", async (_req, reply) => {
    if (!(await workbookExists())) return reply.code(404).send({ error: "The faculty workbook is not available yet." });
    return reply
      .header("Cache-Control", "no-store")
      .header("Content-Disposition", 'attachment; filename="faculty-all.xlsx"')
      .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .send(createReadStream(FACULTY_WORKBOOK));
  });

  app.addHook("preClose", async () => {
    stopping = true;
    await active;
  });
}
