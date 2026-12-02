import { Body, Controller, Post } from "@nestjs/common";
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, decodeFunctionData, encodeFunctionData, getAddress, keccak256, parseEther, stringToHex, toHex, type Hex } from "viem";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { chequeRegistryAbi, REGISTRY, TUSD8, tusd8Abi, zFaucet } from "@chequebook/shared";
import { AppError, db, env, explorerTx, pub, runTick, sendRelayerTx } from "@chequebook/jobs";
import { parse } from "../common/http.ts";
import { RateLimit } from "../common/rate-limit.ts";
import { demoMerchantId } from "./demo-merchant.controller.ts";

export const FAUCET_TUSD8 = 600_000n; // 0.6 tUSD8 (spec §7.6: ≤ 0.6)
export const FAUCET_GAS = parseEther("0.01");

@Controller("demo")
export class DemoController {
  /** Judge convenience: ≤ 0.6 tUSD8 + 0.01 tQDAY, once per address, from the demo funder. */
  @Post("faucet")
  @RateLimit({ bucket: "faucet", max: 3, windowSec: 60 })
  async faucet(@Body() body: unknown) {
    const e = env();
    if (!e.DEMO_MODE) throw new AppError("DEMO_DISABLED", "demo endpoints are disabled", 404);
    if (!e.DEMO_FUNDER_PRIVATE_KEY) throw new AppError("RELAYER_UNAVAILABLE", "faucet not configured", 503);
    const to = getAddress(parse(zFaucet, body).address);
    const addr = to.toLowerCase();
    if (await db().faucetClaim.findUnique({ where: { address: addr } })) throw new AppError("FAUCET_USED", "this address already used the faucet", 409);
    const funder = privateKeyToAccount(e.DEMO_FUNDER_PRIVATE_KEY as Hex);
    const [usd, gas] = await Promise.all([
      pub().readContract({ address: TUSD8, abi: tusd8Abi, functionName: "balanceOf", args: [funder.address] }),
      pub().getBalance({ address: funder.address }),
    ]);
    if (usd < FAUCET_TUSD8 || gas < FAUCET_GAS + parseEther("0.001")) throw new AppError("RELAYER_UNAVAILABLE", "faucet is empty", 503);

    const data = encodeFunctionData({ abi: tusd8Abi, functionName: "transfer", args: [to, FAUCET_TUSD8] });
    const tokenGas = await pub().estimateGas({ account: funder, to: TUSD8, data });
    // the claim row is written in the same DB transaction as the first send: concurrent claims can't both pass
    const t1 = await sendRelayerTx({
      account: funder, kind: "FAUCET_USD", ref: addr, to: TUSD8, data, gas: (tokenGas * 12n) / 10n,
      onSent: async (tx, hash) => { await tx.faucetClaim.create({ data: { address: addr, txUsd: hash } }); },
    });
    const t2 = await sendRelayerTx({ account: funder, kind: "FAUCET_GAS", ref: addr, to, value: FAUCET_GAS, gas: 21_000n,
      onSent: async (tx, hash) => { await tx.faucetClaim.update({ where: { address: addr }, data: { txGas: hash } }); } });
    return { address: addr, tusd8: { amount: FAUCET_TUSD8.toString(), tx: t1.hash, explorerUrl: explorerTx(t1.hash) }, tqday: { amount: FAUCET_GAS.toString(), tx: t2.hash, explorerUrl: explorerTx(t2.hash) } };
  }

