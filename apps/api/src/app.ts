import "reflect-metadata";
import { Module } from "@nestjs/common";
import { APP_FILTER, APP_GUARD, NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import cookieParser from "cookie-parser";
import { env } from "@chequebook/jobs";
import { AllExceptionsFilter } from "./common/filter.ts";
import { RateLimitGuard } from "./common/rate-limit.ts";
import { PublicController } from "./controllers/public.controller.ts";
import { ChequebooksController } from "./controllers/chequebooks.controller.ts";
import { AuthController } from "./controllers/auth.controller.ts";
import { MerchantController } from "./controllers/merchant.controller.ts";
import { DemoController } from "./controllers/demo.controller.ts";
import { DocsController } from "./controllers/docs.controller.ts";
import { TickController } from "./controllers/tick.controller.ts";
import { DemoMerchantController } from "./controllers/demo-merchant.controller.ts";

@Module({
  controllers: [PublicController, ChequebooksController, AuthController, MerchantController, DemoController, DemoMerchantController, TickController, DocsController],
  providers: [
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
class AppModule {}

/** Builds the Nest app. No state lives in it beyond config + connection pools (spec §7.1). */
export async function createApp(): Promise<NestExpressApplication> {
  const e = env(); // fail fast on bad config
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ["error", "warn"], bodyParser: true, rawBody: true });
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(cookieParser());
  app.useBodyParser("json", { limit: "200kb" });
  app.setGlobalPrefix("v1");
  app.enableCors({ origin: e.FRONTEND_ORIGIN.split(",").map(s => s.trim()), credentials: true });
  await app.init();
  return app;
}
