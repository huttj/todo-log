# Guide for coding agents

This file is for an agent that helps a person deploy or change their own copy of Todo Log. The
steps for people are in [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md). Read that file first: it has
the exact commands. This file says how to carry them out.

## Deploy a copy

### Before you start

Check these, and tell the person what is missing:

- `node --version` is 22 or later.
- `npx wrangler whoami` shows the account that they want to use. If it lists more than one account,
  ask which one, and set `CLOUDFLARE_ACCOUNT_ID` for all commands.
- `npx wrangler d1 list`, `npx wrangler r2 bucket list` and `npx wrangler vectorize list` show
  whether `todolog`, `todolog-media` or `todolog-search` exist already. If one does, ask before you
  use it again. Never delete or overwrite a resource that you did not make in this session.

Ask for these once, at the start: the email addresses that may sign in, the time zone, whether they
want their own domain, and whether they want push notifications.

### What the person must do

You cannot do these steps for them. Give exact instructions, then wait:

1. `npx wrangler login` (it opens a browser).
2. Choose the Workers Paid plan, and turn on R2, in the Cloudflare dashboard. Both can cost money, so
   the person decides.
3. Make the Google OAuth client, after the first deploy. Give them the exact redirect URI:
   `https://<address that wrangler deploy printed>/api/auth/google/callback`
4. Make the Anthropic API key.
5. Enter the secrets with `npx wrangler secret put <NAME>` in their own terminal.

### Secrets

- Do not ask the person to paste a secret into the chat, and do not print one.
- Do not read `.dev.vars` or write a secret to a file in the repository.
- You can make `SESSION_SECRET` and `KEY_VAULT_SECRET` yourself, because the pipe never shows the
  value: `openssl rand -base64 48 | npx wrangler secret put SESSION_SECRET`.
- Do this once only. A new `SESSION_SECRET` signs everyone out. A new `KEY_VAULT_SECRET` makes the
  provider keys that are saved in the app unreadable. Run `npx wrangler secret list` first.
- `scripts/vapid-keys.mjs` prints a private key. Let the person run it.

### Order

1. `npm install`, then copy `wrangler.jsonc.example` to `wrangler.jsonc`.
2. Make the D1 database, the R2 bucket, the Vectorize index, and then its metadata index. Make the
   metadata index before the first deploy: it does not cover entries that were added before it.
3. Fill in `wrangler.jsonc`. Check that no placeholder is left: `grep -n "__" wrangler.jsonc` prints
   nothing. The bindings must keep the names `DB`, `MEDIA`, `AI` and `VECTORS`.
4. `npm run db:migrate`, then `npm run typecheck`, then `npm run deploy`.
5. The person makes the OAuth client and enters the secrets.
6. Check the result.

### Check the result

- `curl -s https://<address>/api/health` prints `{"ok":true}`.
- `npx wrangler secret list` shows `ANTHROPIC_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
  `ALLOWLIST_EMAILS`, `SESSION_SECRET` and `KEY_VAULT_SECRET`.
- `curl -sI https://<address>/api/auth/google` is a redirect to `accounts.google.com`, and its
  `client_id` is not `undefined`.
- The person signs in, records one sentence, and gets a reply. Only they can check this. Do not say
  that the deployment works before they did.

Use `npx wrangler tail` to find the cause of a failure.

## Change the code

- `src/worker/` is the Worker, `src/app/` is the React app, and `src/shared/` is used by both.
- Run `npm run typecheck` and `npm run build` after a change. There is no test suite.
- A schema change is a new file in `migrations/` with the next number. Do not edit a migration that
  exists.
- When you add a table with user data, also add it to `DELETE_ORDER` in `src/worker/purge.ts` and to
  `EXPORT_QUERIES` in `src/worker/account.ts`. Otherwise deletion and export miss it.
- Every query on user data must filter on the signed-in user's id.
- `scripts/production-config.mjs` and `.github/workflows/deploy.yml` are for the hosted site only.

## Never commit

`wrangler.jsonc`, `.dev.vars`, keys, tokens, or exported user data.
