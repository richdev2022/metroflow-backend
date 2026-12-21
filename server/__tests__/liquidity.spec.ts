import { describe, it, expect } from "vitest";

/**
 * PROVIDER LIQUIDITY ENGINE — pure forecast math (no DB, no network).
 *
 * The formula under test:
 *   net_daily_burn  = max(0, max(out_7d/window, out_24h) − in_7d/window)
 *   target_balance  = net_daily_burn × target_cover_days × (1 + buffer%)
 *                     + pending_commitments
 *   suggested_topup = max(0, target_balance − available)
 *   urgency ladder: critical → high → medium → none
 */

import { computeWalletForecast, DEFAULT_LIQUIDITY_CONFIG, type WalletFlowInput } from "../services/liquidity";

const CFG = { ...DEFAULT_LIQUIDITY_CONFIG }; // window 7d, cover 3d, buffer 10%, cooldown 6h

const base: WalletFlowInput = {
  currency: "NGN",
  available_balance: 0,
  outflows: [],
  inflows: [],
  pending_commitments: 0,
};

describe("liquidity forecast — burn rate & suggested top-up", () => {
  it("suggests cover for a steady burn: 700k out / 7d, zero inflow → burn 100k/day → top-up to 330k", () => {
    const f = computeWalletForecast(
      { ...base, available_balance: 0, outflows: [{ label: "Bills", amount: 700_000, count: 35 }] },
      CFG,
    );
    expect(f.daily_outflow).toBe(100_000);
    expect(f.net_daily_burn).toBe(100_000);
    expect(f.target_balance).toBe(330_000); // 100k × 3d × 1.10
    expect(f.suggested_topup).toBe(330_000);
    expect(f.days_of_cover).toBe(0);
    expect(f.urgency).toBe("critical"); // empty balance while flowing
  });

  it("offsets inflows: 700k out + 350k in over 7d → net burn 50k/day → top-up 165k", () => {
    const f = computeWalletForecast(
      {
        ...base,
        available_balance: 100_000,
        outflows: [{ label: "Payouts", amount: 700_000, count: 10 }],
        inflows: [{ label: "Sell settlements", amount: 350_000, count: 5 }],
      },
      CFG,
    );
    expect(f.daily_outflow).toBe(100_000);
    expect(f.daily_inflow).toBe(50_000);
    expect(f.net_daily_burn).toBe(50_000);
    expect(f.target_balance).toBe(165_000);
    expect(f.suggested_topup).toBe(65_000);
    expect(f.days_of_cover).toBe(2); // 100k / 50k
    expect(f.urgency).toBe("medium"); // below the 3-day target
  });

  it("self-funding wallet (inflows ≥ outflows) needs nothing", () => {
    const f = computeWalletForecast(
      {
        ...base,
        available_balance: 40_000,
        outflows: [{ label: "Buys", amount: 200_000, count: 4 }],
        inflows: [{ label: "Sells", amount: 500_000, count: 8 }],
      },
      CFG,
    );
    expect(f.net_daily_burn).toBe(0);
    expect(f.days_of_cover).toBeNull();
    expect(f.suggested_topup).toBe(0);
    expect(f.urgency).toBe("none");
    expect(f.reasons.join(" ")).toMatch(/self-funding/i);
  });

  it("recency override: a 24h spike outruns the 7-day average", () => {
    const calm = computeWalletForecast(
      { ...base, available_balance: 1_000_000, outflows: [{ label: "Payouts", amount: 700_000, count: 7 }] },
      CFG,
    );
    expect(calm.net_daily_burn).toBe(100_000);

    const spiky = computeWalletForecast(
      {
        ...base,
        available_balance: 1_000_000,
        outflows: [{ label: "Payouts", amount: 700_000, count: 7 }],
        outflows_24h: [{ label: "Payouts", amount: 900_000, count: 9 }],
      },
      CFG,
    );
    // effective rate becomes 900k/day → net burn 900k → suggested = 900k×3×1.1 − 1M
    expect(spiky.net_daily_burn).toBe(900_000);
    expect(spiky.suggested_topup).toBe(1_970_000);
    // cover = 1M / 900k ≈ 1.11d → high urgency (<1d? no — 1.11 ≥ 1 → medium)
    expect(["medium", "high"]).toContain(spiky.urgency);
  });

  it("pending commitments push the target up", () => {
    const f = computeWalletForecast(
      {
        ...base,
        available_balance: 500_000,
        outflows: [{ label: "Payouts", amount: 350_000, count: 7 }],
        pending_commitments: 400_000,
      },
      CFG,
    );
    expect(f.net_daily_burn).toBe(50_000);
    expect(f.target_balance).toBe(165_000 + 400_000); // burn cover + open commitments
    expect(f.suggested_topup).toBe(65_000); // target (565k) − available (500k)
    expect(f.reasons.join(" ")).toMatch(/Open commitments/);
  });

  it("pending ≥ available escalates to HIGH", () => {
    const f = computeWalletForecast(
      {
        ...base,
        available_balance: 100_000,
        outflows: [{ label: "Payouts", amount: 350_000, count: 7 }],
        pending_commitments: 100_000,
      },
      CFG,
    );
    expect(f.urgency).toBe("high");
  });
});

