import { Body, Controller, Get, Header, Post, Put, Query, UseGuards } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { encodeFunctionData, getAddress, keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  chequeRegistryAbi, REGISTRY, zDomain, zLimit, zMerchantName, zPayoutChange, zPayoutChangeCancel, zPqPrepare, zPrepareRegister, zRotateKey, zWebhookPut,
} from "@chequebook/shared";
import { AppError, db, domainHash, env, explorerTx, hasVerificationRecord, normalizeDomain, pub, sendPing, sendRelayerTx, txtName, txtValue } from "@chequebook/jobs";
import { amountDisplay } from "../common/http.ts";
import { parse, ser } from "../common/http.ts";
import { Admin, AuthGuard } from "../common/auth.ts";
import { encryptSecret } from "@chequebook/jobs";
import { assertPublicWebhookUrl } from "@chequebook/jobs";
import { merchantIdOf, myMerchant } from "../services/lookup.ts";
import { chequeView, merchantPublic, planView } from "../services/views.ts";
import { checkDeadline, digestFor, paramsHashFor, PQ_DEADLINE_SEC, pqContext, submitPq, verifyPq } from "../services/pq.ts";

const deadlineFromNow = () => BigInt(Math.floor(Date.now() / 1000) + PQ_DEADLINE_SEC);

@Controller("merchants")
@UseGuards(AuthGuard)
export class MerchantController {
  @Get("me")
  async me(@Admin() admin: string) {
    const m = await myMerchant(admin);
    return ser({ ...merchantPublic(m), admin: m.admin, webhook: { url: m.webhookUrl, configured: !!m.webhookSecret } });
  }

  /**
   * Step 1 of registration. The browser signs `digest` with its ML-DSA-65 key card, then the ADMIN WALLET
   * sends registerMerchant itself (msg.sender must be the admin). The indexer picks it up.
   */
  @Post("prepare-register")
  async prepareRegister(@Admin() admin: `0x${string}`, @Body() body: unknown) {
    const b = parse(zPrepareRegister, body);
    if (await merchantIdOf(admin)) throw new AppError("CONFLICT", "this wallet already registered a merchant", 409);
    const pqKeyHash = keccak256(b.pqPublicKey as Hex);
    const deadline = deadlineFromNow();
    const digest = digestFor("REGISTER", 0n, paramsHashFor("REGISTER", { admin: getAddress(admin), payout: getAddress(b.payout), keyHash: pqKeyHash }), 0n, deadline);
    await db().merchantDraft.upsert({
      where: { admin }, create: { admin, name: b.name, pqPublicKey: Buffer.from(b.pqPublicKey.slice(2), "hex"), payout: b.payout },
      update: { name: b.name, pqPublicKey: Buffer.from(b.pqPublicKey.slice(2), "hex"), payout: b.payout },
    });
    return ser({ digest, deadline, pqKeyHash, merchantId: 0, pqNonce: 0 });
  }

  @Post("me/name")
  async name(@Admin() admin: string, @Body() body: unknown) {
    const { name } = parse(zMerchantName, body);
    const m = await myMerchant(admin);
    await db().merchant.update({ where: { id: m.id }, data: { name } });
    return { id: m.id, name };
  }

  /** Digest the key card must sign for a PQ action, bound to the CURRENT on-chain pqNonce. */
  @Post("me/pq/prepare")
  async pqPrepare(@Admin() admin: string, @Body() body: unknown) {
    const b = parse(zPqPrepare, body);
    const m = await myMerchant(admin);
    const { chain } = await pqContext(m.id);
    const deadline = deadlineFromNow();
    let paramsHash: Hex;
    if (b.action === "SCHEDULE_PAYOUT") paramsHash = paramsHashFor(b.action, { newPayout: getAddress(b.params.newPayout) });
    else if (b.action === "CANCEL_PAYOUT_CHANGE") {
      if (chain.pendingPayout === "0x0000000000000000000000000000000000000000") throw new AppError("NO_PENDING_CHANGE", "no payout change is pending", 409);
      paramsHash = paramsHashFor(b.action, {});
    } else paramsHash = paramsHashFor(b.action, { newKeyHash: keccak256(b.params.newPqPublicKey as Hex) });
    const digest = digestFor(b.action, BigInt(m.id), paramsHash, chain.pqNonce, deadline);
    return ser({ action: b.action, merchantId: m.id, digest, pqNonce: chain.pqNonce, deadline, paramsHash });
  }

