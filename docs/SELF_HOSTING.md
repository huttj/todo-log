# Run Todo Log on your own Cloudflare account

At the end you have a private copy at `https://todolog.<your-subdomain>.workers.dev` or on your own
domain. Only the email addresses that you list can sign in.

## What you need

- Node.js 22 or later, and git.
- A [Cloudflare account](https://dash.cloudflare.com/sign-up). Use the **Workers Paid** plan. The
  free plan allows only 10 ms of CPU time and 50 subrequests for each request, and this app is not
  tested within those limits.
- An [Anthropic API key](https://platform.claude.com/) with credit. The agent uses it.
- A Google account, to make the sign-in client.

What you pay for: the Cloudflare plan, Claude usage, and Workers AI and storage above their included
amounts. The agent writes an overview every 4 hours in the daytime by default. Each one is a Claude
call. You can change this in the app, in Settings. It stops after 14 days without activity.

## 1. Get the code

```sh
git clone https://github.com/huttj/todo-log.git
cd todo-log
npm install
npx wrangler login
cp wrangler.jsonc.example wrangler.jsonc
```

`wrangler.jsonc` is in `.gitignore`. It holds your own identifiers, so do not commit it.

## 2. Make the Cloudflare resources

Turn on R2 in the Cloudflare dashboard first, if you have not used it before. Then run:

```sh
npx wrangler d1 create todolog
npx wrangler r2 bucket create todolog-media
npx wrangler vectorize create todolog-search --dimensions=768 --metric=cosine
npx wrangler vectorize create-metadata-index todolog-search --property-name=user_id --type=number
```

If Wrangler offers to add a resource to your configuration, answer no: the template has the
bindings. Make the metadata index before you deploy, because it covers only entries that are
added after it.

If your account already has an R2 bucket with that name, use another name.

Edit `wrangler.jsonc`:

- Replace `__D1_DATABASE_ID__` with the `database_id` that the first command printed.
- Replace `__R2_BUCKET_NAME__` with `todolog-media`.
- Set `TIMEZONE` to your time zone, for example `Europe/Berlin`.
- Optional: remove the comment marks from `routes`, and put your own domain there.

Then make the tables:

```sh
npm run db:migrate
```

## 3. Deploy for the first time

```sh
npm run deploy
```

Wrangler prints the address of your app. Sign-in does not work yet: it needs the next two steps.
If this is your first Worker, Wrangler asks you to choose a `workers.dev` subdomain.

## 4. Make the Google sign-in client

1. Open the [Google Cloud console](https://console.cloud.google.com/) and make a project.
2. Set up the OAuth consent screen (Google Auth Platform). Choose **External**, and add your own
   email address as a test user. The app asks only for your name and email address.
3. Make an OAuth client of the type **Web application**.
4. Add this authorized redirect URI, with the address from step 3:
   `https://<your-app-address>/api/auth/google/callback`
   For local development, also add `http://localhost:5173/api/auth/google/callback`.
5. Keep the client ID and the client secret for the next step.

## 5. Set the secrets

Each command asks for the value, so that it does not stay in your shell history:

```sh
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ALLOWLIST_EMAILS
openssl rand -base64 48 | npx wrangler secret put SESSION_SECRET
openssl rand -base64 48 | npx wrangler secret put KEY_VAULT_SECRET
```

- `ALLOWLIST_EMAILS` is a comma-separated list. Only these addresses can make an account, and each
  one is an admin. An admin sees the list of users and all support messages.
- `KEY_VAULT_SECRET` encrypts the provider keys that you save in the app. If you change it later,
  you must enter those keys again.

The secrets apply at once. Open your app's address and sign in.

## 6. Push notifications (optional)

```sh
node scripts/vapid-keys.mjs
```

Put the public key in `VAPID_PUBLIC_KEY` in `wrangler.jsonc`, and set `VAPID_SUBJECT` to
`mailto:` and your email address. Then store the private key, which is one line of JSON, and
deploy again:

```sh
npx wrangler secret put VAPID_PRIVATE_KEY
npm run deploy
```

Turn on notifications in the app, in Settings. On an iPhone, add the app to the Home Screen first.

## Check that it works

1. `https://<your-app-address>/api/health` shows `{"ok":true}`.
2. You can sign in, and you see the Today page.
3. Press Talk, record one sentence, and send it. The text appears, and the agent replies.

If something fails, run `npx wrangler tail` and try again. It shows the errors.

| Problem | Cause |
|---|---|
| Google shows `redirect_uri_mismatch` | The redirect URI in step 4 is not the exact address of your app. |
| The app says that it takes no new accounts | Your address is not in `ALLOWLIST_EMAILS`. |
| The agent does not reply | `ANTHROPIC_API_KEY` is wrong, or the key has no credit. |
| Search finds only exact words | The Vectorize index or its metadata index is missing. |

## Update

```sh
git pull
npm install
npm run db:migrate
npm run deploy
```

Compare `wrangler.jsonc.example` with your `wrangler.jsonc` when the template changed.

## If other people use your copy

The Terms and the Privacy Policy in `src/app/views/Legal.tsx` are those of the hosted site. They
name its operator and its support address. Replace them with your own before you let anyone else
use your copy.

## Remove it

Export your data in Settings first if you want a copy. These commands delete everything, and you
cannot undo them:

```sh
npx wrangler delete
npx wrangler d1 delete todolog
npx wrangler vectorize delete todolog-search
```

Empty the R2 bucket in the dashboard, and then delete it there. Also delete the OAuth client in the
Google Cloud console.
