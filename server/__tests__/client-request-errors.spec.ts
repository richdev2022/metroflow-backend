import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import type { Server } from "node:http";

/**
 * CLIENT REQUEST-BODY ERROR HANDLING — end to end (Sentry issue
 * "Error POST / — Decompression failed").
 *
 * Scanners POST garbage bodies with Content-Encoding: br / gzip straight to
 * the server (bare droplet IP). express.json() = body-parser 2.x
 * brotli/gunzip-decodes request bodies, so zlib fails with a RAW
 * "Decompression failed" error that has NO HTTP status — the old central
 * error handler answered 500 AND captured to Sentry.
 *
 * These tests mount the REAL clientRequestErrorHandler on a REAL express 5
 * app and fire actual HTTP requests with actually-corrupt compressed bodies,
 * so the error objects flowing through the middleware are the authentic
 * ones body-parser 2.3 produces — not synthesized stand-ins.
 */

vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
}));

vi.mock("../lib/logger", () => ({
  default: { warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

import * as Sentry from "@sentry/node";
import logger from "../lib/logger";
import {
  clientRequestErrorHandler,
  classifyClientRequestError,
} from "../lib/clientRequestErrors";

// Corrupt bodies for encodings body-parser 2.3 actually DECODES (br, gzip,
// deflate). zstd is not decoded by this version — it fails fast as
// "unsupported content encoding" (415) and is covered by the dedicated
// unsupported-encoding test below.
const garbageBodies: Record<string, Buffer> = {
  br: Buffer.from("this-is-not-valid-brotli-data-at-all"),
  gzip: Buffer.from([0x1f, 0x8b, 0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]),
  deflate: Buffer.from("not-a-deflate-stream-either"),
};

let app: express.Express;
let server: Server;
let baseUrl: string;
const sentrySpy = vi.mocked(Sentry.captureException);

beforeEach(async () => {
  vi.clearAllMocks();
  app = express();
  app.use(express.json({ limit: "1mb" }));
  app.post("/echo", (req, res) => {
    res.json({ got: req.body ?? null });
  });
  // A route that throws a genuine server error — the 500 + Sentry path.
  app.post("/boom", () => {
    throw new Error("simulated app bug");
  });
  app.use(clientRequestErrorHandler({ onUnhandled: (err) => sentrySpy(err) }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function post(
  path: string,
  headers: Record<string, string>,
  body: Buffer | string,
): Promise<{ status: number; json: any }> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: body as any,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
}

describe("POST garbage with a compressed Content-Encoding (scanner probes)", () => {
  for (const [encoding, body] of Object.entries(garbageBodies)) {
    it(`answers 400 (not 500) for Content-Encoding: ${encoding} with corrupt data, without calling Sentry`, async () => {
      const r = await post("/", { "Content-Encoding": encoding }, body);
      expect(r.status).toBe(400);
      expect(r.json?.error).toBe("Malformed Request");
      expect(sentrySpy).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
    });
  }

  it("does the same on the path that triggered the alert (POST /)", async () => {
    const r = await post("/", { "Content-Encoding": "br" }, garbageBodies.br);
    expect(r.status).toBe(400);
    expect(sentrySpy).not.toHaveBeenCalled();
  });
});

describe("body-parser's own wrapped client errors", () => {
  it("invalid JSON body → 400, no Sentry", async () => {
    const r = await post("/echo", {}, "{ not json");
    expect(r.status).toBe(400);
    expect(sentrySpy).not.toHaveBeenCalled();
  });

  it("unsupported content encoding → 415, no Sentry", async () => {
    const r = await post("/echo", { "Content-Encoding": "x-bogus" }, "hi");
    expect(r.status).toBe(415);
    expect(sentrySpy).not.toHaveBeenCalled();
  });
});

describe("legitimate traffic and genuine server errors keep their path", () => {
  it("valid JSON still round-trips", async () => {
    const r = await post("/echo", {}, JSON.stringify({ hello: "world" }));
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ got: { hello: "world" } });
    expect(sentrySpy).not.toHaveBeenCalled();
  });

  it("a real app bug → 500 AND Sentry captured (unchanged behavior)", async () => {
    const r = await post("/boom", {}, "{}");
    expect(r.status).toBe(500);
    expect(r.json?.error).toBe("Internal Server Error");
    expect(sentrySpy).toHaveBeenCalledTimes(1);
  });
});

describe("classifyClientRequestError (unit)", () => {
  it("classifies raw zlib failures by code and message", () => {
    expect(classifyClientRequestError({ message: "Decompression failed" })).toEqual({ status: 400 });
    expect(classifyClientRequestError({ code: "Z_DATA_ERROR" })).toEqual({ status: 400 });
    expect(classifyClientRequestError({ code: "ERR_CONTENT_DECODING_FAILED" })).toEqual({ status: 400 });
  });

  it("honours body-parser's 4xx statuses for wrapped client errors", () => {
    expect(
      classifyClientRequestError({ type: "entity.too.large", status: 413 }),
    ).toEqual({ status: 413 });
    expect(
      classifyClientRequestError({ type: "encoding.unsupported", statusCode: 415 }),
    ).toEqual({ status: 415 });
    expect(
      classifyClientRequestError({ type: "entity.parse.failed" }),
    ).toEqual({ status: 400 });
  });

  it("returns null for genuine app errors (5xx + Sentry path)", () => {
    expect(classifyClientRequestError(new Error("boom"))).toBeNull();
    expect(classifyClientRequestError({ code: "ECONNREFUSED" })).toBeNull();
    expect(classifyClientRequestError(null)).toBeNull();
    // A 4xx status alone is NOT enough — only body-parser's known types.
    expect(classifyClientRequestError({ status: 403 })).toBeNull();
  });
});
