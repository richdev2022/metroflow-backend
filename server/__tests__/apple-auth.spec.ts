import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";

/**
 * APPLE SIGN-IN END-TO-END VERIFICATION (the "Failed to sign in with Apple"
 * regression).
 *
 * Metroflow ships TWO store apps from the same codebase — the BUSINESS app
 * (bundle id com.metricorex.app) and the PERSONAL app (bundle id
 * com.metricorex.personal, the id currently in ios/Runner.xcodeproj and
 * android/app/build.gradle.kts).
 *
 * Root cause of the failure: verifyAppleIdentityToken only allowed
 * com.metricorex.app, so every Apple identity token minted for the Personal
 * app (aud = com.metricorex.personal) failed the audience check and
 * POST /auth/apple answered 401 "Invalid or expired Apple identity token".
 * Tokens from the Business app (aud = com.metricorex.app) were accepted all
 * along — the union of BOTH apps' bundle ids is now enforced here.
 *
 * These tests mint REAL RS256 JWTs with node:crypto and verify the full
 * verification chain (JWKS fetch → kid match → signature → iss/aud/exp) the
 * same way Apple's tokens flow through it. Only the JWKS HTTP fetch is
 * mocked (appleid.apple.com is external state).
 */

vi.mock("axios", () => ({
  default: { get: vi.fn(async () => ({ data: { keys: [] } })) },
}));

vi.mock("../lib/logger", () => ({
  default: { warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

const b64url = (input: Buffer | string) =>
  Buffer.from(input).toString("base64url");

interface TestKey {
  privateKey: crypto.KeyObject;
  jwk: Record<string, string>;
}

function makeKeyPair(kid: string): TestKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, string>;
  return {
    privateKey,
    jwk: { ...jwk, kid, use: "sig", alg: "RS256" },
  };
}

function mintToken(
  key: TestKey,
  payload: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = { alg: "RS256", kid: key.jwk.kid, ...headerOverrides };
  const signedData = `${b64url(JSON.stringify(header))}.${b64url(
    JSON.stringify(payload),
  )}`;
  const signature = crypto.sign(
    "RSA-SHA256",
    Buffer.from(signedData, "utf8"),
    key.privateKey,
  );
  return `${signedData}.${b64url(signature)}`;
}

function applePayload(overrides: Record<string, unknown> = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    iss: "https://appleid.apple.com",
    aud: "com.metricorex.personal",
    exp: nowSec + 600,
    iat: nowSec,
    sub: "001234.abcdef0123456789.1234",
    email: "user@privaterelay.appleid.com",
    email_verified: "true",
    ...overrides,
  };
}

let axiosGet: ReturnType<typeof vi.fn>;
let verify: typeof import("../services/appleAuth").verifyAppleIdentityToken;

beforeEach(async () => {
  vi.resetModules();
  // Neutralise env overrides so the test exercises the shipped fallbacks.
  process.env.APPLE_BUNDLE_ID = "";
  process.env.APPLE_BUNDLE_IDS = "";
  const axios = (await import("axios")).default as unknown as {
    get: ReturnType<typeof vi.fn>;
  };
  axiosGet = axios.get;
  ({ verifyAppleIdentityToken: verify } = await import("../services/appleAuth"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("verifyAppleIdentityToken — end-to-end audience/signature/expiry chain", () => {
  it("accepts a real-shaped token for the PERSONAL app (com.metricorex.personal) — the sign-in regression", async () => {
    const key = makeKeyPair("TestKeyKid_1");
    axiosGet.mockResolvedValue({ data: { keys: [key.jwk] } });
    const result = await verify(mintToken(key, applePayload()));
    expect(result).not.toBeNull();
    expect(result!.sub).toBe("001234.abcdef0123456789.1234");
    expect(result!.aud).toBe("com.metricorex.personal");
    expect(result!.isPrivateEmail).toBe(true);
  });

  it("accepts tokens from the BUSINESS app (com.metricorex.app) — always was allowed, must stay allowed", async () => {
    const key = makeKeyPair("TestKeyKid_2");
    axiosGet.mockResolvedValue({ data: { keys: [key.jwk] } });
    const result = await verify(
      mintToken(key, applePayload({ aud: "com.metricorex.app" })),
    );
    expect(result).not.toBeNull();
    expect(result!.aud).toBe("com.metricorex.app");
  });

  it("rejects a token for an unknown audience", async () => {
    const key = makeKeyPair("TestKeyKid_3");
    axiosGet.mockResolvedValue({ data: { keys: [key.jwk] } });
    const result = await verify(
      mintToken(key, applePayload({ aud: "com.someoneelse.app" })),
    );
    expect(result).toBeNull();
  });

  it("rejects a bad signature (token signed by a key Apple never published)", async () => {
    const appleKey = makeKeyPair("ApplePublishedKid");
    const forgedKey = makeKeyPair("ApplePublishedKid"); // same kid, wrong key
    axiosGet.mockResolvedValue({ data: { keys: [appleKey.jwk] } });
    const result = await verify(
      mintToken(forgedKey, applePayload()),
    );
    expect(result).toBeNull();
  });

  it("rejects a non-Apple issuer", async () => {
    const key = makeKeyPair("TestKeyKid_4");
    axiosGet.mockResolvedValue({ data: { keys: [key.jwk] } });
    const result = await verify(
      mintToken(key, applePayload({ iss: "https://evil.example.com" })),
    );
    expect(result).toBeNull();
  });

  it("rejects an expired token (beyond the 60s skew leeway)", async () => {
    const key = makeKeyPair("TestKeyKid_5");
    axiosGet.mockResolvedValue({ data: { keys: [key.jwk] } });
    const result = await verify(
      mintToken(key, applePayload({ exp: Math.floor(Date.now() / 1000) - 300 })),
    );
    expect(result).toBeNull();
  });

  it("recovers from an Apple key rotation: unknown kid triggers ONE forced JWKS refresh", async () => {
    const oldKey = makeKeyPair("RotatedOutKid");
    const newKey = makeKeyPair("FreshlyRotatedKid");
    // First fetch serves the pre-rotation key set; the forced refresh (after
    // the unknown-kid miss) serves the rotated set that includes the new key.
    axiosGet
      .mockResolvedValueOnce({ data: { keys: [oldKey.jwk] } })
      .mockResolvedValue({ data: { keys: [oldKey.jwk, newKey.jwk] } });
    const result = await verify(mintToken(newKey, applePayload()));
    expect(result).not.toBeNull();
    expect(axiosGet).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed tokens (missing kid, wrong alg, wrong part count, garbage JSON)", async () => {
    const key = makeKeyPair("TestKeyKid_6");
    axiosGet.mockResolvedValue({ data: { keys: [key.jwk] } });
    expect(await verify("not-a-jwt")).toBeNull();
    expect(
      await verify(mintToken(key, applePayload(), { alg: "HS256" })),
    ).toBeNull();
    expect(await verify(mintToken(key, applePayload(), { kid: undefined, alg: "RS256" }))).toBeNull();
  });
});
