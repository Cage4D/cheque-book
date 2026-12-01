import { z } from "zod";
import { getAddress, isAddress } from "viem";

/** Base primitives. Route-level request/response schemas land with the API (BE-3). */
export const zAddress = z.string().refine(v => isAddress(v, { strict: false }), "invalid address")
  .transform(v => getAddress(v).toLowerCase() as `0x${string}`);
export const zHex = z.string().regex(/^0x[0-9a-fA-F]*$/, "invalid hex").transform(v => v.toLowerCase() as `0x${string}`);
export const zBytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected 32-byte hex").transform(v => v.toLowerCase() as `0x${string}`);
/** Base-unit integer amount as a decimal string (API convention §7.1). */
export const zUintString = z.string().regex(/^\d+$/, "expected base-10 integer string");
export const zSigVRS = z.object({ v: z.number().int().refine(v => v === 27 || v === 28, "v must be 27 or 28"), r: zBytes32, s: zBytes32 });

export const zChequeSig = zSigVRS.extend({ i: z.number().int().min(0).max(11) });
export const zCreateChequebook = z.object({
  planId: z.number().int().positive(),
  payer: zAddress,
  startTime: z.number().int().positive(),
  cheques: z.array(zChequeSig).min(1).max(12),
});
export type CreateChequebook = z.infer<typeof zCreateChequebook>;

/** ML-DSA-65 sizes as hex lengths: pk 1952 B, sig 3309 B. */
export const zPqPublicKey = z.string().regex(/^0x[0-9a-fA-F]{3904}$/, "expected 1952-byte ML-DSA-65 public key");
export const zPqSignature = z.string().regex(/^0x[0-9a-fA-F]{6618}$/, "expected 3309-byte ML-DSA-65 signature");