  /** Runs one relay + index pass now (same idempotent code as the ticks) so the judge path doesn't wait for cron. */
  @Post("nudge")
  @RateLimit({ bucket: "nudge", max: 1, windowSec: 10, global: true })
  async nudge() {
    if (!env().DEMO_MODE) throw new AppError("DEMO_DISABLED", "demo endpoints are disabled", 404);
    const relay = await runTick("relay", 8_000);
    const index = await runTick("index", 6_000);
    return JSON.parse(JSON.stringify({ relay, index }, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  }

  /**
   * Q-Day drill (spec §4.5 / §7.6). An attacker holds the demo merchant's everyday ECDSA admin key and tries to
   * redirect payouts:  A) schedulePayoutChange with a FORGED ML-DSA-65 signature;
   *                    B) REPLAY of the merchant's last real PQ-signed schedulePayoutChange (its nonce is spent).
   * Both are sent with an explicit gas limit so the reverts are MINED and visible on the explorer.
   */
  @Post("drill")
  @RateLimit({ bucket: "drill", max: 1, windowSec: 30 })
  async drill() {
    const e = env();
    if (!e.DEMO_MODE) throw new AppError("DEMO_DISABLED", "demo endpoints are disabled", 404);
    if (!e.DEMO_ADMIN_PRIVATE_KEY) throw new AppError("DRILL_UNAVAILABLE", "demo admin key not configured", 503);
    const hourly = await db().relayerTx.count({ where: { kind: { startsWith: "DRILL_" }, sentAt: { gt: new Date(Date.now() - 3_600_000) } } });
    if (hourly >= 20) throw new AppError("RATE_LIMITED", "drill budget for this hour is used up; try later", 429);
    const id = demoMerchantId();
    const m = await db().merchant.findUnique({ where: { id } });
    if (!m?.pqPublicKey) throw new AppError("DRILL_UNAVAILABLE", "demo merchant not indexed yet", 503);
    const stolen = privateKeyToAccount(e.DEMO_ADMIN_PRIVATE_KEY as Hex);
    const attacker = getAddress(("0x" + keccak256(stringToHex("chequebook/q-day-drill/attacker")).slice(26)) as Hex);
    const pk = toHex(m.pqPublicKey);

    const run = async (attack: string, data: Hex, extra: Record<string, unknown> = {}) => {
      let expected = "none";
      try { await pub().call({ account: stolen, to: REGISTRY, data }); expected = "SUCCEEDED(!)"; }
      catch (err) {
        if (err instanceof BaseError) {
          const r = err.walk(x => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | undefined;
          const raw = (err.walk((x: any) => typeof x?.data === "string" && x.data.startsWith("0x")) as any)?.data as Hex | undefined;
          let name = r?.data?.errorName;
          if (!name && raw) { try { name = decodeErrorResult({ abi: chequeRegistryAbi, data: raw }).errorName; } catch {} }
          expected = name ?? err.shortMessage;
        }
      }
      if (expected === "SUCCEEDED(!)") throw new AppError("INTERNAL", `drill ${attack} would succeed: refusing to send`, 500);
      const { hash } = await sendRelayerTx({ account: stolen, kind: `DRILL_${attack.toUpperCase().replace(/-/g, "_")}`, ref: `merchant:${id}`, to: REGISTRY, data, gas: 5_000_000n });
      const rc = await pub().waitForTransactionReceipt({ hash, timeout: 25_000 }).catch(() => null);
      return { attack, sender: stolen.address.toLowerCase(), txHash: hash, explorerUrl: explorerTx(hash), status: rc ? rc.status : "pending", revertError: expected, gasUsed: rc?.gasUsed.toString() ?? null, ...extra };
    };

    // A: forged ML-DSA-65 signature (random bytes of the right length), signed by nobody
    const forged = toHex(randomBytes(3309));
    const a = await run("forged-pq-signature", encodeFunctionData({ abi: chequeRegistryAbi, functionName: "schedulePayoutChange", args: [BigInt(id), attacker, pk, BigInt(Math.floor(Date.now() / 1000) + 600), forged] }));

    // B: replay the merchant's most recent REAL PQ-signed payout change (its pqNonce has moved on)
    const last = await db().chainEvent.findFirst({ where: { name: "RouteChangeScheduled", merchantId: id }, orderBy: [{ blockNumber: "desc" }, { logIndex: "desc" }] });
    let b: Record<string, unknown> = { attack: "replayed-pq-signature", status: "skipped", reason: "no earlier PQ-signed payout change to replay" };
    if (last) {
      const input = (await pub().getTransaction({ hash: last.txHash as Hex })).input;
      const d = decodeFunctionData({ abi: chequeRegistryAbi, data: input });
      if (d.functionName === "schedulePayoutChange") {
        b = await run("replayed-pq-signature", input, { replayOf: last.txHash, replayOfUrl: explorerTx(last.txHash), signedDeadline: new Date(Number(d.args[3]) * 1000).toISOString() });
      }
    }
    const payout = (await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchants", args: [BigInt(id)] }) as readonly any[])[2];
    return { merchantId: id, attacker: attacker.toLowerCase(), results: [a, b], payoutUnchanged: String(payout).toLowerCase() === m.payout };
  }
}
