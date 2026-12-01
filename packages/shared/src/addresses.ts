import { DEPLOYMENT } from "./deployments.ts";

export const CHAIN_ID = 44005 as const;
export const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483" as const;
export const TUSD8_DECIMALS = 6 as const;
/** eth-act/ml-dsa-fv MlDsaOpt/65/v3 (23,422 B), confirmed byte-identical in BE-0. */
export const MLDSA65_VERIFIER = "0x3066c6fff86d50FcEC743A6CD9f363e710919919" as const;
export const REGISTRY = DEPLOYMENT.registry;
export const PQ_ADAPTER = DEPLOYMENT.adapter;
export const TUSD8_DOMAIN = { name: "tUSD8", version: "2", chainId: CHAIN_ID, verifyingContract: TUSD8 } as const;
/** tUSD8.DOMAIN_SEPARATOR() on Aevum (read in BE-0); parity tests pin it. */
export const TUSD8_DOMAIN_SEPARATOR = "0x7838e6c46f8f9874236c9747d9896552a03d22c7c3e701b198879de2cb658022" as const;
