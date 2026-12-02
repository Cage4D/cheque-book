import { Body, Controller, Get, HttpCode, Param, Post, Query } from "@nestjs/common";
import { getAddress, recoverTypedDataAddress, serializeSignature, type Address, type Hex } from "viem";
import { z } from "zod";
import {
  cancelAuthTypedData, chequeDates, chequeNonce, receiveAuthTypedData, REGISTRY, TUSD8, tusd8Abi, zAddress, zCancelCheque,
  zCreateChequebook,
} from "@chequebook/shared";
import { AppError, db, Prisma, pub } from "@chequebook/jobs";
import { nowSec, parse, ser } from "../common/http.ts";
import { getPlan } from "../services/lookup.ts";
import { chequeView, merchantPublic, planView } from "../services/views.ts";
import { lastBounces } from "../services/bounces.ts";

const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const MAX_FUTURE = 30n * 86400n;

/** ECDSA locally; ERC-1271 / 6492 via the chain only when the payer is a contract. */
async function verifySig(payer: Address, typed: any, sig: { v: number; r: Hex; s: Hex }): Promise<boolean> {
  if (BigInt(sig.s) > HALF_N) return false; // the registry and tUSD8 reject high-s
  const signature = serializeSignature({ r: sig.r, s: sig.s, v: BigInt(sig.v) });
  try {
    if ((await recoverTypedDataAddress({ ...typed, signature })).toLowerCase() === payer.toLowerCase()) return true;
  } catch {}
  const code = await pub().getCode({ address: payer });
  if (!code || code === "0x") return false;
  return pub().verifyTypedData({ address: payer, ...typed, signature }).catch(() => false);
}

async function bookView(id: string) {
  const b = await db().chequebook.findUnique({ where: { id }, include: { cheques: { orderBy: { i: "asc" } }, plan: { include: { merchant: true } } } });
  if (!b) throw new AppError("NOT_FOUND", "chequebook not found", 404);
  const bounces = await lastBounces(b.cheques.map(c => c.nonce));
  return ser({
    id: b.id, planId: b.planId, payer: b.payer, startTime: b.startTime, createdAt: b.createdAt,
    plan: planView(b.plan), merchant: merchantPublic(b.plan.merchant),
    cheques: b.cheques.map(c => chequeView(c, b.plan.amount, bounces.get(c.nonce))),
  });
}

@Controller("chequebooks")
export class ChequebooksController {
  /** §7.3: validate every cheque against the plan and the payer before storing anything. */
  @Post()
  async create(@Body() body: unknown) {
    const b = parse(zCreateChequebook, body);
    const plan = await getPlan(b.planId);
    if (!plan.active) throw new AppError("PLAN_INACTIVE", "plan is not active", 409);
    const is = b.cheques.map(c => c.i).sort((x, y) => x - y);
    if (is.length !== plan.count || is.some((x, k) => x !== k)) {
      throw new AppError("BAD_CHEQUE_SET", `expected exactly one cheque for each i in 0..${plan.count - 1}`);
    }
    const start = BigInt(b.startTime), now = nowSec();
    if (start < now - 60n || start > now + MAX_FUTURE) throw new AppError("BAD_START_TIME", "startTime must be within [now - 60 s, now + 30 days]");

    const payer = getAddress(b.payer);
    const terms = { interval: BigInt(plan.interval), cashWindow: BigInt(plan.cashWindow) };
    const built = b.cheques.map(c => {
      const { validAfter, validBefore } = chequeDates(terms, start, c.i);
      const nonce = chequeNonce(BigInt(plan.id), payer, start, c.i);
      return { ...c, validAfter, validBefore, nonce, typed: receiveAuthTypedData({ from: payer, value: plan.amount, validAfter, validBefore, nonce, to: REGISTRY }) };
    });
    const bad: number[] = [];
    await Promise.all(built.map(async c => { if (!(await verifySig(payer, c.typed, c))) bad.push(c.i); }));
    if (bad.length) throw new AppError("INVALID_SIGNATURE", `invalid cheque signature for i = ${bad.sort().join(", ")}; whole book rejected`);

    const used = await Promise.all(built.map(c => pub().readContract({ address: TUSD8, abi: tusd8Abi, functionName: "authorizationState", args: [payer, c.nonce] })));
    if (used.some(Boolean)) throw new AppError("NONCE_USED", "a cheque nonce is already used or cancelled on-chain", 409);
    const balance = await pub().readContract({ address: TUSD8, abi: tusd8Abi, functionName: "balanceOf", args: [payer] });
    const warnings = balance < plan.amount ? ["LOW_BALANCE"] : [];

    try {
      const book = await db().chequebook.create({
        data: {
          planId: plan.id, payer: payer.toLowerCase(), startTime: start,
          cheques: { create: built.map(c => ({ i: c.i, nonce: c.nonce.toLowerCase(), validAfter: c.validAfter, validBefore: c.validBefore, v: c.v, r: c.r, s: c.s, nextAttemptAt: new Date(Number(c.validAfter) * 1000) })) },
        },
      });
      return { ...(await bookView(book.id)), warnings };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new AppError("BOOK_EXISTS", "a chequebook with this plan, payer and startTime (or one of its nonces) already exists", 409);
      }
      throw e;
    }
  }

  @Get(":id")
  get(@Param("id") id: string) {
    return bookView(parse(z.string().min(1).max(40), id));
  }

  @Get()
  async list(@Query("payer") payerRaw: string) {
    const payer = parse(zAddress, payerRaw);
    const books = await db().chequebook.findMany({ where: { payer }, orderBy: { createdAt: "desc" }, take: 50, select: { id: true } });
    return { books: await Promise.all(books.map(b => bookView(b.id))) };
  }

  /** Gasless cancel: payer signs CancelAuthorization; validated here, submitted by the relay tick (BE-4). */
  @Post(":id/cheques/:i/cancel")
  @HttpCode(202)
  async cancel(@Param("id") id: string, @Param("i") iRaw: string, @Body() body: unknown) {
    const sig = parse(zCancelCheque, body);
    const i = parse(z.coerce.number().int().min(0).max(11), iRaw);
    const c = await db().cheque.findFirst({ where: { bookId: id, i }, include: { book: true } });
    if (!c) throw new AppError("NOT_FOUND", "cheque not found", 404);
    if (!["UPCOMING", "BOUNCED"].includes(c.status)) throw new AppError("CANCEL_NOT_ALLOWED", `cheque is ${c.status}`, 409);
    const payer = getAddress(c.book.payer);
    const typed = cancelAuthTypedData({ authorizer: payer, nonce: c.nonce as Hex });
    if (!(await verifySig(payer, typed, sig))) throw new AppError("INVALID_SIGNATURE", "invalid CancelAuthorization signature");
    const upd = await db().cheque.updateMany({ where: { id: c.id, status: { in: ["UPCOMING", "BOUNCED"] } }, data: { status: "CANCEL_REQUESTED", cancelSig: sig, nextAttemptAt: new Date() } });
    if (!upd.count) throw new AppError("CANCEL_NOT_ALLOWED", "cheque changed state; reload", 409);
    return { id, i, status: "CANCEL_REQUESTED" };
  }
}
