import { createPublicClient, http, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { aevum } from "@chequebook/shared";
import { env } from "./env.ts";

const g = globalThis as unknown as { __chequebookPub?: PublicClient };

export function chain() {
  return { ...aevum, id: env().CHAIN_ID };
}

/** HTTPS-only viem client (Aevum has no WebSocket). */
export function pub(): PublicClient {
  if (!g.__chequebookPub) g.__chequebookPub = createPublicClient({ chain: chain(), cacheTime: 0, transport: http(env().RPC_URL, { retryCount: 2, timeout: 10_000 }) }) as PublicClient;
  return g.__chequebookPub;
}

export const relayerAccount = () => privateKeyToAccount(env().RELAYER_PRIVATE_KEY as `0x${string}`);
export const explorerTx = (hash: string) => `${aevum.blockExplorers.default.url}/tx/${hash}`;
