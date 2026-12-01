import { Controller, Get, Header, Req } from "@nestjs/common";
import type { Request } from "express";
import { openapiDoc } from "../openapi.ts";

@Controller()
export class DocsController {
  @Get("openapi.json")
  spec(@Req() req: Request) {
    const proto = (req.headers["x-forwarded-proto"] as string) ?? req.protocol;
    return openapiDoc(`${proto}://${req.headers.host}/v1`);
  }

  @Get("docs")
  @Header("content-type", "text/html; charset=utf-8")
  @Header("content-security-policy", "default-src 'none'; script-src https://unpkg.com 'unsafe-inline'; style-src https://unpkg.com 'unsafe-inline'; img-src data: https:; connect-src 'self'")
  docs() {
    return `<!doctype html><html><head><meta charset="utf-8"><title>Chequebook API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div><script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: "openapi.json", dom_id: "#ui", withCredentials: true });</script></body></html>`;
  }
}
