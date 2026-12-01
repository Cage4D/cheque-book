import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { env } from "@chequebook/jobs";

/** AES-256-GCM for merchant webhook secrets at rest: "v1:" + base64(iv ‖ tag ‖ ciphertext). */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(env().WEBHOOK_SECRET_KEY, "hex"), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")}`;
}

export function decryptSecret(enc: string): string {
  const raw = Buffer.from(enc.replace(/^v1:/, ""), "base64");
  const d = createDecipheriv("aes-256-gcm", Buffer.from(env().WEBHOOK_SECRET_KEY, "hex"), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}
