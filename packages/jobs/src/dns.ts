import { resolveTxt as nodeResolveTxt } from "node:dns/promises";
import { keccak256, stringToHex, type Hex } from "viem";
import { AppError } from "./errors.ts";

/** Test-only override (fake DNS); never set in production. */
export const dnsHooks: { resolveTxt?: (name: string) => Promise<string[][]> } = {};
const resolveTxt = (name: string) => (dnsHooks.resolveTxt ?? nodeResolveTxt)(name);

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
/** Lowercase hostname with ≥ 2 labels, no scheme/port/path. */
export function normalizeDomain(raw: string): string {
  const d = raw.trim().toLowerCase().replace(/\.$/, "");
  const labels = d.split(".");
  if (d.length > 253 || labels.length < 2 || !labels.every(l => LABEL.test(l)) || /^\d+$/.test(labels[labels.length - 1])) {
    throw new AppError("BAD_REQUEST", "domain must be a hostname like shop.example.com");
  }
  return d;
}

/** The on-chain badge value: keccak256(utf8(domain)). */
export const domainHash = (domain: string): Hex => keccak256(stringToHex(domain));
export const txtName = (domain: string) => `_chequebook.${domain}`;
export const txtValue = (admin: string) => `chequebook-verify=${admin.toLowerCase()}`;

/** True iff `_chequebook.<domain>` has a TXT record equal to `chequebook-verify=<admin>` (chunks joined). */
export async function hasVerificationRecord(domain: string, admin: string): Promise<{ ok: boolean; found: string[] }> {
  let records: string[][] = [];
  try {
    records = await resolveTxt(txtName(domain));
  } catch (e: any) {
    if (!["ENOTFOUND", "ENODATA", "ESERVFAIL", "ETIMEOUT"].includes(e?.code)) throw e;
  }
  const found = records.map(chunks => chunks.join(""));
  return { ok: found.some(v => v.trim().toLowerCase() === txtValue(admin)), found };
}
