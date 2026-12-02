/**
 * `make verify-domain DOMAIN=northwind.example.com`: Northwind's admin sets its domain and asks the attestor to
 * verify it (spec §7.5). Publish the TXT record first:  _chequebook.<domain>  "chequebook-verify=<admin>"
 * Waits for the indexer to show the badge. Writes deployments/aevum-44005/domain.json.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { aevum } from "@chequebook/shared";

const domain = process.argv[2];
if (!domain) { console.error("usage: verify-domain <domain> [api base]"); process.exit(2); }
const BASE = (process.argv[3] ?? process.env.API_BASE ?? "https://chequebook-api.vercel.app").replace(/\/$/, "") + "/v1";
const admin = privateKeyToAccount(process.env.DEMO_ADMIN_PRIVATE_KEY as Hex);
const pub = createPublicClient({ chain: aevum, transport: http(process.env.RPC_URL ?? aevum.rpcUrls.default.http[0]) });
let cookie = "";
async function api(method: string, path: string, body?: unknown) {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
}
const { body: { nonce } } = await api("POST", "/auth/nonce", {});
const host = new URL(BASE).host;
const message = createSiweMessage({ address: admin.address, chainId: 44005, domain: host, nonce, uri: `https://${host}`, version: "1" });
await api("POST", "/auth/verify", { message, signature: await admin.signMessage({ message }) });
const set = await api("POST", "/merchants/me/domain", { domain });
if (set.status !== 201) throw new Error(JSON.stringify(set.body));
console.log(`TXT record expected:  ${set.body.txtName}  "${set.body.txtValue}"`);
const v = await api("POST", "/merchants/me/domain/verify");
if (v.status !== 201) { console.error(`not verified yet: ${v.body.error?.message}`); process.exit(1); }
await pub.waitForTransactionReceipt({ hash: v.body.relayerTx.hash });
console.log(`attestor setDomain: ${v.body.relayerTx.explorerUrl}`);
for (let k = 0; k < 30; k++) {
  const m = (await api("GET", "/merchants/1/public")).body;
  if (m.domain === set.body.domain && m.domainVerified) {
    console.log(`badge live: ${m.domain} ✓`);
    writeFileSync(join(new URL("..", import.meta.url).pathname, "deployments/aevum-44005/domain.json"), JSON.stringify({ domain: m.domain, domainHash: set.body.domainHash, txtName: set.body.txtName, txtValue: set.body.txtValue, setDomainTx: v.body.relayerTx.hash, at: new Date().toISOString() }, null, 2) + "\n");
    process.exit(0);
  }
  await new Promise(r => setTimeout(r, 10_000));
}
throw new Error("attested on-chain but the badge isn't indexed yet (are the ticks running?)");
