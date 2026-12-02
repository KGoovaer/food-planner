import { test } from "node:test";
import assert from "node:assert/strict";
import { packsNeeded, parsePackSize, suggestProduct, type AhProduct } from "../src/ahmatch.ts";
import { parsePicks } from "../src/hermes.ts";

test("parsePackSize reads AH's sales unit sizes", () => {
  assert.deepEqual(parsePackSize("150 g"), { quantity: 150, unit: "g" });
  assert.deepEqual(parsePackSize("ca. 360 g"), { quantity: 360, unit: "g" });
  assert.deepEqual(parsePackSize("1 kg"), { quantity: 1000, unit: "g" });
  assert.deepEqual(parsePackSize("2 x 125 g"), { quantity: 250, unit: "g" });
  assert.deepEqual(parsePackSize("6 x 0,33 l"), { quantity: 1980, unit: "ml" });
  assert.deepEqual(parsePackSize("75 cl"), { quantity: 750, unit: "ml" });
  assert.deepEqual(parsePackSize("3 stuks"), { quantity: 3, unit: "piece" });
  assert.deepEqual(parsePackSize("per stuk"), { quantity: 1, unit: "piece" });
  assert.equal(parsePackSize("per bos"), null);
  assert.equal(parsePackSize(""), null);
});

test("packsNeeded rounds up, with a little slack, and falls back to 1", () => {
  assert.equal(packsNeeded([{ quantity: 600, unit: "g" }], "150 g"), 4);
  assert.equal(packsNeeded([{ quantity: 610, unit: "g" }], "600 g"), 1);
  assert.equal(packsNeeded([{ quantity: 700, unit: "g" }], "600 g"), 2);
  assert.equal(packsNeeded([{ quantity: 300, unit: "g" }], "1 kg"), 1);
  assert.equal(packsNeeded([{ quantity: 500, unit: "ml" }], "250 g"), 2); // ml ≈ g
  assert.equal(packsNeeded([{ quantity: 4, unit: "" }], "3 stuks"), 2);
  assert.equal(packsNeeded([{ quantity: 2, unit: "piece" }], "per stuk"), 2);
  assert.equal(packsNeeded([{ quantity: 2, unit: "" }], "1 kg"), 1); // 2 onions vs a 1 kg bag
  assert.equal(packsNeeded([{ quantity: 2, unit: "tbsp" }], "500 ml"), 1);
  assert.equal(packsNeeded([], "per bos"), 1);
});

const p = (id: number, title: string, extra: Partial<AhProduct> = {}): AhProduct => ({
  id, title, unitSize: "1 st", price: 1, image: null, bonus: null, previouslyBought: false, orderable: true, ...extra,
});

test("suggestProduct skips substitutes and prefers what was bought before", () => {
  const kip = [p(1, "Vivera Plantaardige chicken tenders"), p(2, "AH Scharrel kipfilet naturel"), p(3, "Plukon kipfilet")];
  assert.equal(suggestProduct("kipfilet", kip)?.id, 2);
  assert.equal(suggestProduct("kipfilet", [kip[0], kip[1], { ...kip[2], previouslyBought: true }])?.id, 3);
  assert.equal(suggestProduct("rode ui", [p(1, "AH Uien", { previouslyBought: true }), p(2, "AH Rode uien")])?.id, 2);
  assert.equal(suggestProduct("vegan kipstukjes", [p(1, "Vivera Plantaardige kipstukjes"), p(2, "AH Kipstukjes")])?.id, 1);
  assert.equal(suggestProduct("kipfilet", [p(1, "AH kipfilet", { orderable: false })]), null);
  assert.equal(suggestProduct("kipfilet", []), null);
});

test("parsePicks reads Hermes' JSON, also inside a code fence", () => {
  const picks = parsePicks('Here you go:\n```json\n{"picks":[{"key":"kipfilet","productId":543332},{"key":"zout","productId":null},{"productId":1}]}\n```');
  assert.deepEqual([...picks], [["kipfilet", 543332], ["zout", null]]);
  assert.throws(() => parsePicks("no idea"));
});
