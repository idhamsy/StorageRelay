/**
 * /api/schedule: `POST /preview` with `{ cron, tz }` answers what a schedule means before it is
 * saved — a plain-English summary for the UI presets (null for a custom expression), the zone,
 * and the next 3 starts as UTC ISO strings (the UI shows them in the browser's zone).
 */
import { Hono } from "hono";
import { describeCron, nextRuns, parseCron } from "../engine/cron.js";
import type { AppEnv } from "../env.js";
import { cronField, readBody, tzField } from "./jobs.js";

const PREVIEW_COUNT = 3;

export interface SchedulePreview {
  summary: string | null;
  tz: string;
  nextRuns: string[];
}

export const schedule = new Hono<AppEnv>().post("/preview", async (c) => {
  const body = await readBody(c);
  const cron = cronField("cron", Object.hasOwn(body, "cron") ? body.cron : undefined);
  const tz = tzField("tz", Object.hasOwn(body, "tz") ? body.tz : undefined);
  const preview: SchedulePreview = {
    summary: describeCron(cron),
    tz,
    nextRuns: nextRuns(parseCron(cron), tz, new Date(), PREVIEW_COUNT).map((d) => d.toISOString()),
  };
  return c.json(preview);
});
