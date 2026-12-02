import { db, explorerTx } from "@chequebook/jobs";

/** Latest ChequeBounced tx per cheque nonce (from the ChainEvent mirror). */
export async function lastBounces(nonces: string[]): Promise<Map<string, { tx: string; url: string; count: number }>> {
  if (!nonces.length) return new Map();
  const evts = await db().chainEvent.findMany({
    where: { name: "ChequeBounced", OR: nonces.map(n => ({ args: { path: ["nonce"], equals: n } })) },
    orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
  });
  const m = new Map<string, { tx: string; url: string; count: number }>();
  for (const e of evts) {
    const a = e.args as any;
    m.set(a.nonce, { tx: e.txHash, url: explorerTx(e.txHash), count: Number(a.bounceCount) });
  }
  return m;
}
