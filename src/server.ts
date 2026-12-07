// HTTP server: JSON API under /api, recipe images under /images, the PWA from ./web.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, writeFile, mkdir, unlink, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, type RecipeInput, type Settings, type SourceItem } from "./db.ts";
import { formatIngredientsText, parseIngredientsText, type Ingredient } from "./ingredients.ts";
import { absoluteUrl, extractRecipe, fetchPage, hfRecipeDraft, pageText, readLimited, type RecipeDraft } from "./scrape.ts";
import { AiError, aiEnabled, estimateNutrition, recipeFromImages, recipeFromText, recipeFromUrl, type ImageInput } from "./ai.ts";
import { cleanNutrition, type Nutrition } from "./nutrition.ts";
import { BringError, bring, bringEnabled } from "./bring.ts";
import { AhError, ahEnabled } from "./ah.ts";
import { hermesEnabled } from "./hermes.ts";
import { basketProposal, searchForLine, sendBasket, type SendLine } from "./ahbasket.ts";
import { HelloFresh, HelloFreshError, autoPlan, type BoxMeal } from "./hellofresh.ts";
import { addDays, isDate, shoppingForWeek, today, weekStart } from "./planner.ts";
import { classify } from "./classify.ts";

const PORT = Number(process.env.PORT ?? 8080);
const DATA_DIR = process.env.DATA_DIR ?? "/data";
const WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));
const IMAGE_DIR = join(DATA_DIR, "images");
const MAX_BODY = 40 * 1024 * 1024;

export const store = new Store(DATA_DIR);

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// --- helpers ---

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "Request too large");
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(json);
}

const str = (v: unknown, max = 10_000): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const posInt = (v: unknown, fallback: number, max = 1000): number => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
};
const id = (v: string | undefined): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, "Invalid id");
  return n;
};

function cleanIngredients(v: unknown): Ingredient[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((i): i is Record<string, unknown> => Boolean(i) && typeof i === "object")
    .map((i) => {
      const q = i.quantity === null || i.quantity === undefined || i.quantity === "" ? null : Number(i.quantity);
      const ing: Ingredient = { quantity: q !== null && Number.isFinite(q) && q > 0 ? q : null, unit: str(i.unit, 20), name: str(i.name, 200) };
      if (str(i.note, 200)) ing.note = str(i.note, 200);
      if (i.pantry) ing.pantry = true;
      return ing;
    })
    .filter((i) => i.name);
}

/** `undefined` keeps the current value, null / "" clears it; anything else must be complete. Defaults to source "manual". */
function nutritionInput(v: unknown, existing: Nutrition | null = null): Nutrition | null {
  if (v === undefined) return existing;
  if (v === null || v === "") return null;
  const n = cleanNutrition(v);
  if (!n) throw new HttpError(400, "Invalid nutrition: kcal, protein, carbs and fat must be numbers ≥ 0");
  return n;
}

/** Accepts either structured fields or the editor's text fields (ingredientsText / stepsText). */
function recipeInput(body: Record<string, unknown>, existing?: RecipeInput): RecipeInput {
  const title = str(body.title, 300);
  if (!title) throw new HttpError(400, "Title is required");
  const ingredients =
    typeof body.ingredientsText === "string" ? parseIngredientsText(body.ingredientsText) : cleanIngredients(body.ingredients);
  const steps =
    typeof body.stepsText === "string"
      ? body.stepsText.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean)
      : Array.isArray(body.steps)
        ? body.steps.map((s) => str(s, 5000)).filter(Boolean)
        : [];
  const tags = (Array.isArray(body.tags) ? body.tags : typeof body.tags === "string" ? body.tags.split(",") : [])
    .map((t) => str(t, 40).toLowerCase())
    .filter(Boolean)
    .slice(0, 20);
  const image = body.image === undefined ? existing?.image ?? null : str(body.image, 2000) || null;
  if (image && !/^(https?:\/\/|\/images\/)/.test(image)) throw new HttpError(400, "Invalid image URL");
  const sourceUrl = str(body.sourceUrl, 2000) || null;
  return {
    title,
    description: str(body.description, 2000),
    servings: posInt(body.servings, 2, 50),
    totalMinutes: body.totalMinutes === null || body.totalMinutes === "" || body.totalMinutes === undefined ? null : posInt(body.totalMinutes, 0, 2000) || null,
    image,
    sourceUrl: sourceUrl && /^https?:\/\//.test(sourceUrl) ? sourceUrl : null,
    sourceType: ["url", "photo", "text", "manual"].includes(String(body.sourceType)) ? String(body.sourceType) : existing?.sourceType ?? "manual",
    tags,
    ingredients,
    steps,
    notes: str(body.notes, 5000),
    favorite: body.favorite === undefined ? existing?.favorite ?? false : Boolean(body.favorite),
    nutrition: nutritionInput(body.nutrition, existing?.nutrition),
  };
}

