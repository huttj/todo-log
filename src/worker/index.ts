import { Hono } from "hono";
import type { Env } from "./types";
import type { AppContext } from "./auth";
import { authStart, authCallback, requireUser } from "./auth";
import { crud } from "./crud";
import { capture } from "./capture";
import { runSweep } from "./sweep";
import { isAdmin } from "./admin";
import { account } from "./account";
import { support } from "./support";

const app = new Hono<AppContext>();

app.get("/api/health", (c) => c.json({ ok: true }));

// -- Auth -------------------------------------------------------------------
app.get("/api/auth/google", authStart);
app.get("/api/auth/google/callback", authCallback);
app.get("/api/me", requireUser, (c) => {
  const { id, email, name, enabled } = c.get("user");
  return c.json({ id, email, name, enabled: !!enabled, is_admin: isAdmin(c.env, email) });
});
app.post("/api/auth/signout", (c) => {
  c.header("set-cookie", "session=; Path=/; Max-Age=0; HttpOnly");
  return c.json({ ok: true });
});

// -- Export + deletion (signed in; must come before the gated routers) ------
app.route("/api", account);

// -- App data + capture (both gated on allowlist) ---------------------------
app.route("/api", crud);
app.route("/api", capture);
app.route("/api", support);

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runSweep(env));
  },
} satisfies ExportedHandler<Env>;
