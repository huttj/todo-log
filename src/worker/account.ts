// Data export and permanent deletion. These routes need a signed-in user but
// not an enabled one: people who were never enabled can also take or delete
// what the app stores about them.
import { Hono } from "hono";
import type { AppContext } from "./auth";
import { requireUser } from "./auth";
import { getOwnedSegment, now } from "./db";
import { isAdmin } from "./admin";
import { audioHeaders } from "./media";
import { purgeUser } from "./purge";

export const account = new Hono<AppContext>();
account.use("/account/*", requireUser);

const OWN_SESSIONS = `SELECT id FROM sessions WHERE user_id = ?1`;
const OWN_MESSAGES = `SELECT id FROM messages WHERE session_id IN (${OWN_SESSIONS})`;
const OWN_LOGS = `SELECT id FROM logs WHERE user_id = ?1`;

/** One query per exported table. Credentials stay out: Google tokens, stored
 * provider keys and push subscriptions are not user content. */
const EXPORT_QUERIES = {
  projects: `SELECT * FROM projects WHERE user_id = ?1 ORDER BY id`,
  todos: `SELECT * FROM todos WHERE user_id = ?1 ORDER BY id`,
  todo_schedules: `SELECT * FROM todo_schedules WHERE user_id = ?1 ORDER BY id`,
  actions: `SELECT * FROM actions WHERE user_id = ?1 ORDER BY id`,
  logs: `SELECT * FROM logs WHERE user_id = ?1 ORDER BY occurred_at, id`,
  log_projects: `SELECT * FROM log_projects WHERE log_id IN (${OWN_LOGS})`,
  log_todos: `SELECT * FROM log_todos WHERE log_id IN (${OWN_LOGS})`,
  log_messages: `SELECT * FROM log_messages WHERE log_id IN (${OWN_LOGS})`,
  sessions: `SELECT * FROM sessions WHERE user_id = ?1 ORDER BY id`,
  messages: `SELECT * FROM messages WHERE session_id IN (${OWN_SESSIONS}) ORDER BY id`,
  audio_segments: `SELECT * FROM audio_segments WHERE message_id IN (${OWN_MESSAGES}) ORDER BY message_id, seq`,
  support_messages: `SELECT * FROM support_messages WHERE user_id = ?1 ORDER BY id`,
  events: `SELECT * FROM events WHERE user_id = ?1 ORDER BY id`,
  corrections: `SELECT * FROM corrections WHERE user_id = ?1 ORDER BY id`,
  learnings: `SELECT * FROM learnings WHERE user_id = ?1`,
  agent_memory: `SELECT * FROM agent_memory WHERE user_id = ?1 ORDER BY id`,
  notifications: `SELECT * FROM notifications WHERE user_id = ?1 ORDER BY id`,
  briefings: `SELECT * FROM briefings WHERE user_id = ?1`,
  llm_usage: `SELECT * FROM llm_usage WHERE user_id = ?1 ORDER BY id`,
} as const;

account.get("/account/export", async (c) => {
  const user = c.get("user");
  const names = Object.keys(EXPORT_QUERIES) as (keyof typeof EXPORT_QUERIES)[];
  const results = await c.env.DB.batch([
    ...names.map((n) => c.env.DB.prepare(EXPORT_QUERIES[n]).bind(user.id)),
    c.env.DB.prepare(`SELECT * FROM prospects WHERE lower(email) = lower(?1) ORDER BY id`).bind(user.email),
  ]);
  const tables = Object.fromEntries(names.map((n, i) => [n, results[i].results]));
  c.header("cache-control", "no-store");
  return c.json({
    exported_at: now(),
    account: {
      id: user.id,
      email: user.email,
      name: user.name,
      timezone: user.timezone,
      agent_config: user.agent_config,
      created_at: user.created_at,
    },
    ...tables,
    signup_notes: results[names.length].results,
  });
});

account.get("/account/recordings/:source/:id", async (c) => {
  const user = c.get("user");
  const id = Number(c.req.param("id"));
  let key: string | null = null;
  if (c.req.param("source") === "chat") {
    key = (await getOwnedSegment(c.env, user.id, id))?.r2_key ?? null;
  } else if (c.req.param("source") === "support") {
    const row = await c.env.DB.prepare(`SELECT r2_key FROM support_messages WHERE id = ? AND user_id = ?`)
      .bind(id, user.id)
      .first<{ r2_key: string | null }>();
    key = row?.r2_key ?? null;
  }
  const object = key ? await c.env.MEDIA.get(key) : null;
  if (!object) return c.json({ error: "not found" }, 404);
  return new Response(object.body as ReadableStream, {
    headers: audioHeaders(object.httpMetadata?.contentType),
  });
});

// Immediate and permanent. The typed confirmation is checked here too, so a
// stray request cannot delete an account.
account.post("/account/delete-now", async (c) => {
  const user = c.get("user");
  if (isAdmin(c.env, user.email)) {
    return c.json({ error: "admin accounts can't be deleted from the app" }, 400);
  }
  const body = await c.req.json<{ confirm?: string }>().catch(() => ({}) as { confirm?: string });
  if (body.confirm !== "DELETE") return c.json({ error: "confirmation required" }, 400);
  try {
    await purgeUser(c.env, user);
  } catch (err) {
    console.error(`purge: user ${user.id} failed:`, err);
    return c.json({ error: "Deletion did not finish. Some data may remain. Please try again." }, 500);
  }
  c.header("set-cookie", "session=; Path=/; Max-Age=0; HttpOnly");
  return c.json({ ok: true });
});
