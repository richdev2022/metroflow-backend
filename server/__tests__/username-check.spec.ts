import { describe, it, expect, vi, beforeEach } from "vitest";
import http from "node:http";

/**
 * REAL-TIME USERNAME AVAILABILITY CHECK — GET /settings/profile/username/check
 *
 * The profile editors validate as the user types ("username uniqueness:
 * validate while typing"). The endpoint must enforce the SAME rules as the
 * PUT /settings/profile save (format 3-32 [a-z0-9._] + case-insensitive
 * uniqueness excluding the caller) so the editor never shows "available"
 * for a handle the save would reject, and it must answer with 200 + a
 * reason payload (never a hard error) for every probe.
 */

const dbState: { takenRows: any[]; fail: boolean } = { takenRows: [], fail: false };

vi.mock("../db", () => ({
  query: vi.fn(async () => {
    if (dbState.fail) throw new Error("db down");
    return { rows: dbState.takenRows };
  }),
}));

vi.mock("../middleware/auth", () => ({
  authenticateToken: vi.fn((req: any, _res: any, next: any) => {
    req.user = { userId: "22222222-2222-2222-2222-222222222222", businessId: null };
    next();
  }),
  checkSubscriptionStatus: vi.fn((_req: any, _res: any, next: any) => next()),
}));

vi.mock("../services/auth", () => ({
  generateOTP: vi.fn(() => "123456"),
  getOTPExpiry: vi.fn(() => new Date()),
  hashPassword: vi.fn(async () => "h"),
  verifyPassword: vi.fn(async () => true),
  hashOtp: vi.fn(() => "h"),
  otpMatches: vi.fn(() => true),
}));
vi.mock("../services/email", () => ({ sendEmail: vi.fn(async () => ({})), generateOtpEmailHtml: vi.fn(() => "") }));
vi.mock("../services/sms", () => ({ sendSMS: vi.fn(async () => ({})) }));
vi.mock("../lib/transaction-pin", () => ({ isBusinessOwner: vi.fn(async () => true) }));
vi.mock("../lib/phone-identity", () => ({ claimPhoneForCaller: vi.fn(async () => ({ ok: true })) }));

import settingsRouter from "../routes/settings";

type CallFn = ((path: string) => Promise<{ status: number; body: any }>) & { close: () => Promise<void> };

async function startApp(): Promise<CallFn> {
  const express = (await import("express")).default;
  const app = express();
  app.use(express.json());
  app.use("/settings", settingsRouter as any);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const call = (async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`);
    let body: any = null;
    try { body = await res.json(); } catch { /* empty */ }
    return { status: res.status, body };
  }) as CallFn;
  call.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return call;
}

let call: CallFn;

beforeEach(async () => {
  dbState.takenRows = [];
  dbState.fail = false;
  if (!call) call = await startApp();
});

describe("GET /settings/profile/username/check", () => {
  it("available → { available: true }", async () => {
    const r = await call("/settings/profile/username/check?username=richdev");
    expect(r.status).toBe(200);
    expect(r.body.data.available).toBe(true);
  });

  it("taken (case-insensitive) → available: false, reason taken", async () => {
    dbState.takenRows = [{ id: "other-user" }];
    const r = await call("/settings/profile/username/check?username=RichDev");
    expect(r.body.data.available).toBe(false);
    expect(r.body.data.reason).toBe("taken");
  });

  it("bad format (illegal chars / too short / too long) → reason invalid with a message", async () => {
    const bad = await call("/settings/profile/username/check?username=bad%20name!");
    expect(bad.body.data.available).toBe(false);
    expect(bad.body.data.reason).toBe("invalid");

    const short = await call("/settings/profile/username/check?username=ab");
    expect(short.body.data.reason).toBe("invalid");

    const long = await call(`/settings/profile/username/check?username=${"a".repeat(33)}`);
    expect(long.body.data.reason).toBe("invalid");
  });

  it("empty probe → reason required (never a 500)", async () => {
    const r = await call("/settings/profile/username/check");
    expect(r.status).toBe(200);
    expect(r.body.data.available).toBe(false);
    expect(r.body.data.reason).toBe("required");
  });

  it("db outage degrades to available+unknown instead of a 500 (the save re-validates)", async () => {
    dbState.fail = true;
    const r = await call("/settings/profile/username/check?username=richdev");
    expect(r.status).toBe(200);
    expect(r.body.data.available).toBe(true);
    expect(r.body.data.unknown).toBe(true);
  });
});
