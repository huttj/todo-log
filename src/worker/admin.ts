import type { Env } from "./types";

/** Admin = an email in ALLOWLIST_EMAILS (the operator). */
export function isAdmin(env: Env, email: string): boolean {
  return (env.ALLOWLIST_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .includes(email.trim().toLowerCase());
}
