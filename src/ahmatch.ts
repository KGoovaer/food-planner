// Turning a shopping list line ("kipfilet", 600 g) into an Albert Heijn product and a number of packs.
// Pure functions: the AH client fetches candidates, the server remembers the chosen product per ingredient.

import type { ShoppingAmount } from "./ingredients.ts";

export interface AhProduct {
  id: number;
  title: string;
  unitSize: string;
  price: number | null;
  image: string | null;
  bonus: string | null;
  previouslyBought: boolean;
  orderable: boolean;
}

interface PackSize {
  quantity: number;
  unit: "g" | "ml" | "piece";
}

const SIZE_UNITS: Record<string, { unit: PackSize["unit"]; factor: number }> = {
  g: { unit: "g", factor: 1 },
  gr: { unit: "g", factor: 1 },
  gram: { unit: "g", factor: 1 },
  kg: { unit: "g", factor: 1000 },
  kilo: { unit: "g", factor: 1000 },
  ml: { unit: "ml", factor: 1 },
  cl: { unit: "ml", factor: 10 },
  dl: { unit: "ml", factor: 100 },
  l: { unit: "ml", factor: 1000 },
  liter: { unit: "ml", factor: 1000 },
  st: { unit: "piece", factor: 1 },
  stuk: { unit: "piece", factor: 1 },
  stuks: { unit: "piece", factor: 1 },
};

/** "150 g", "ca. 360 g", "1 kg", "2 x 125 g", "6 x 0,33 l", "3 stuks", "per stuk" → contents of one pack; null if unknown. */
export function parsePackSize(raw: string): PackSize | null {
  const s = raw.toLowerCase().replace(/,/g, ".").replace(/^ca\.?\s*/, "").trim();
  if (/^per (stuk|st)\b/.test(s)) return { quantity: 1, unit: "piece" };
  const m = s.match(/^(?:(\d+(?:\.\d+)?)\s*x\s*)?(\d+(?:\.\d+)?)\s*([a-z]+)\b/);
  if (!m) return null;
  const def = SIZE_UNITS[m[3]];
  if (!def) return null;
  const quantity = (m[1] ? Number(m[1]) : 1) * Number(m[2]) * def.factor;
  return quantity > 0 ? { quantity, unit: def.unit } : null;
}

/** Amount needed in the pack's unit, or null when the recipe amounts can't be compared with it. */
function needed(amounts: ShoppingAmount[], unit: PackSize["unit"]): number | null {
  // Grams and millilitres are close enough for groceries (yoghurt, cream, passata).
  const compatible = unit === "piece" ? ["", "piece"] : ["g", "ml"];
  const total = amounts.filter((a) => compatible.includes(a.unit)).reduce((sum, a) => sum + a.quantity, 0);
  return total > 0 ? total : null;
}

/** Number of packs to buy; 1 when the amounts and the pack size can't be compared. */
export function packsNeeded(amounts: ShoppingAmount[], unitSize: string): number {
  const pack = parsePackSize(unitSize);
  if (!pack) return 1;
  const need = needed(amounts, pack.unit);
  if (need === null) return 1;
  // 5% slack: 610 g of a 600 g pack is still one pack.
  return Math.max(1, Math.ceil(need / pack.quantity - 0.05));
}

const PLANT_BASED = /\b(plantaardig\w*|vegan|vega|vegetarisch\w*|veggie)\b/;

function words(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);
}

/**
 * Best guess among AH's search results for an ingredient: products bought before, titles containing the ingredient's
 * words and AH's own brand win; meat substitutes only when asked for. Search order breaks ties.
 */
export function suggestProduct(ingredient: string, candidates: AhProduct[]): AhProduct | null {
  const wanted = words(ingredient);
  const wantsPlantBased = PLANT_BASED.test(ingredient.toLowerCase());
  let best: AhProduct | null = null;
  let bestScore = -Infinity;
  candidates.forEach((p, index) => {
    if (!p.orderable) return;
    const title = words(p.title).join(" ");
    let score = -index * 0.1;
    const hits = wanted.filter((w) => title.includes(w)).length;
    const full = wanted.length > 0 && hits === wanted.length;
    score += full ? 2 : hits * 0.5;
    // Bought before only counts for the right thing: plain "uien" bought before is no reason to skip "rode uien".
    if (p.previouslyBought) score += full ? 3 : 0.5;
    const plantBased = PLANT_BASED.test(p.title.toLowerCase());
    if (plantBased !== wantsPlantBased) score -= 3;
    if (/^ah\b/i.test(p.title)) score += 1;
    if (score > bestScore) {
      best = p;
      bestScore = score;
    }
  });
  return best;
}
