import type { IncomingMessage, ServerResponse } from "node:http";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createApp } from "./app.ts";

// Cached per warm instance: the Nest app (routes + connection pools). Holds no correctness-relevant state.
let appPromise: Promise<NestExpressApplication> | undefined;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  appPromise ??= createApp().catch(e => { appPromise = undefined; throw e; });
  const app = await appPromise;
  app.getHttpAdapter().getInstance()(req, res);
}