function withText<T extends { ingredients: Ingredient[]; steps: string[] }>(r: T) {
  return { ...r, ingredientsText: formatIngredientsText(r.ingredients), stepsText: r.steps.join("\n\n") };
}

// --- images ---

const IMAGE_TYPES: Record<string, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" };

async function saveImage(recipeId: number, data: Buffer, mediaType: string): Promise<string> {
  const ext = IMAGE_TYPES[mediaType];
  if (!ext) throw new HttpError(400, "Unsupported image type");
  await mkdir(IMAGE_DIR, { recursive: true });
  const name = `${recipeId}-${Date.now()}${ext}`;
  await writeFile(join(IMAGE_DIR, name), data);
  return `/images/${name}`;
}

async function removeLocalImage(image: string | null): Promise<void> {
  if (!image?.startsWith("/images/")) return;
  await unlink(join(IMAGE_DIR, image.slice("/images/".length).replace(/[\\/]/g, ""))).catch(() => {});
}

/** Copy a remote image (e.g. HelloFresh CDN) locally so recipes keep their picture. Best effort. */
async function localizeImage(recipeId: number, url: string): Promise<void> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    const type = (res.headers.get("content-type") ?? "").split(";")[0];
    if (!res.ok || !IMAGE_TYPES[type]) return;
    const buf = await readLimited(res, 8 * 1024 * 1024);
    const current = store.getRecipe(recipeId);
    if (current?.image !== url) return;
    store.setRecipeImage(recipeId, await saveImage(recipeId, buf, type));
  } catch (err) {
    console.warn(`could not download image for recipe ${recipeId}:`, (err as Error).message);
  }
}

function parseImages(v: unknown): ImageInput[] {
  if (!Array.isArray(v) || v.length === 0) throw new HttpError(400, "No images provided");
  if (v.length > 8) throw new HttpError(400, "At most 8 photos per recipe");
  return v.map((img) => {
    const o = img as Record<string, unknown>;
    let data = str(o?.data, MAX_BODY);
    let mediaType = str(o?.mediaType, 40);
    const dataUrl = data.match(/^data:(image\/[a-z]+);base64,(.*)$/s);
    if (dataUrl) [, mediaType, data] = dataUrl;
    if (!IMAGE_TYPES[mediaType]) throw new HttpError(400, `Unsupported image type ${mediaType || "(none)"}`);
    if (!data) throw new HttpError(400, "Empty image");
    return { data, mediaType: mediaType as ImageInput["mediaType"] };
  });
}

// --- import ---

function extractUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s<>"']+/);
  return m ? m[0].replace(/[.,;)]+$/, "") : null;
}

async function importFromUrl(url: string): Promise<RecipeDraft & { method: string }> {
  let html: string;
  try {
    html = await fetchPage(url);
  } catch (err) {
    if (aiEnabled()) return { ...(await recipeFromUrl(url)), method: "ai-fetch" };
    throw new HttpError(502, `${(err as Error).message}. The site may block automatic downloads; try the Text or Photos import.`);
  }
  const structured = extractRecipe(html, url);
  if (structured && structured.ingredients.length > 0) return { ...structured, method: "structured" };
  if (!aiEnabled()) {
    if (structured) return { ...structured, method: "structured" };
    throw new HttpError(422, "No recipe data found on that page (AI fallback is not configured).");
  }
  const draft = await recipeFromText(pageText(html), url);
  return { ...draft, image: draft.image ?? structured?.image ?? ogImage(html, url), nutrition: structured?.nutrition ?? draft.nutrition, method: "ai" };
}

