/**
 * Live verification of the sell-country fix — uses the REAL exported logic
 * from the routes module (no test-local copies):
 *   1. `sellCountries()` must return the 5 Prestmit countries (the old code
 *      returned [] because it never read the `countries` key).
 *   2. `normalizePrestmitSellCountry()` must produce the unified client shape.
 *   3. `derivePrestmitSellCountry()` must tag sellable cards with a market
 *      even when the API nulls the country field (name-token derivation).
 *
 * Run: PRESTMIT_API_KEY=key_dev_… node_modules/.bin/tsx scripts/verify-sell-countries.mts
 */
import * as prestmit from "../server/services/prestmit.ts";
import { derivePrestmitSellCountry, normalizePrestmitSellCountry } from "../server/features/personal/routes/giftcards.ts";

let failed = 0;
const ok = (name: string, cond: boolean, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// 1. sellCountries() — the actual production bug (always returned [])
const countries = await prestmit.sellCountries();
ok("sellCountries returns rows", Array.isArray(countries) && countries.length > 0, `${countries.length} countries`);
console.log("   ", countries.map((c: any) => `${c.code}=${c.name}`).join(", "));

// 2. normalized shape for the client pickers
const normalized = countries.map(normalizePrestmitSellCountry).filter(Boolean);
ok("all countries normalize", normalized.length === countries.length);
ok("USA normalized", normalized[0]?.code === "USA" && typeof normalized[0]?.label === "string");
ok("flags present", normalized.filter((c: any) => c.flag).length >= 4);
console.log("   ", JSON.stringify(normalized[0]));

// 3. country derivation over the real sellable catalogue
const data = await prestmit.sellRateCalculatorData();
const subs: any[] = data?.sellableGiftcards || [];
const derived = new Map<string, number>();
let unmarked: string[] = [];
for (const s of subs) {
  const c = derivePrestmitSellCountry(s);
  if (c) derived.set(c, (derived.get(c) || 0) + 1);
  else unmarked.push(String(s.name));
}
ok("market coverage ≥ 4 of 5", derived.size >= 4, JSON.stringify(Object.fromEntries(derived)));
ok("Germany cards → EURO", subs.filter((s) => /germany/i.test(String(s.name))).every((s) => derivePrestmitSellCountry(s) === "EURO"));
console.log("   unmarked:", unmarked.slice(0, 5).join(" | "), `(${unmarked.length} total)`);

console.log(failed === 0 ? "\nALL LIVE CHECKS PASSED" : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