describe("liquidity forecast — urgency ladder & fallbacks", () => {
  it("critical when cover < 0.5 day", () => {
    const f = computeWalletForecast(
      { ...base, available_balance: 30_000, outflows: [{ label: "Bills", amount: 700_000, count: 35 }] },
      CFG,
    );
    expect(f.days_of_cover).toBeCloseTo(0.3, 2);
    expect(f.urgency).toBe("critical");
  });

  it("high when cover < 1 day", () => {
    const f = computeWalletForecast(
      { ...base, available_balance: 80_000, outflows: [{ label: "Bills", amount: 700_000, count: 35 }] },
      CFG,
    );
    expect(f.days_of_cover).toBeCloseTo(0.8, 2);
    expect(f.urgency).toBe("high");
  });

  it("critical when balance is negative", () => {
    const f = computeWalletForecast(
      { ...base, available_balance: -50_000, outflows: [{ label: "Bills", amount: 700_000, count: 35 }] },
      CFG,
    );
    expect(f.urgency).toBe("critical");
    expect(f.suggested_topup).toBe(330_000 + 50_000);
  });

  it("no-activity fallback: idle wallet below the alert floor gets 2× threshold", () => {
    const f = computeWalletForecast({ ...base, available_balance: 20_000, low_threshold: 100_000, low_flag: true }, CFG);
    expect(f.net_daily_burn).toBe(0);
    expect(f.suggested_topup).toBe(180_000); // 2 × 100k − 20k
    expect(f.urgency).toBe("medium");
    expect(f.reasons.join(" ")).toMatch(/alert floor/);
  });

  it("no-activity, healthy wallet → silence (no top-up, no urgency)", () => {
    const f = computeWalletForecast({ ...base, available_balance: 500_000, low_threshold: 100_000 }, CFG);
    expect(f.suggested_topup).toBe(0);
    expect(f.urgency).toBe("none");
  });

  it("rounds NGN to whole units and USD to 2dp", () => {
    const ngn = computeWalletForecast(
      { ...base, currency: "NGN", available_balance: 0, outflows: [{ label: "x", amount: 100_001, count: 7 }] },
      { ...CFG, buffer_pct: 3 },
    );
    expect(Number.isInteger(ngn.suggested_topup)).toBe(true);

    const usd = computeWalletForecast(
      { ...base, currency: "USD", available_balance: 0, outflows: [{ label: "Card funding", amount: 333.333, count: 7 }] },
      CFG,
    );
    expect(usd.net_daily_burn).toBeCloseTo(47.62, 2);
    expect(usd.suggested_topup).toBeCloseTo(157.14, 2); // 47.6189 × 3 × 1.1
  });
});
