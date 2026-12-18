import * as prestmit from "./../server/services/prestmit.ts";
const data = await prestmit.sellRateCalculatorData();
const subs: any[] = data?.sellableGiftcards || [];
const tokens = new Set<string>();
for (const s of subs) {
  if (String(s?.country ?? "").trim()) continue;
  for (const t of String(s?.name ?? "").toUpperCase().split(/[^A-Z]+/)) if (t.length > 2) tokens.add(t);
}
console.log([...tokens].sort().join(", "));
