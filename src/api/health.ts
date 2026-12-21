import { Hono } from "hono";
import type { AppEnv } from "../env.js";
import { VERSION } from "../version.js";

export { VERSION } from "../version.js";

export const health = new Hono<AppEnv>().get("/", (c) => c.json({ ok: true, version: VERSION }));