function ogImage(html: string, pageUrl: string): string | null {
  const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
  return m ? absoluteUrl(m[1], pageUrl) : null;
}

// --- routes ---

type Handler = (req: IncomingMessage, res: ServerResponse, params: string[], url: URL) => Promise<void>;
const routes: { method: string; pattern: RegExp; handler: Handler }[] = [];
const route = (method: string, path: string, handler: Handler) =>
  routes.push({ method, pattern: new RegExp(`^${path.replace(/:\w+/g, "([^/]+)")}$`), handler });

route("GET", "/api/status", async (_req, res) => {
  send(res, 200, { ai: aiEnabled(), bring: bringEnabled(), ah: ahEnabled(store), hermes: hermesEnabled(), hellofresh: hellofresh.connected(), today: today() });
});

route("GET", "/api/recipes", async (_req, res) => {
  const history = store.recipeHistory(today());
  send(
    res,
    200,
    store.listRecipes().map(({ ingredients, steps, ...r }) => ({
      ...r,
      ...classify({ ...r, ingredients, steps }),
      ingredientCount: ingredients.length,
      ingredientNames: ingredients.map((i) => i.name).join(", "),
      planned: history.get(r.id) ?? null,
    })),
  );
});

route("GET", "/api/recipes/:id", async (_req, res, [rid]) => {
  const recipe = store.getRecipe(id(rid));
  if (!recipe) throw new HttpError(404, "Recipe not found");
  send(res, 200, { ...withText(recipe), ...classify(recipe), planned: store.recipeHistory(today()).get(recipe.id) ?? null });
});

route("POST", "/api/recipes", async (req, res) => {
  const body = await readJson(req);
  const recipe = store.createRecipe(recipeInput(body));
  if (recipe.image?.startsWith("http")) void localizeImage(recipe.id, recipe.image);
  send(res, 201, withText(recipe));
});

route("PUT", "/api/recipes/:id", async (req, res, [rid]) => {
  const existing = store.getRecipe(id(rid));
  if (!existing) throw new HttpError(404, "Recipe not found");
  const input = recipeInput(await readJson(req), existing);
  const recipe = store.updateRecipe(existing.id, input)!;
  if (existing.image !== recipe.image) await removeLocalImage(existing.image);
  if (recipe.image?.startsWith("http")) void localizeImage(recipe.id, recipe.image);
  send(res, 200, withText(recipe));
});

route("PATCH", "/api/recipes/:id", async (req, res, [rid]) => {
  const existing = store.getRecipe(id(rid));
  if (!existing) throw new HttpError(404, "Recipe not found");
  const body = await readJson(req);
  const recipe = store.updateRecipe(existing.id, {
    ...existing,
    favorite: body.favorite === undefined ? existing.favorite : Boolean(body.favorite),
    nutrition: nutritionInput(body.nutrition, existing.nutrition),
  })!;
  send(res, 200, withText(recipe));
});

route("DELETE", "/api/recipes/:id", async (_req, res, [rid]) => {
  const existing = store.getRecipe(id(rid));
  if (existing) {
    store.deleteRecipe(existing.id);
    await removeLocalImage(existing.image);
  }
  send(res, 200, { ok: true });
});

route("POST", "/api/recipes/:id/image", async (req, res, [rid]) => {
  const existing = store.getRecipe(id(rid));
  if (!existing) throw new HttpError(404, "Recipe not found");
  const [img] = parseImages([(await readJson(req))]);
  const image = await saveImage(existing.id, Buffer.from(img.data, "base64"), img.mediaType);
  store.setRecipeImage(existing.id, image);
  await removeLocalImage(existing.image);
  send(res, 200, { image });
});

