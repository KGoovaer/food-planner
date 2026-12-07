// Nutrition per ONE serving (kcal, macros in grams): parsed from HelloFresh's recipe data and schema.org
// NutritionInformation, estimated by Claude, or typed in by hand.

export const NUTRITION_SOURCES = ["hellofresh", "site", "estimate", "manual"] as const;
export type NutritionSource = (typeof NUTRITION_SOURCES)[number];

export interface Nutrition {
  kcal: number;
  protein: number; // g
  carbs: number; // g
  fat: number; // g
  source: NutritionSource;
}

const MAX = { kcal: 10_000, protein: 1000, carbs: 1000, fat: 1000 };
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Validated nutrition from untrusted input (API body, model output); null when any value is missing or out of range. */
export function cleanNutrition(v: unknown, fallbackSource: NutritionSource = "manual"): Nutrition | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const num = (x: unknown, max: number) => {
    const n = typeof x === "string" && x.trim() ? Number(x.replace(",", ".")) : typeof x === "number" ? x : NaN;
    return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
  };
  const kcal = num(o.kcal, MAX.kcal);
  const protein = num(o.protein, MAX.protein);
  const carbs = num(o.carbs, MAX.carbs);
  const fat = num(o.fat, MAX.fat);
  if (kcal === null || protein === null || carbs === null || fat === null) return null;
  const source = NUTRITION_SOURCES.includes(o.source as NutritionSource) ? (o.source as NutritionSource) : fallbackSource;
  return { kcal: Math.round(kcal), protein: round1(protein), carbs: round1(carbs), fat: round1(fat), source };
}

/** "550 kcal", "30 g", "30,5g", "500 mg", 550 → number in kcal / grams. kJ is converted to kcal. */
function amount(v: unknown, kind: "energy" | "mass"): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const m = v.replace(/\s+/g, " ").match(/(\d+(?:[.,]\d+)?)\s*([a-zµ]*)/i);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  const unit = m[2].toLowerCase();
  if (kind === "energy") return unit === "kj" ? n / 4.184 : n;
  if (unit === "mg") return n / 1000;
  if (unit === "µg" || unit === "mcg") return n / 1_000_000;
  return n;
}

/** schema.org NutritionInformation (per serving by spec); null unless calories and all three macros are there. */
export function nutritionFromJsonLd(n: unknown, source: NutritionSource = "site"): Nutrition | null {
  const node = Array.isArray(n) ? n[0] : n;
  if (!node || typeof node !== "object") return null;
  const o = node as Record<string, unknown>;
  return cleanNutrition(
    {
      kcal: amount(o.calories, "energy"),
      protein: amount(o.proteinContent, "mass"),
      carbs: amount(o.carbohydrateContent, "mass"),
      fat: amount(o.fatContent, "mass"),
    },
    source,
  );
}

export interface HfNutrient {
  type?: string;
  name?: string;
  amount?: number | string | null;
  unit?: string;
}

// Nutrient names in the locales HelloFresh serves (nl, fr, en, de). Sub-rows ("waarvan suikers", "of which saturates")
// come after the main row and are skipped.
const SUB_ROW = /waarvan|of which|dont|davon|saturated|verzadigd|satur|suiker|sugar|sucre|zucker/i;
const HF_NAMES: [keyof typeof MAX, RegExp][] = [
  ["protein", /eiwit|protein|protéine|eiweiß|eiweiss/i],
  ["carbs", /koolhydra|carbohydrate|carbs|glucide|kohlenhydrat/i],
  ["fat", /vet|fat|lipide|matières grasses|fett/i],
];

/** HelloFresh recipe `nutrition` array (page data and /gw/recipes API): [{ name: "Energie (kcal)", amount: 619, unit: "kcal" }, …], per serving. */
export function nutritionFromHelloFresh(list: unknown): Nutrition | null {
  if (!Array.isArray(list)) return null;
  const out: Partial<Record<keyof typeof MAX, number>> = {};
  let kj: number | null = null;
  for (const row of list as HfNutrient[]) {
    if (!row || typeof row !== "object") continue;
    const name = String(row.name ?? "");
    const unit = String(row.unit ?? "").toLowerCase();
    const value = typeof row.amount === "number" ? row.amount : amount(row.amount, "mass");
    if (value === null || value === undefined) continue;
    if (unit === "kcal" || /kcal/i.test(name)) {
      out.kcal ??= value;
      continue;
    }
    if (unit === "kj" || /\bkj\b/i.test(name)) {
      kj ??= value;
      continue;
    }
    if (SUB_ROW.test(name)) continue;
    const hit = HF_NAMES.find(([, re]) => re.test(name));
    if (hit) out[hit[0]] ??= unit === "mg" ? value / 1000 : value;
  }
  if (out.kcal === undefined && kj !== null) out.kcal = kj / 4.184;
  return cleanNutrition(out, "hellofresh");
}

