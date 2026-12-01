import { getAddress, type Address } from "viem";
import { chequeRegistryAbi, REGISTRY } from "@chequebook/shared";
import { AppError, catchUp, db, pub } from "@chequebook/jobs";

/** On-chain merchant tuple (registry is the source of truth; the DB is a mirror). */
export async function chainMerchant(id: number) {
  const m = (await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchants", args: [BigInt(id)] })) as readonly [Address, `0x${string}`, Address, Address, bigint, bigint, `0x${string}`];
  if (m[0] === "0x0000000000000000000000000000000000000000") return null;
  return { admin: m[0], pqKeyHash: m[1], payout: m[2], pendingPayout: m[3], pendingAt: m[4], pqNonce: m[5], domainHash: m[6] };
}

export async function chainPlan(id: number) {
  const p = (await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "plans", args: [BigInt(id)] })) as readonly [bigint, bigint, bigint, number, bigint, boolean];
  if (p[0] === 0n) return null;
  return { merchantId: Number(p[0]), amount: p[1], interval: p[2], count: Number(p[3]), cashWindow: p[4], active: p[5] };
}

/** DB merchant, catching the mirror up if the chain has it but the DB doesn't yet. */
export async function getMerchant(id: number) {
  let m = await db().merchant.findUnique({ where: { id } });
  if (!m) {
    if (!(await chainMerchant(id))) throw new AppError("MERCHANT_NOT_FOUND", `merchant ${id} not found`, 404);
    await catchUp();
    m = await db().merchant.findUnique({ where: { id } });
    if (!m) throw new AppError("MERCHANT_NOT_FOUND", `merchant ${id} not indexed yet; retry shortly`, 404);
  }
  return m;
}

export async function getPlan(id: number) {
  let p = await db().plan.findUnique({ where: { id }, include: { merchant: true } });
  if (!p) {
    if (!(await chainPlan(id))) throw new AppError("PLAN_NOT_FOUND", `plan ${id} not found`, 404);
    await catchUp();
    p = await db().plan.findUnique({ where: { id }, include: { merchant: true } });
    if (!p) throw new AppError("PLAN_NOT_FOUND", `plan ${id} not indexed yet; retry shortly`, 404);
  }
  return p;
}

export async function merchantIdOf(admin: string): Promise<number> {
  return Number(await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchantIdOf", args: [getAddress(admin)] }));
}

/** The signed-in admin's merchant, or NOT_MERCHANT. */
export async function myMerchant(admin: string) {
  const local = await db().merchant.findUnique({ where: { admin: admin.toLowerCase() } });
  if (local) return local;
  const id = await merchantIdOf(admin);
  if (!id) throw new AppError("NOT_MERCHANT", "this wallet has not registered a merchant", 404);
  return getMerchant(id);
}