// Nutrition: Claude's per-serving estimate for recipes that came without one.

route("POST", "/api/recipes/:id/nutrition/estimate", async (_req, res, [rid]) => {
  const existing = store.getRecipe(id(rid));
  if (!existing) throw new HttpError(404, "Recipe not found");
  store.setRecipeNutrition(existing.id, await estimateNutrition(existing));
  send(res, 200, withText(store.getRecipe(existing.id)!));
});

/** One-shot "estimate missing nutrition": runs in the background, one recipe at a time, skipping failures. */
const backfill = { running: false, done: 0, failed: 0, total: 0 };
const missingNutrition = () => store.listRecipes().filter((r) => !r.nutrition);

async function runBackfill(): Promise<void> {
  const todo = missingNutrition();
  Object.assign(backfill, { running: true, done: 0, failed: 0, total: todo.length });
  try {
    for (const r of todo) {
      const current = store.getRecipe(r.id);
      if (!current || current.nutrition) continue;
      try {
        store.setRecipeNutrition(current.id, await estimateNutrition(current));
        backfill.done++;
      } catch (err) {
        backfill.failed++;
        console.warn(`nutrition estimate for recipe ${current.id}: ${(err as Error).message}`);
      }
    }
  } finally {
    backfill.running = false;
  }
}

route("GET", "/api/nutrition/backfill", async (_req, res) => {
  send(res, 200, { ...backfill, missing: missingNutrition().length });
});

route("POST", "/api/nutrition/backfill", async (_req, res) => {
  if (!aiEnabled()) throw new HttpError(503, "AI is not configured (set ANTHROPIC_API_KEY).");
  if (!backfill.running) void runBackfill();
  send(res, 202, { ...backfill, missing: missingNutrition().length });
});

route("POST", "/api/import/url", async (req, res) => {
  const body = await readJson(req);
  const url = extractUrl(str(body.url, 2000));
  if (!url) throw new HttpError(400, "No URL found");
  send(res, 200, withText({ ...(await importFromUrl(url)), sourceType: "url" }));
});

route("POST", "/api/import/photos", async (req, res) => {
  const images = parseImages((await readJson(req)).images);
  send(res, 200, withText({ ...(await recipeFromImages(images)), sourceType: "photo" }));
});

route("POST", "/api/import/text", async (req, res) => {
  const text = str((await readJson(req)).text, 60_000);
  if (!text) throw new HttpError(400, "No text provided");
  const url = /^\s*https?:\/\/\S+\s*$/.test(text) ? extractUrl(text) : null;
  if (url) return send(res, 200, withText({ ...(await importFromUrl(url)), sourceType: "url" }));
  send(res, 200, withText({ ...(await recipeFromText(text)), sourceType: "text" }));
});

// Plan

route("GET", "/api/plan", async (_req, res, _p, url) => {
  const start = url.searchParams.get("start");
  const from = weekStart(isDate(start) ? start : today());
  const days = posInt(url.searchParams.get("days"), 7, 42);
  const to = addDays(from, days - 1);
  const entries = store.listPlan(from, to).map((e) => {
    const r = e.recipeId ? store.getRecipe(e.recipeId) : null;
    return {
      ...e,
      recipe: r ? { id: r.id, title: r.title, image: r.image, totalMinutes: r.totalMinutes, servings: r.servings, nutrition: r.nutrition } : null,
    };
  });
  send(res, 200, { from, to, today: today(), entries });
});

function planInput(body: Record<string, unknown>, existing?: { date: string; recipeId: number | null; note: string; servings: number }) {
  const date = body.date === undefined ? existing?.date : body.date;
  if (!isDate(date)) throw new HttpError(400, "Invalid date");
  const recipeId = body.recipeId === undefined ? existing?.recipeId ?? null : body.recipeId === null ? null : Number(body.recipeId);
  if (recipeId !== null && !store.getRecipe(recipeId)) throw new HttpError(400, "Unknown recipe");
  const note = body.note === undefined ? existing?.note ?? "" : str(body.note, 300);
  if (recipeId === null && !note) throw new HttpError(400, "A plan entry needs a recipe or a note");
  const servings = posInt(body.servings, existing?.servings ?? store.getSettings().defaultServings, 50);
  return { date, recipeId, note, servings };
}