  /** Server verifies the ML-DSA-65 sig off-chain (noble) first, then the relayer submits; no receipt wait. */
  @Post("me/payout-change")
  async payoutChange(@Admin() admin: string, @Body() body: unknown) {
    const b = parse(zPayoutChange, body);
    checkDeadline(b.deadline);
    const m = await myMerchant(admin);
    const { chain, pk } = await pqContext(m.id);
    const newPayout = getAddress(b.newPayout);
    const digest = digestFor("SCHEDULE_PAYOUT", BigInt(m.id), paramsHashFor("SCHEDULE_PAYOUT", { newPayout }), chain.pqNonce, BigInt(b.deadline));
    verifyPq(pk, digest, b.pqSig as Hex);
    const relayerTx = await submitPq("PQ_SCHEDULE", m.id, "schedulePayoutChange", [BigInt(m.id), newPayout, pk, BigInt(b.deadline), b.pqSig]);
    return ser({ relayerTx, pqNonce: chain.pqNonce, newPayout: newPayout.toLowerCase() });
  }

  @Post("me/payout-change/cancel")
  async payoutCancel(@Admin() admin: string, @Body() body: unknown) {
    const b = parse(zPayoutChangeCancel, body);
    checkDeadline(b.deadline);
    const m = await myMerchant(admin);
    const { chain, pk } = await pqContext(m.id);
    if (chain.pendingPayout === "0x0000000000000000000000000000000000000000") throw new AppError("NO_PENDING_CHANGE", "no payout change is pending", 409);
    const digest = digestFor("CANCEL_PAYOUT_CHANGE", BigInt(m.id), paramsHashFor("CANCEL_PAYOUT_CHANGE", {}), chain.pqNonce, BigInt(b.deadline));
    verifyPq(pk, digest, b.pqSig as Hex);
    const relayerTx = await submitPq("PQ_CANCEL", m.id, "cancelPayoutChange", [BigInt(m.id), pk, BigInt(b.deadline), b.pqSig]);
    return ser({ relayerTx, pqNonce: chain.pqNonce });
  }

  @Post("me/pq/rotate")
  async rotate(@Admin() admin: string, @Body() body: unknown) {
    const b = parse(zRotateKey, body);
    checkDeadline(b.deadline);
    const m = await myMerchant(admin);
    const { chain, pk } = await pqContext(m.id);
    const newPk = b.newPqPublicKey as Hex;
    const digest = digestFor("ROTATE_KEY", BigInt(m.id), paramsHashFor("ROTATE_KEY", { newKeyHash: keccak256(newPk) }), chain.pqNonce, BigInt(b.deadline));
    verifyPq(pk, digest, b.sigOld as Hex, "sigOld");
    verifyPq(newPk, digest, b.sigNew as Hex, "sigNew");
    const relayerTx = await submitPq("PQ_ROTATE", m.id, "rotatePQKey", [BigInt(m.id), pk, newPk, BigInt(b.deadline), b.sigOld, b.sigNew]);
    return ser({ relayerTx, pqNonce: chain.pqNonce, newPqKeyHash: keccak256(newPk) });
  }

  @Get("me/plans")
  async plans(@Admin() admin: string) {
    const m = await myMerchant(admin);
    return { plans: (await db().plan.findMany({ where: { merchantId: m.id }, orderBy: { id: "asc" } })).map(planView) };
  }

  @Get("me/chequebooks")
  async books(@Admin() admin: string, @Query() q: unknown) {
    const { limit } = parse(zLimit, q);
    const m = await myMerchant(admin);
    const books = await db().chequebook.findMany({
      where: { plan: { merchantId: m.id } }, orderBy: { createdAt: "desc" }, take: limit,
      include: { cheques: { orderBy: { i: "asc" } }, plan: true },
    });
    return ser({ books: books.map(b => ({ id: b.id, planId: b.planId, payer: b.payer, startTime: b.startTime, createdAt: b.createdAt, cheques: b.cheques.map(c => chequeView(c, b.plan.amount)) })) });
  }

  /** Returns the signing secret ONCE; calling again rotates it. */
  @Put("me/webhook")
  async webhook(@Admin() admin: string, @Body() body: unknown) {
    const { url } = parse(zWebhookPut, body);
    await assertPublicWebhookUrl(url);
    const m = await myMerchant(admin);
    const secret = `whsec_${randomBytes(32).toString("hex")}`;
    await db().merchant.update({ where: { id: m.id }, data: { webhookUrl: url, webhookSecret: encryptSecret(secret) } });
    return { url, secret };
  }

  /** Sends a signed `ping` to the configured URL right away and returns the delivery result. */
  @Post("me/webhook/test")
  async webhookTest(@Admin() admin: string) {
    const m = await myMerchant(admin);
    const r = await sendPing(m.id);
    if (!r) throw new AppError("CONFLICT", "no webhook URL configured", 409);
    return r;
  }

