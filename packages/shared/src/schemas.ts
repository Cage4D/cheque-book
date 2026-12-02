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

// ── API request bodies (spec §7) ──
const unix = z.number().int().positive();

export const zCancelCheque = zSigVRS;
export const zSiweVerify = z.object({ message: z.string().min(1).max(4000), signature: zHex });
export const zMerchantName = z.object({ name: z.string().trim().min(1).max(80) });
export const zPrepareRegister = z.object({ pqPublicKey: zPqPublicKey, payout: zAddress, name: z.string().trim().min(1).max(80) });
export const zPqSelfTest = z.object({ pqPublicKey: zPqPublicKey, digest: zBytes32, pqSig: zPqSignature });
export const zPqPrepare = z.discriminatedUnion("action", [
  z.object({ action: z.literal("SCHEDULE_PAYOUT"), params: z.object({ newPayout: zAddress }) }),
  z.object({ action: z.literal("CANCEL_PAYOUT_CHANGE"), params: z.object({}).optional() }),
  z.object({ action: z.literal("ROTATE_KEY"), params: z.object({ newPqPublicKey: zPqPublicKey }) }),
]);
export const zPayoutChange = z.object({ newPayout: zAddress, deadline: unix, pqSig: zPqSignature });
export const zPayoutChangeCancel = z.object({ deadline: unix, pqSig: zPqSignature });
export const zRotateKey = z.object({ newPqPublicKey: zPqPublicKey, deadline: unix, sigOld: zPqSignature, sigNew: zPqSignature });
export const zWebhookPut = z.object({ url: z.string().url().max(500) });
export const zFaucet = z.object({ address: zAddress });
export const zDomain = z.object({ domain: z.string().trim().min(3).max(253) });
export const zLimit = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

export type PqPrepare = z.infer<typeof zPqPrepare>;