route("POST", "/api/plan", async (req, res) => {
  send(res, 201, store.addPlanEntry(planInput(await readJson(req))));
});

route("PUT", "/api/plan/:id", async (req, res, [pid]) => {
  const existing = store.getPlanEntry(id(pid));
  if (!existing) throw new HttpError(404, "Plan entry not found");
  send(res, 200, store.updatePlanEntry(existing.id, planInput(await readJson(req), existing)));
});

route("DELETE", "/api/plan/:id", async (_req, res, [pid]) => {
  store.deletePlanEntry(id(pid));
  send(res, 200, { ok: true });
});

// Shopping

function weekParam(v: unknown): string {
  return weekStart(isDate(v) ? v : today());
}

route("GET", "/api/shopping", async (_req, res, _p, url) => {
  send(res, 200, shoppingForWeek(store, weekParam(url.searchParams.get("week"))));
});

route("PUT", "/api/shopping/check", async (req, res) => {
  const body = await readJson(req);
  const key = str(body.key, 300);
  if (!key) throw new HttpError(400, "Missing key");
  store.setShoppingCheck(weekParam(body.week), key, Boolean(body.checked));
  send(res, 200, { ok: true });
});

route("POST", "/api/shopping/extras", async (req, res) => {
  const body = await readJson(req);
  const text = str(body.text, 200);
  if (!text) throw new HttpError(400, "Empty item");
  store.addExtra(weekParam(body.week), text);
  send(res, 201, { ok: true });
});

route("PUT", "/api/shopping/extras/:id", async (req, res, [eid]) => {
  store.setExtraChecked(id(eid), Boolean((await readJson(req)).checked));
  send(res, 200, { ok: true });
});

route("DELETE", "/api/shopping/extras/:id", async (_req, res, [eid]) => {
  store.deleteExtra(id(eid));
  send(res, 200, { ok: true });
});

// Lines other apps put on a week's list (Kettlebell Planner: its meal-plan ingredients). PUT replaces the source's lines.

const SOURCE_RE = /^[a-z0-9-]{1,40}$/;
const MAX_SOURCE_ITEMS = 300;

function sourceParam(v: string): string {
  if (!SOURCE_RE.test(v)) throw new HttpError(400, "Source must be 1–40 characters a-z, 0-9 or -");
  return v;
}

function sourceItems(v: unknown): SourceItem[] {
  if (!Array.isArray(v)) throw new HttpError(400, "items must be a list");
  if (v.length > MAX_SOURCE_ITEMS) throw new HttpError(400, `At most ${MAX_SOURCE_ITEMS} items`);
  return v.map((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, `items[${i}] must be an object`);
    const o = raw as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    if (!name || name.length > 120) throw new HttpError(400, `items[${i}].name must be 1–120 characters`);
    let quantity: number | null = null;
    if (o.quantity !== null && o.quantity !== undefined) {
      if (typeof o.quantity !== "number" || !Number.isFinite(o.quantity) || o.quantity < 0 || o.quantity > 1_000_000) {
        throw new HttpError(400, `items[${i}].quantity must be a number ≥ 0 or null`);
      }
      quantity = o.quantity > 0 ? o.quantity : null;
    }
    if (o.unit !== null && o.unit !== undefined && (typeof o.unit !== "string" || o.unit.length > 20)) {
      throw new HttpError(400, `items[${i}].unit must be a short text`);
    }
    return { name, quantity, unit: typeof o.unit === "string" ? o.unit.trim() : "" };
  });
}

route("GET", "/api/shopping/sources/:source", async (_req, res, [source], url) => {
  const week = weekParam(url.searchParams.get("week"));
  const list = store.getShoppingSource(week, sourceParam(source));
  send(res, 200, { week, label: list?.label ?? null, items: list?.items ?? [] });
});

