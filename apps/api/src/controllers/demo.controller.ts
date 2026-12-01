import { Body, Controller, Post } from "@nestjs/common";
import { encodeFunctionData, getAddress, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { TUSD8, tusd8Abi, zFaucet } from "@chequebook/shared";
import { AppError, db, env, explorerTx, pub, runTick, sendRelayerTx } from "@chequebook/jobs";
import { parse } from "../common/http.ts";
import { RateLimit } from "../common/rate-limit.ts";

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
}
