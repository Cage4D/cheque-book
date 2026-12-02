# Webhooks

Set the URL with `PUT /v1/merchants/me/webhook { url }`. It returns the signing secret (`whsec_…`) **once**; calling it again rotates the secret. `POST /v1/merchants/me/webhook/test` sends a signed `ping` right away and returns the result.

## Events
| Type | When |
|---|---|
| `cheque.cashed` | `ChequeCashed`: the amount was forwarded to the sealed payout |
| `cheque.bounced` | `ChequeBounced`: the payer couldn't cover it. Includes `bounceCount` and `nextAttemptAt` |
| `cheque.cancelled` | Cancelled by the payer, via the registry or directly on tUSD8 |
| `cheque.expired` | Its cash window passed without a successful cash |
| `route.change_scheduled` | A PQ-signed payout change was scheduled. Includes `newPayout` and `activeAt` |
| `route.change_cancelled` | The pending change was cancelled |
| `route.changed` | The change activated after the delay. Includes `oldPayout` and `newPayout` |
| `pq.key_rotated` | The merchant's ML-DSA-65 key was rotated |
| `ping` | Sent by `webhook/test` |

## Payload
```json
{
  "id": "0x3d0c…e1:7",
  "type": "cheque.cashed",
  "createdAt": "2026-12-01T12:47:35.000Z",
  "chainId": 44005,
  "data": {
    "merchantId": 1, "planId": 1, "chequebookId": "cmx4ovevj000c08l5edjqr9cs",
    "payer": "0xad5a…302d", "index": 0, "nonce": "0x…",
    "amount": "500000", "amountDisplay": "0.50", "payout": "0x8c1e…7b93",
    "txHash": "0xc5ee…04e6", "blockNumber": "4601190", "explorerUrl": "https://explorer-test.qday.info/tx/0xc5ee…04e6"
  }
}
```
- `id` is `txHash:logIndex` for chain events, `expired:<chequeId>`, or `ping:<uuid>`. **Dedupe on `id`**, because delivery is at-least-once.
- `createdAt` is the block time for chain events.
- Amounts are base-unit strings (6 dp) with a `display` twin. Addresses are lowercase.

## Delivery
- **Request:** `POST` with these headers:
  - `content-type: application/json`
  - `X-Chequebook-Id`
  - `X-Chequebook-Timestamp` (unix seconds)
  - `X-Chequebook-Signature: v1=<hex HMAC-SHA256(secret, timestamp + "." + rawBody)>`
- **Success:** any 2xx within an **8 s** timeout. Redirects aren't followed.
- **Retries:** 30 s, 2 min, 10 min, 30 min, 2 h and 6 h, for 6 attempts in total. Each runs on the first one-minute tick at or after its due time.
- **Log:** every attempt is logged at `GET /v1/merchants/me/deliveries`.
- **SSRF guard:** URLs must be `https://`. The host must resolve only to public addresses, and this is checked **again before every POST**, so a DNS rebind can't get past it.

## Verify a webhook (Node, 15 lines)
```js
import { createHmac, timingSafeEqual } from "node:crypto";

// rawBody: the exact request body string (not re-serialized JSON)
export function verifyChequebook(secret, headers, rawBody, nowSec = Math.floor(Date.now() / 1000)) {
  const ts = Number(headers["x-chequebook-timestamp"]);
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > 300) return false;          // ±5 min
  const expected = Buffer.from("v1=" + createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex"));
  const given = Buffer.from(String(headers["x-chequebook-signature"] ?? ""));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  const evt = JSON.parse(rawBody);
  return evt.id === headers["x-chequebook-id"] ? evt : false;                      // then dedupe on evt.id
}
```
The Northwind demo site (`/v1/demo-merchant/webhook`) uses this exact check: `verifyWebhook` in `packages/jobs/src/webhooks.ts`.
