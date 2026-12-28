# Todo Log

A todo list that doubles as a journal. You talk to it, and an agent files the todos, keeps the
journal, and writes a daily overview. See [DESIGN.md](DESIGN.md) for the design.

The hosted site at [todolo.gg](https://todolo.gg) no longer takes new accounts. To use Todo Log,
run your own copy:

- **[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md)**: deploy it to your own Cloudflare account.
- **[AGENTS.md](AGENTS.md)**: the same job, written for a coding agent. Clone the repo, open your
  agent in it, and say: "Deploy this to my Cloudflare account. Follow AGENTS.md."

If you have an account on the hosted site, you can export or delete all your data in Settings.

## Local development

```sh
npm install
cp wrangler.jsonc.example wrangler.jsonc   # placeholders are fine for local work
cp .dev.vars.example .dev.vars             # then fill in the values
npm run db:migrate:local
npm run dev                                # http://localhost:5173
```

Transcription and search use Workers AI and Vectorize, which have no local version. They need
`npx wrangler login` and the resources from the setup guide.

`npm run typecheck` checks the types. There is no test suite.

## Layout

- `src/worker/`: Cloudflare Worker with the API (Hono), transcription and the cron sweep
- `src/app/`: React single-page app (Vite)
- `src/shared/`: code that both use
- `migrations/`: D1 schema
- `scripts/`: helpers for setup and deployment

## License

[MIT](LICENSE)