  /** Step 1 of the DNS badge: store the domain, return the TXT record to publish. */
  @Post("me/domain")
  async domain(@Admin() admin: string, @Body() body: unknown) {
    const domain = normalizeDomain(parse(zDomain, body).domain);
    const m = await myMerchant(admin);
    if (m.domain !== domain) await db().merchant.update({ where: { id: m.id }, data: { domain, domainVerifiedAt: null } });
    return { domain, txtName: txtName(domain), txtValue: txtValue(m.admin), domainHash: domainHash(domain) };
  }

  /** Step 2: check DNS now; if the record is there, the attestor posts setDomain(id, keccak256(domain)). */
  @Post("me/domain/verify")
  async domainVerify(@Admin() admin: string) {
    const m = await myMerchant(admin);
    if (!m.domain) throw new AppError("NO_DOMAIN", "set a domain first (POST /merchants/me/domain)", 409);
    const { ok, found } = await hasVerificationRecord(m.domain, m.admin);
    if (!ok) throw new AppError("DNS_RECORD_NOT_FOUND", `no TXT "${txtValue(m.admin)}" at ${txtName(m.domain)} (found: ${found.length ? found.join(" | ") : "none"}); DNS changes can take a few minutes`, 400);
    const key = env().ATTESTOR_PRIVATE_KEY;
    if (!key) throw new AppError("RELAYER_UNAVAILABLE", "attestor not configured", 503);
    const account = privateKeyToAccount(key as Hex);
    const hash = domainHash(m.domain);
    const data = encodeFunctionData({ abi: chequeRegistryAbi, functionName: "setDomain", args: [BigInt(m.id), hash] });
    const gas = await pub().estimateGas({ account, to: REGISTRY, data });
    const tx = await sendRelayerTx({ account, kind: "ATTEST", ref: `merchant:${m.id}`, to: REGISTRY, data, gas: (gas * 12n) / 10n, dedupe: true });
    return { domain: m.domain, domainHash: hash, relayerTx: { hash: tx.hash, explorerUrl: explorerTx(tx.hash) } };
  }

  /** Cashed / bounced / cancelled / route / key / domain events for this merchant, as CSV. */
  @Get("me/events.csv")
  @Header("content-type", "text/csv; charset=utf-8")
  @Header("content-disposition", 'attachment; filename="chequebook-events.csv"')
  async csv(@Admin() admin: string) {
    const m = await myMerchant(admin);
    const planIds = (await db().plan.findMany({ where: { merchantId: m.id }, select: { id: true } })).map(p => p.id);
    const evts = await db().chainEvent.findMany({
      where: {
        name: { in: ["ChequeCashed", "ChequeBounced", "ChequeCancelled", "AuthorizationCanceled", "RouteChangeScheduled", "RouteChangeCancelled", "RouteChanged", "PQKeyRotated", "DomainSet"] },
        OR: [{ merchantId: m.id }, { planId: { in: planIds } }],
      },
      orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
    });
    const esc = (v: unknown) => { const s = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const rows = [["block_number", "tx_hash", "log_index", "event", "plan_id", "payer", "cheque_index", "amount", "amount_display", "payout", "detail", "indexed_at", "explorer_url"]];
    for (const e of evts) {
      const a = e.args as Record<string, any>;
      const amount = a.amount !== undefined ? BigInt(a.amount) : null;
      const detail = e.name === "ChequeBounced" ? `bounce #${a.bounceCount}` : e.name.startsWith("Route") ? (a.newPayout ? `new payout ${a.newPayout}` : "") : e.name === "PQKeyRotated" ? `new key ${a.newHash}` : e.name === "DomainSet" ? `domain hash ${a.domainHash}` : "";
      rows.push([String(e.blockNumber), e.txHash, String(e.logIndex), e.name, e.planId ?? "", (a.from ?? a.authorizer ?? "").toLowerCase(), a.i ?? "", amount?.toString() ?? "", amount !== null ? amountDisplay(amount) : "", (a.payout ?? "").toLowerCase(), detail, e.createdAt.toISOString(), explorerTx(e.txHash)].map(esc));
    }
    return rows.map(r => r.join(",")).join("\r\n") + "\r\n";
  }

  @Get("me/deliveries")
  async deliveries(@Admin() admin: string, @Query() q: unknown) {
    const { limit } = parse(zLimit, q);
    const m = await myMerchant(admin);
    return ser({ deliveries: await db().webhookDelivery.findMany({ where: { merchantId: m.id }, orderBy: { createdAt: "desc" }, take: limit }) });
  }
}
