import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AppError } from "@chequebook/jobs";

function isPrivate(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivate(v.slice(7));
  return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") ||
    v.startsWith("fea") || v.startsWith("feb") || v.startsWith("ff");
}

const allowLocal = () => process.env.ALLOW_LOCALHOST_WEBHOOKS === "true";

/**
 * Webhook URL guard (spec §10): https only (http://localhost only when ALLOW_LOCALHOST_WEBHOOKS=true, dev),
 * and every resolved address must be public. Called on save AND before every delivery (DNS rebinding).
 */
export async function assertPublicWebhookUrl(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new AppError("BAD_REQUEST", "invalid URL"); }
  if (u.username || u.password) throw new AppError("BAD_REQUEST", "credentials in URL are not allowed");
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (local && allowLocal() && (u.protocol === "http:" || u.protocol === "https:")) return u;
  if (u.protocol !== "https:") throw new AppError("BAD_REQUEST", "webhook URL must be https://");
  const addrs = isIP(u.hostname) ? [{ address: u.hostname }] : await lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw new AppError("BAD_REQUEST", "webhook host does not resolve");
  if (addrs.some(a => isPrivate(a.address))) throw new AppError("BAD_REQUEST", "webhook host resolves to a private address");
  return u;
}