route("PUT", "/api/shopping/sources/:source", async (req, res, [source], url) => {
  const slug = sourceParam(source);
  const week = weekParam(url.searchParams.get("week"));
  const body = await readJson(req);
  if (body.label !== undefined && typeof body.label !== "string") throw new HttpError(400, "label must be text");
  const label = str(body.label, 60) || store.getShoppingSource(week, slug)?.label || slug;
  const items = sourceItems(body.items);
  store.setShoppingSource(week, slug, label, items);
  send(res, 200, { week, count: items.length });
});

/** Unticked shopping list items and extras of a week, as name + amount. */
function openItems(week: string): { name: string; spec: string }[] {
  const view = shoppingForWeek(store, week);
  const items = view.items.filter((i) => !i.checked).map((i) => ({ name: i.name, spec: i.amountText }));
  items.push(...view.extras.filter((e) => !e.checked).map((e) => ({ name: e.text, spec: "" })));
  return items;
}

route("POST", "/api/shopping/bring", async (req, res) => {
  const body = await readJson(req);
  const settings = store.getSettings();
  if (!settings.bringListUuid) throw new HttpError(400, "Pick a Bring! list in Settings first");
  const items = openItems(weekParam(body.week));
  await bring().addItems(settings.bringListUuid, items);
  send(res, 200, { sent: items.length, list: settings.bringListName });
});

route("GET", "/api/ah/basket", async (_req, res, _p, url) => {
  send(res, 200, { week: weekParam(url.searchParams.get("week")), lines: await basketProposal(store, weekParam(url.searchParams.get("week"))) });
});

route("GET", "/api/ah/search", async (_req, res, _p, url) => {
  const q = str(url.searchParams.get("q"), 100);
  if (!q) throw new HttpError(400, "Search for something");
  send(res, 200, await searchForLine(store, weekParam(url.searchParams.get("week")), str(url.searchParams.get("key"), 200), q));
});

route("POST", "/api/ah/basket", async (req, res) => {
  const body = await readJson(req);
  if (!Array.isArray(body.lines)) throw new HttpError(400, "lines must be a list");
  const lines: SendLine[] = body.lines.slice(0, 200).map((l: any) => {
    const p = l?.product ?? {};
    if (!Number.isInteger(p.id) || typeof p.title !== "string") throw new HttpError(400, "Invalid product");
    return {
      key: str(l.key, 200),
      quantity: Math.max(0, Math.min(99, Math.floor(Number(l.quantity) || 0))),
      product: {
        id: p.id,
        title: str(p.title, 200),
        unitSize: str(p.unitSize ?? "", 50),
        price: typeof p.price === "number" ? p.price : null,
        image: typeof p.image === "string" && p.image.startsWith("https://") ? p.image.slice(0, 500) : null,
        bonus: typeof p.bonus === "string" ? str(p.bonus, 100) : null,
        previouslyBought: Boolean(p.previouslyBought),
        orderable: p.orderable !== false,
      },
    };
  });
  send(res, 200, await sendBasket(store, lines.filter((l) => l.key)));
});

route("GET", "/api/bring/lists", async (_req, res) => {
  send(res, 200, await bring().lists());
});

// HelloFresh: which meals are in the box; they're imported into the recipe library (tag "hellofresh")

const hellofresh = new HelloFresh(store);

/** A box meal's recipe in the library: same HelloFresh recipe id in the source URL, else same title with the tag. */
function libraryMatch(meal: BoxMeal): number | null {
  const recipes = store.listRecipes();
  const byId = meal.hfId && recipes.find((r) => r.sourceUrl?.includes(meal.hfId));
  if (byId) return byId.id;
  const title = meal.name.trim().toLowerCase();
  return recipes.find((r) => r.tags.includes("hellofresh") && r.title.trim().toLowerCase() === title)?.id ?? null;
}

