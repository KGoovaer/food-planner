import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cleanNutrition, nutritionFromHelloFresh, nutritionFromJsonLd } from "../src/nutrition.ts";
import { extractRecipe, hfRecipeDraft, recipeFromJsonLd, type HfRecipe } from "../src/scrape.ts";

const hellofresh = readFileSync(new URL("./fixtures/hellofresh.html", import.meta.url), "utf8");

test("schema.org NutritionInformation: units, decimal commas, kJ", () => {
  assert.deepEqual(
    nutritionFromJsonLd({ "@type": "NutritionInformation", calories: "550 kcal", proteinContent: "30 g", carbohydrateContent: "42,55g", fatContent: "21.04 grams" }),
    { kcal: 550, protein: 30, carbs: 42.6, fat: 21, source: "site" },
  );
  assert.equal(nutritionFromJsonLd({ calories: "2301 kJ", proteinContent: 30, carbohydrateContent: "40", fatContent: "500 mg" })!.kcal, 550);
  assert.equal(nutritionFromJsonLd({ calories: "2301 kJ", proteinContent: 30, carbohydrateContent: "40", fatContent: "500 mg" })!.fat, 0.5);
  // Calories alone are not enough for the macros, so no nutrition at all.
  assert.equal(nutritionFromJsonLd({ calories: "550 kcal" }), null);
  assert.equal(nutritionFromJsonLd(undefined), null);
});

test("HelloFresh nutrition array (per serving), Dutch and English names", () => {
  const nl = [
    { type: "57b42a48b7e8697d4b305304", name: "Energie (kJ)", amount: 2590, unit: "kJ" },
    { type: "57b42a48b7e8697d4b305305", name: "Energie (kcal)", amount: 619, unit: "kcal" },
    { type: "57b42a48b7e8697d4b305306", name: "Vetten", amount: 22.4, unit: "g" },
    { type: "57b42a48b7e8697d4b305307", name: "Waarvan verzadigd", amount: 8.1, unit: "g" },
    { type: "57b42a48b7e8697d4b305308", name: "Koolhydraten", amount: 71.3, unit: "g" },
    { type: "57b42a48b7e8697d4b305309", name: "Waarvan suikers", amount: 12, unit: "g" },
    { type: "57b42a48b7e8697d4b30530a", name: "Vezels", amount: 7.9, unit: "g" },
    { type: "57b42a48b7e8697d4b30530b", name: "Eiwitten", amount: 33.6, unit: "g" },
    { type: "57b42a48b7e8697d4b30530c", name: "Zout", amount: 2.98, unit: "g" },
  ];
  assert.deepEqual(nutritionFromHelloFresh(nl), { kcal: 619, protein: 33.6, carbs: 71.3, fat: 22.4, source: "hellofresh" });
  const en = [
    { name: "Energy (kJ)", amount: 2590, unit: "kJ" },
    { name: "Fat", amount: 22.4, unit: "g" },
    { name: "of which saturates", amount: 8.1, unit: "g" },
    { name: "Carbohydrate", amount: 71.3, unit: "g" },
    { name: "of which sugars", amount: 12, unit: "g" },
    { name: "Protein", amount: 33.6, unit: "g" },
  ];
  assert.deepEqual(nutritionFromHelloFresh(en), { kcal: 619, protein: 33.6, carbs: 71.3, fat: 22.4, source: "hellofresh" });
  assert.equal(nutritionFromHelloFresh([]), null);
  assert.equal(nutritionFromHelloFresh(undefined), null);
});

test("cleanNutrition rejects incomplete or negative values", () => {
  assert.equal(cleanNutrition({ kcal: 500, protein: 20, carbs: 30 }), null);
  assert.equal(cleanNutrition({ kcal: -1, protein: 20, carbs: 30, fat: 10 }), null);
  assert.deepEqual(cleanNutrition({ kcal: "620", protein: "38", carbs: 55, fat: 22, source: "bogus" }), { kcal: 620, protein: 38, carbs: 55, fat: 22, source: "manual" });
});

test("HelloFresh page: nutrition per serving, marked hellofresh", () => {
  const r = extractRecipe(hellofresh, "https://www.hellofresh.be/recipes/x")!;
  assert.deepEqual(r.nutrition, { kcal: 1230, protein: 43.9, carbs: 83.5, fat: 77.2, source: "hellofresh" });
});

test("HelloFresh recipe API object carries its nutrition array", () => {
  const raw: HfRecipe = {
    name: "Kip teriyaki",
    ingredients: [{ id: "a", name: "Kipfilet" }],
    yields: [{ yields: 2, ingredients: [{ id: "a", amount: 240, unit: "g" }] }],
    steps: [],
    nutrition: [
      { name: "Energie (kcal)", amount: 702, unit: "kcal" },
      { name: "Vetten", amount: 18, unit: "g" },
      { name: "Koolhydraten", amount: 88, unit: "g" },
      { name: "Eiwitten", amount: 45, unit: "g" },
    ],
  };
  assert.deepEqual(hfRecipeDraft(raw, null)!.nutrition, { kcal: 702, protein: 45, carbs: 88, fat: 18, source: "hellofresh" });
});

test("schema.org recipe nutrition is marked site", () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    "@type": "Recipe",
    name: "Pasta",
    recipeYield: "4",
    recipeIngredient: ["400 g pasta"],
    nutrition: { "@type": "NutritionInformation", calories: "480 calories", proteinContent: "18g", carbohydrateContent: "70g", fatContent: "12g" },
  })}</script>`;
  assert.deepEqual(recipeFromJsonLd(html, null)!.nutrition, { kcal: 480, protein: 18, carbs: 70, fat: 12, source: "site" });
  assert.equal(recipeFromJsonLd(html.replace(/"nutrition".*?\}/, '"x":1'), null)!.nutrition, null);
});
