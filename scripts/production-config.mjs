// Builds the maintainer's wrangler.jsonc from the template. Only the deploy
// workflow runs this. It stops when a line it must replace is missing, so a
// template edit cannot deploy the site without its domain or push key.
import { readFileSync, writeFileSync } from "node:fs";

const { D1_DATABASE_ID, R2_BUCKET_NAME } = process.env;
if (!D1_DATABASE_ID || !R2_BUCKET_NAME) throw new Error("D1_DATABASE_ID and R2_BUCKET_NAME are required");

const replacements = [
  ["__D1_DATABASE_ID__", D1_DATABASE_ID],
  ["__R2_BUCKET_NAME__", R2_BUCKET_NAME],
  [
    `// "routes": [{ "pattern": "todo.example.com", "custom_domain": true }],`,
    `"routes": [
    { "pattern": "todolo.gg", "custom_domain": true },
    { "pattern": "www.todolo.gg", "custom_domain": true }
  ],`,
  ],
  [
    `"VAPID_PUBLIC_KEY": ""`,
    `"VAPID_PUBLIC_KEY": "BMtV_2dTx1F-T2OwRZjJGx4nUGIZp6miOxzxyqrqG2VZETx2_nwVQOp00uHiA1SahbJUBmqDXPAEi6lDkiq54CQ"`,
  ],
];

let config = readFileSync("wrangler.jsonc.example", "utf8");
for (const [from, to] of replacements) {
  if (config.split(from).length !== 2) throw new Error(`expected exactly one: ${from.slice(0, 40)}`);
  config = config.replace(from, () => to);
}
writeFileSync("wrangler.jsonc", config);