async function importBoxMeal(meal: BoxMeal): Promise<number> {
  // The menu only carries a recipe id; the recipe API returns the object the recipe page embeds.
  const raw = await hellofresh.recipe(meal.hfId);
  const draft = hfRecipeDraft(raw, HelloFresh.pageUrl(raw), store.getSettings().defaultServings);
  if (!draft) throw new HttpError(422, `HelloFresh returned no ingredients for ${meal.name}`);
  const recipe = store.createRecipe(
    recipeInput({ ...draft, title: draft.title || meal.name, image: draft.image ?? meal.image, sourceType: "url", tags: [...draft.tags, "hellofresh"] }),
  );
  if (recipe.image?.startsWith("http")) void localizeImage(recipe.id, recipe.image);
  return recipe.id;
}

/** Imports every box meal that isn't in the library yet; returns the box with library ids and planned dates. */
async function syncBox(importMissing: boolean) {
  const box = await hellofresh.box();
  const meals = [];
  for (const meal of box.meals) {
    let recipeId = libraryMatch(meal);
    let error: string | null = null;
    if (!recipeId && importMissing) {
      try {
        recipeId = await importBoxMeal(meal);
      } catch (err) {
        error = (err as Error).message;
        console.warn(`hellofresh import ${meal.name}: ${error}`);
      }
    }
    meals.push({ ...meal, recipeId, error });
  }
  if (importMissing) planBox(box.deliveries, meals);
  const history = store.recipeHistory(today());
  return {
    weeks: box.weeks,
    deliveries: box.deliveries,
    meals: meals.map((m) => ({ ...m, planned: m.recipeId ? history.get(m.recipeId) ?? null : null })),
  };
}

/** Box meals that were never auto-planned and aren't planned yet go on free days from the delivery day on. */
function planBox(deliveries: Record<string, string | null>, meals: (BoxMeal & { recipeId: number | null })[]) {
  const t = today();
  const history = store.recipeHistory(t);
  const candidates = meals
    .filter((m) => m.recipeId && !store.wasAutoPlanned(`${m.week}:${m.hfId}`))
    .filter((m) => !history.get(m.recipeId!)?.next)
    .map((m) => ({ key: `${m.week}:${m.hfId}`, recipeId: m.recipeId!, week: m.week, proteins: classify(store.getRecipe(m.recipeId!)!).proteins }));
  if (!candidates.length) return;
  const taken = new Set(store.listPlan(t, addDays(t, 21)).map((e) => e.date));
  const servings = store.getSettings().defaultServings;
  for (const p of autoPlan(candidates, deliveries, taken, t)) {
    store.addPlanEntry({ date: p.date, recipeId: p.recipeId, note: "", servings, box: true });
    store.markAutoPlanned(p.key);
    console.log(`hellofresh: planned recipe ${p.recipeId} on ${p.date}`);
  }
}

route("GET", "/api/hellofresh", async (_req, res) => {
  send(res, 200, { connected: hellofresh.connected(), email: hellofresh.email() });
});

route("POST", "/api/hellofresh/login", async (req, res) => {
  const email = str((await readJson(req)).email, 200);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "Enter the e-mail address of your HelloFresh account");
  await hellofresh.startLogin(email);
  send(res, 200, { ok: true });
});

route("POST", "/api/hellofresh/finish", async (req, res) => {
  await hellofresh.finishLogin(str((await readJson(req)).link, 4000));
  void syncBox(true).catch((err) => console.warn(`hellofresh sync: ${(err as Error).message}`));
  send(res, 200, { connected: true, email: hellofresh.email() });
});

route("DELETE", "/api/hellofresh", async (_req, res) => {
  hellofresh.logout();
  send(res, 200, { ok: true });
});

route("GET", "/api/hellofresh/box", async (_req, res) => {
  send(res, 200, await syncBox(false));
});

route("POST", "/api/hellofresh/sync", async (_req, res) => {
  send(res, 200, await syncBox(true));
});

// Settings

route("GET", "/api/settings", async (_req, res) => {
  send(res, 200, store.getSettings());
});

