// The HTTP API against an in-memory database, with a fake Anthropic Messages API (no real Claude calls).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";

let fakeAi: Server;
let app: Server;
let base = "";
const aiRequests: any[] = [];
let aiReply: Record<string, unknown> = {};

before(async () => {
  fakeAi = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    aiRequests.push(JSON.parse(raw));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5",
      content: [{ type: "text", text: JSON.stringify(aiReply) }],
      stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 },
    }));
  });
  await new Promise<void>((r) => fakeAi.listen(0, "127.0.0.1", r));
  process.env.ANTHROPIC_API_KEY = "test-key";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(fakeAi.address() as { port: number }).port}`;
  process.env.DATA_DIR = ":memory:";
  app = (await import("../src/server.ts")).server;
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
});

after(() => {
  app.close();
  fakeAi.close();
});

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

const recipe = (extra: Record<string, unknown> = {}) => ({
  title: "Kip curry",
  servings: 2,
  ingredients: [
    { quantity: 300, unit: "g", name: "Kipfilet" },
    { quantity: 2, unit: "", name: "Banana" },
  ],
  ...extra,
});

test("recipes round-trip per-serving nutrition through POST, GET, PUT and PATCH", async () => {
  const nutrition = { kcal: 620, protein: 38, carbs: 55, fat: 22, source: "site" };
  const created = await call("POST", "/api/recipes", recipe({ nutrition }));
  assert.equal(created.status, 201);
  assert.deepEqual(created.json.nutrition, nutrition);
  assert.deepEqual((await call("GET", `/api/recipes/${created.json.id}`)).json.nutrition, nutrition);
  assert.deepEqual((await call("GET", "/api/recipes")).json.find((r: any) => r.id === created.json.id).nutrition, nutrition);

  // PUT without the field keeps it; editing the numbers without a source makes it "manual".
  assert.deepEqual((await call("PUT", `/api/recipes/${created.json.id}`, recipe({ title: "Kip curry 2" }))).json.nutrition, nutrition);
  const edited = await call("PUT", `/api/recipes/${created.json.id}`, recipe({ nutrition: { kcal: "700", protein: 40, carbs: 60, fat: 25 } }));
  assert.deepEqual(edited.json.nutrition, { kcal: 700, protein: 40, carbs: 60, fat: 25, source: "manual" });

  const patched = await call("PATCH", `/api/recipes/${created.json.id}`, { nutrition: { kcal: 500, protein: 30, carbs: 50, fat: 20, source: "manual" } });
  assert.equal(patched.json.nutrition.kcal, 500);
  assert.equal((await call("PATCH", `/api/recipes/${created.json.id}`, { favorite: true })).json.nutrition.kcal, 500);
  assert.equal((await call("PATCH", `/api/recipes/${created.json.id}`, { nutrition: null })).json.nutrition, null);

  assert.equal((await call("POST", "/api/recipes", recipe({ nutrition: { kcal: 500 } }))).status, 400);
  assert.equal((await call("POST", "/api/recipes", recipe())).json.nutrition, null);
});

test("estimate route asks Claude for one serving and saves it as an estimate", async () => {
  const created = (await call("POST", "/api/recipes", recipe({ servings: 4 }))).json;
  aiReply = { kcal: 655.4, protein: 41.26, carbs: 58, fat: 21 };
  const res = await call("POST", `/api/recipes/${created.id}/nutrition/estimate`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.nutrition, { kcal: 655, protein: 41.3, carbs: 58, fat: 21, source: "estimate" });
  assert.equal(res.json.title, "Kip curry");
  assert.match(aiRequests.at(-1).messages[0].content[0].text, /Servings: 4[\s\S]*300 g Kipfilet/);
  assert.deepEqual((await call("GET", `/api/recipes/${created.id}`)).json.nutrition, res.json.nutrition);

  assert.equal((await call("POST", "/api/recipes/99999/nutrition/estimate")).status, 404);

  delete process.env.ANTHROPIC_API_KEY;
  try {
    const off = await call("POST", `/api/recipes/${created.id}/nutrition/estimate`);
    assert.equal(off.status, 503);
    assert.match(off.json.error, /ANTHROPIC_API_KEY/);
  } finally {
    process.env.ANTHROPIC_API_KEY = "test-key";
  }
});

test("plan entries carry the recipe's nutrition (or null)", async () => {
  const nutrition = { kcal: 610, protein: 35, carbs: 60, fat: 20, source: "hellofresh" };
  const withN = (await call("POST", "/api/recipes", recipe({ title: "HF", nutrition }))).json;
  const without = (await call("POST", "/api/recipes", recipe({ title: "Plain" }))).json;
  await call("POST", "/api/plan", { date: "2030-03-05", recipeId: withN.id, servings: 2 });
  await call("POST", "/api/plan", { date: "2030-03-06", recipeId: without.id, servings: 2 });
  await call("POST", "/api/plan", { date: "2030-03-07", note: "Eating out" });
  const plan = (await call("GET", "/api/plan?start=2030-03-04&days=7")).json;
  assert.deepEqual(plan.entries.map((e: any) => (e.recipe ? e.recipe.nutrition : "none")), [nutrition, null, "none"]);
  assert.deepEqual(Object.keys(plan.entries[0].recipe).sort(), ["id", "image", "nutrition", "servings", "title", "totalMinutes"]);
});

test("another app's lines: PUT replaces, GET returns them, they merge into the week's shopping list", async () => {
  const week = "2030-05-06"; // Monday
  const meal = (await call("POST", "/api/recipes", recipe({ title: "Smoothie" }))).json;
  await call("POST", "/api/plan", { date: "2030-05-08", recipeId: meal.id, servings: 2 });

  const body = {
    label: "Kettlebell Planner",
    items: [
      { name: "Rolled oats", quantity: 560, unit: "g" },
      { name: "Banana", quantity: 7, unit: "pc" },
      { name: "Kipfilet", quantity: 0.2, unit: "kg" },
      { name: "Milk", quantity: 1500, unit: "ml" },
      { name: "Bread", quantity: 4, unit: "slices" },
      { name: "Olive oil", quantity: null, unit: "ml" },
    ],
  };
  const put = await call("PUT", "/api/shopping/sources/kettlebell-planner?week=2030-05-09", body); // Thursday → Monday
  assert.equal(put.status, 200);
  assert.deepEqual(put.json, { week, count: 6 });

  const got = (await call("GET", "/api/shopping/sources/kettlebell-planner?week=2030-05-12")).json; // Sunday
  assert.equal(got.week, week);
  assert.equal(got.label, "Kettlebell Planner");
  assert.deepEqual(got.items[1], { name: "Banana", quantity: 7, unit: "pc" });

  const list = (await call("GET", `/api/shopping?week=${week}`)).json;
  const line = (name: string) => list.items.find((i: any) => i.name === name) ?? list.pantry.find((i: any) => i.name === name);
  assert.deepEqual(list.sources, [{ source: "kettlebell-planner", label: "Kettlebell Planner", count: 6 }]);
  assert.equal(line("Banana").amountText, "9"); // 2 from the recipe + 7 pc
  assert.deepEqual(line("Banana").recipes, ["Smoothie", "Kettlebell Planner"]);
  assert.deepEqual(line("Banana").sources, ["kettlebell-planner"]);
  assert.equal(line("Kipfilet").amountText, "500 g");
  assert.equal(line("Rolled oats").amountText, "560 g");
  assert.equal(line("Milk").amountText, "1½ l");
  assert.equal(line("Bread").amountText, "4 slices");
  assert.ok(list.pantry.some((i: any) => i.name === "Olive oil"), "pantry staples stay in the pantry section");
  assert.deepEqual(list.items.find((i: any) => i.name === "Kipfilet").sources, ["kettlebell-planner"]);

  // Tickable like any line.
  await call("PUT", "/api/shopping/check", { week, key: "rolled oats", checked: true });
  assert.equal((await call("GET", `/api/shopping?week=${week}`)).json.items.find((i: any) => i.name === "Rolled oats").checked, true);

  // PUT replaces all lines of the source; an empty list clears them.
  await call("PUT", `/api/shopping/sources/kettlebell-planner?week=${week}`, { label: "Kettlebell Planner", items: [{ name: "Banana", quantity: 3, unit: "pc" }] });
  let after = (await call("GET", `/api/shopping?week=${week}`)).json;
  assert.equal(after.items.find((i: any) => i.name === "Banana").amountText, "5");
  assert.equal(after.items.find((i: any) => i.name === "Rolled oats"), undefined);
  assert.equal((await call("PUT", `/api/shopping/sources/kettlebell-planner?week=${week}`, { label: "Kettlebell Planner", items: [] })).json.count, 0);
  after = (await call("GET", `/api/shopping?week=${week}`)).json;
  assert.deepEqual(after.sources, []);
  assert.deepEqual(after.items.find((i: any) => i.name === "Banana").sources, []);
  assert.deepEqual((await call("GET", `/api/shopping/sources/kettlebell-planner?week=${week}`)).json.items, []);

  // Unknown source: empty.
  assert.deepEqual((await call("GET", `/api/shopping/sources/other-app?week=${week}`)).json, { week, label: null, items: [] });
});

test("source lines are validated", async () => {
  const put = (source: string, body: unknown) => call("PUT", `/api/shopping/sources/${source}?week=2030-06-03`, body);
  const ok = { label: "Kettlebell Planner", items: [{ name: "Banana", quantity: 1, unit: "pc" }] };
  assert.equal((await put("Kettlebell", ok)).status, 400);
  assert.equal((await put("a".repeat(41), ok)).status, 400);
  assert.equal((await put("kettlebell-planner", { label: "x" })).status, 400);
  assert.equal((await put("kettlebell-planner", { items: [{ name: "x".repeat(121), quantity: 1, unit: "g" }] })).status, 400);
  assert.equal((await put("kettlebell-planner", { items: [{ name: "", quantity: 1, unit: "g" }] })).status, 400);
  assert.equal((await put("kettlebell-planner", { items: [{ name: "Oats", quantity: "lots", unit: "g" }] })).status, 400);
  assert.equal((await put("kettlebell-planner", { items: [{ name: "Oats", quantity: -1, unit: "g" }] })).status, 400);
  assert.equal((await put("kettlebell-planner", { items: Array.from({ length: 301 }, () => ({ name: "Oats", quantity: 1, unit: "g" })) })).status, 400);
  assert.equal((await put("kettlebell-planner", { items: Array.from({ length: 300 }, () => ({ name: "Oats", quantity: 1, unit: "g" })) })).status, 200);
  assert.equal((await put("kettlebell-planner", ok)).status, 200);
});
