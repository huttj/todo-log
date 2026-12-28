// Prints a new web push key pair: the public key goes into wrangler.jsonc, the
// private key is the VAPID_PRIVATE_KEY secret.
import { webcrypto } from "node:crypto";

const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const raw = await webcrypto.subtle.exportKey("raw", pair.publicKey);
const { kty, crv, x, y, d } = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
console.log(`VAPID_PUBLIC_KEY (wrangler.jsonc):\n${Buffer.from(raw).toString("base64url")}\n`);
console.log(`VAPID_PRIVATE_KEY (secret, keep it private):\n${JSON.stringify({ kty, crv, x, y, d })}`);