route("PUT", "/api/settings", async (req, res) => {
  const body = await readJson(req);
  const patch: Partial<Settings> = {};
  if (body.defaultServings !== undefined) patch.defaultServings = posInt(body.defaultServings, 2, 50);
  if (body.pantryStaples !== undefined) {
    const list = Array.isArray(body.pantryStaples) ? body.pantryStaples : String(body.pantryStaples).split(/[\n,]/);
    patch.pantryStaples = list.map((s) => str(s, 100)).filter(Boolean);
  }
  if (body.bringListUuid !== undefined) {
    patch.bringListUuid = str(body.bringListUuid, 100) || null;
    patch.bringListName = str(body.bringListName, 200) || null;
  }
  send(res, 200, store.updateSettings(patch));
});

// --- static files ---

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
};

async function serveFile(res: ServerResponse, root: string, relPath: string, cache: string): Promise<boolean> {
  const path = normalize(join(root, relPath));
  if (!path.startsWith(root)) return false;
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    const data = await readFile(path);
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[extname(path)] ?? "application/octet-stream",
      "Cache-Control": cache,
      "Content-Length": data.length,
    });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const method = req.method ?? "GET";

  if (url.pathname.startsWith("/api/")) {
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = url.pathname.match(r.pattern);
      if (m) return r.handler(req, res, m.slice(1).map(decodeURIComponent), url);
    }
    throw new HttpError(404, "Not found");
  }

  if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed");

  // PWA share target: sharing a recipe link from the phone opens the importer.
  if (url.pathname === "/share") {
    const shared = [url.searchParams.get("url"), url.searchParams.get("text"), url.searchParams.get("title")].filter(Boolean).join(" ");
    const target = extractUrl(shared);
    res.writeHead(302, { Location: target ? `/#/import?url=${encodeURIComponent(target)}` : "/#/import" });
    return void res.end();
  }

  if (url.pathname.startsWith("/images/")) {
    const name = url.pathname.slice("/images/".length);
    if (await serveFile(res, IMAGE_DIR + "/", name, "public, max-age=31536000, immutable")) return;
    throw new HttpError(404, "Not found");
  }

  const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const cache = /\.(png|svg|ico)$/.test(rel) ? "public, max-age=86400" : "no-cache";
  if (await serveFile(res, WEB_DIR, rel, cache)) return;
  if (!extname(rel) && (await serveFile(res, WEB_DIR, "index.html", "no-cache"))) return;
  throw new HttpError(404, "Not found");
}

export const server = createServer((req, res) => {
  handle(req, res).catch((err: unknown) => {
    const status = err instanceof HttpError || err instanceof AiError || err instanceof BringError || err instanceof AhError || err instanceof HelloFreshError ? err.status : 500;
    if (status === 500) console.error(`${req.method} ${req.url}:`, err);
    else if (status >= 500) console.warn(`${req.method} ${req.url}: ${(err as Error).message}`);
    if (!res.headersSent) send(res, status, { error: status === 500 ? "Internal server error" : (err as Error).message });
    else res.end();
  });
});

server.requestTimeout = 5 * 60_000; // photo imports can take a while

// Tests import this module (DATA_DIR=":memory:") and listen on their own port.
const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) start();

function start() {
  // New HelloFresh boxes land in the recipe library without anyone opening the app.
  const HF_SYNC_MS = 6 * 3600_000;
  setInterval(() => {
    if (!hellofresh.connected()) return;
    syncBox(true)
      .then((b) => console.log(`hellofresh sync: ${b.meals.length} meals in ${b.weeks.join(", ")}`))
      .catch((err) => console.warn(`hellofresh sync: ${(err as Error).message}`));
  }, HF_SYNC_MS).unref();
  setTimeout(() => {
    if (hellofresh.connected()) syncBox(true).catch((err) => console.warn(`hellofresh sync: ${(err as Error).message}`));
  }, 60_000).unref();
  server.listen(PORT, () => {
    console.log(`food-planner listening on :${PORT} (data: ${DATA_DIR}, ai: ${aiEnabled()}, bring: ${bringEnabled()}, ah: ${ahEnabled(store)})`);
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      server.close();
      store.db.close();
      process.exit(0);
    });
  }
}
