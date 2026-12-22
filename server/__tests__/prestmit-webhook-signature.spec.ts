import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";

/**
 * PRESTMIT WEBHOOK SIGNATURE — pinned to the operator's docs (2026-12-22).
 *
 * The docs' verification sample is:
 *   base64_encode(hash_hmac('sha256', $jsonBody, $secretKey, true))
 * compared against the x-prestmit-signature header with a timing-safe
 * compare. These tests pin exactly that contract, plus the raw-body rule
 * (the HMAC is computed over the request BYTES — re-serialized JSON must
 * NOT verify) and the handler's operator-facing behavior:
 *   - configured secret + bad signature  → hard 401 (fail closed);
 *   - PRESTMIT_WEBHOOK_SIGNING_KEY unset → accepted as UNVERIFIED (the
 *     fail-open on env drift keeps Prestmit's retry queue alive).
 */

vi.mock("../db", () => ({
  query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  pool: { connect: vi.fn(), query: vi.fn(async () => ({ rows: [], rowCount: 0 })) },
}));
vi.mock("../lib/webhook-log", () => ({
  logWebhookEvent: vi.fn(async () => ({})),
}));
vi.mock("../services/notifications", () => ({ createNotification: vi.fn(async () => ({})) }));
vi.mock("../services/giftcard-emails", () => ({ sendGiftcardBuyEmail: vi.fn(async () => ({})) }));
vi.mock("../services/providers/bitnob", () => ({}));
vi.mock("../services/esim-go", () => ({ verifyEsimGoWebhookSignature: vi.fn(() => false) }));
vi.mock("../features/personal/personal-utils", () => ({
  creditWallet: vi.fn(async () => ({})),
  insertTransaction: vi.fn(async () => ({})),
}));

import { prestmitWebhookHandler } from "../routes/personal-webhooks";
import { verifyPrestmitWebhook } from "../services/prestmit";

const SECRET = "whsec_prestmit_unit_test_123";
const BODY = JSON.stringify({ event: "ping", data: { reference: "ping-1" } });
const BODY_BYTES = Buffer.from(BODY, "utf8");

/** The docs' PHP sample, transliterated: base64(HMAC-SHA256(body, key, raw)). */
const signB64 = (body: Buffer | string = BODY_BYTES, secret = SECRET) =>
  crypto.createHmac("sha256", secret).update(body as any).digest("base64");
const signHex = (body: Buffer | string = BODY_BYTES, secret = SECRET) =>
  crypto.createHmac("sha256", secret).update(body as any).digest("hex");

function makeRes() {
  return {
    statusCode: 0,
    body: null as any,
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { if (!this.statusCode) this.statusCode = 200; this.body = b; return this; },
  };
}

function makeReq(raw: Buffer, signature?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== undefined) headers["x-prestmit-signature"] = signature;
  return { headers, body: JSON.parse(raw.toString("utf8")), rawBody: raw } as any;
}

const OLD_ENV = process.env;

beforeEach(() => {
  process.env = { ...OLD_ENV };
  process.env.PRESTMIT_WEBHOOK_SIGNING_KEY = SECRET;
});

afterEach(() => {
  process.env = OLD_ENV;
  vi.restoreAllMocks();
});

describe("verifyPrestmitWebhook — the docs' base64 contract", () => {
  it("accepts the documented base64 digest", () => {
    expect(verifyPrestmitWebhook(BODY_BYTES, signB64())).toBe(true);
  });

  it("accepts a base64 digest with the sha256= prefix (any case)", () => {
    expect(verifyPrestmitWebhook(BODY_BYTES, `sha256=${signB64()}`)).toBe(true);
    expect(verifyPrestmitWebhook(BODY_BYTES, `SHA256=${signB64()}`)).toBe(true);
  });

  it("accepts a hex digest too (fallback for integrators that hex-encode)", () => {
    expect(verifyPrestmitWebhook(BODY_BYTES, signHex())).toBe(true);
    expect(verifyPrestmitWebhook(BODY_BYTES, `sha256=${signHex()}`)).toBe(true);
  });

  it("accepts surrounding whitespace around the header value", () => {
    expect(verifyPrestmitWebhook(BODY_BYTES, `  ${signB64()}  `)).toBe(true);
  });

  it("rejects a signature computed with the wrong secret", () => {
    expect(verifyPrestmitWebhook(BODY_BYTES, signB64(BODY_BYTES, "another-secret"))).toBe(false);
  });

  it("rejects a signature over re-serialized JSON — the HMAC is over the RAW bytes", () => {
    const other = JSON.stringify({ data: { reference: "ping-1" }, event: "ping" });
    expect(verifyPrestmitWebhook(BODY_BYTES, signB64(Buffer.from(other, "utf8")))).toBe(false);
  });

  it("rejects garbage, short digests and the secret itself", () => {
    expect(verifyPrestmitWebhook(BODY_BYTES, SECRET)).toBe(false);
    expect(verifyPrestmitWebhook(BODY_BYTES, "deadbeef")).toBe(false);
    expect(verifyPrestmitWebhook(BODY_BYTES, "z".repeat(44))).toBe(false);
    expect(verifyPrestmitWebhook(BODY_BYTES, "sha256=not-a-digest")).toBe(false);
  });

  it("rejects a missing signature and a missing secret (verifier fails closed)", () => {
    expect(verifyPrestmitWebhook(BODY_BYTES, "")).toBe(false);
    expect(verifyPrestmitWebhook(BODY_BYTES, undefined)).toBe(false);
    delete process.env.PRESTMIT_WEBHOOK_SIGNING_KEY;
    expect(verifyPrestmitWebhook(BODY_BYTES, signB64())).toBe(false);
  });
});

describe("prestmitWebhookHandler — operator-facing status codes", () => {
  it("200 for an unhandled event signed with the docs' base64 form", async () => {
    const res = makeRes();
    await prestmitWebhookHandler(makeReq(BODY_BYTES, signB64()), res as any);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, ignored: "ping" });
  });

  it("200 for a signed payload whose header carries the sha256= prefix", async () => {
    const res = makeRes();
    await prestmitWebhookHandler(makeReq(BODY_BYTES, `sha256=${signB64()}`), res as any);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it("401 with a clear error for a wrong signature (configured secret → fail closed)", async () => {
    const errSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = makeRes();
    await prestmitWebhookHandler(makeReq(BODY_BYTES, signB64(BODY_BYTES, "wrong-secret")), res as any);
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toBe("Invalid webhook signature");
    errSpy.mockRestore();
  });

  it("401 when the signature header is missing entirely", async () => {
    const errSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = makeRes();
    await prestmitWebhookHandler(makeReq(BODY_BYTES, undefined), res as any);
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toBe("Invalid webhook signature");
    errSpy.mockRestore();
  });

  it("accepts (Unverified, no 401) when the signing key is unset — env drift fail-open", async () => {
    delete process.env.PRESTMIT_WEBHOOK_SIGNING_KEY;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = makeRes();
    await prestmitWebhookHandler(makeReq(BODY_BYTES, signB64()), res as any);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("PRESTMIT_WEBHOOK_SIGNING_KEY not set"));
    errSpy.mockRestore();
  });
});
