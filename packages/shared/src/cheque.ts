import { encodeAbiParameters, keccak256, type Address, type Hex } from "viem";
import { REGISTRY, TUSD8_DOMAIN } from "./addresses.ts";

export type PlanTerms = { amount: bigint; interval: bigint; count: number; cashWindow: bigint };

/** keccak256(abi.encode(planId, from, startTime, i)): matches ChequeRegistry.chequeNonce. */
export function chequeNonce(planId: bigint, from: Address, startTime: bigint, i: number): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: "uint256" }, { type: "address" }, { type: "uint64" }, { type: "uint16" }],
    [planId, from, startTime, i],
  ));
}

/**
 * validAfter = startTime + i·interval, validBefore = validAfter + cashWindow (ChequeRegistry.chequeWindow).
 * The cheque is cashable for validAfter < now < validBefore (strict on both ends, like FiatToken).
 */
export function chequeDates(plan: Pick<PlanTerms, "interval" | "cashWindow">, startTime: bigint, i: number) {
  const validAfter = startTime + BigInt(i) * plan.interval;
  return { validAfter, validBefore: validAfter + plan.cashWindow };
}

export const RECEIVE_WITH_AUTHORIZATION_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export const CANCEL_AUTHORIZATION_TYPES = {
  CancelAuthorization: [
    { name: "authorizer", type: "address" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** EIP-712 typed data for one cheque (pass to viem signTypedData / verifyTypedData / hashTypedData). */
export function receiveAuthTypedData(a: {
  from: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex; to?: Address;
}) {
  return {
    domain: TUSD8_DOMAIN,
    types: RECEIVE_WITH_AUTHORIZATION_TYPES,
    primaryType: "ReceiveWithAuthorization" as const,
    message: { from: a.from, to: a.to ?? REGISTRY, value: a.value, validAfter: a.validAfter, validBefore: a.validBefore, nonce: a.nonce },
  };
}

/** EIP-712 typed data for a gasless cancel of one cheque. */
export function cancelAuthTypedData(a: { authorizer: Address; nonce: Hex }) {
  return {
    domain: TUSD8_DOMAIN,
    types: CANCEL_AUTHORIZATION_TYPES,
    primaryType: "CancelAuthorization" as const,
    message: { authorizer: a.authorizer, nonce: a.nonce },
  };
}

/** Every cheque in a book: what the payer signs, one per i. */
export function chequeBook(planId: bigint, plan: PlanTerms, payer: Address, startTime: bigint, to: Address = REGISTRY) {
  return Array.from({ length: plan.count }, (_, i) => {
    const { validAfter, validBefore } = chequeDates(plan, startTime, i);
    const nonce = chequeNonce(planId, payer, startTime, i);
    return { i, nonce, validAfter, validBefore, typedData: receiveAuthTypedData({ from: payer, value: plan.amount, validAfter, validBefore, nonce, to }) };
  });
}
