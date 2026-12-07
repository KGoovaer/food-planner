// SQLite persistence (node:sqlite). Ingredients, steps and tags are stored as JSON columns on the recipe.

import { DatabaseSync } from "node:sqlite";
import type { AhProduct } from "./ahmatch.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Ingredient } from "./ingredients.ts";
import type { Nutrition } from "./nutrition.ts";

export interface Recipe {
  id: number;
  title: string;
  description: string;
  servings: number;
  totalMinutes: number | null;
  image: string | null;
  sourceUrl: string | null;
  sourceType: string;
  tags: string[];
  ingredients: Ingredient[];
  steps: string[];
  notes: string;
  favorite: boolean;
  nutrition: Nutrition | null; // per serving
  createdAt: string;
  updatedAt: string;
}

export type RecipeInput = Omit<Recipe, "id" | "createdAt" | "updatedAt" | "nutrition"> & { nutrition?: Nutrition | null };

export interface PlanEntry {
  id: number;
  date: string; // YYYY-MM-DD
  recipeId: number | null;
  note: string;
  servings: number;
  box?: boolean; // HelloFresh box meal: its delivered ingredients stay off the shopping list
}

export interface ShoppingExtra {
  id: number;
  week: string;
  text: string;
  checked: boolean;
}

/** A line another app (e.g. Kettlebell Planner) puts on a week's shopping list. */
export interface SourceItem {
  name: string;
  quantity: number | null;
  unit: string;
}

export interface ShoppingSourceList {
  source: string; // slug
  label: string;
  items: SourceItem[];
}

export interface Settings {
  defaultServings: number;
  pantryStaples: string[];
  bringListUuid: string | null;
  bringListName: string | null;
}

const DEFAULT_SETTINGS: Settings = {
  defaultServings: 2,
  pantryStaples: ["zout", "peper", "peper en zout", "olijfolie", "zonnebloemolie", "water", "salt", "pepper", "olive oil"],
  bringListUuid: null,
  bringListName: null,
};

type Row = Record<string, unknown>;

export class Store {
  readonly db: DatabaseSync;

  constructor(dataDir: string) {
    if (dataDir !== ":memory:") mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(dataDir === ":memory:" ? ":memory:" : join(dataDir, "food.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS recipes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        servings INTEGER NOT NULL DEFAULT 2,
        total_minutes INTEGER,
        image TEXT,
        source_url TEXT,
        source_type TEXT NOT NULL DEFAULT 'manual',
        tags TEXT NOT NULL DEFAULT '[]',
        ingredients TEXT NOT NULL DEFAULT '[]',
        steps TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        favorite INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS plan (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        recipe_id INTEGER REFERENCES recipes(id) ON DELETE CASCADE,
        note TEXT NOT NULL DEFAULT '',
        servings INTEGER NOT NULL DEFAULT 2
      );
      CREATE INDEX IF NOT EXISTS plan_date ON plan(date);
      CREATE TABLE IF NOT EXISTS shopping_checks (
        week TEXT NOT NULL,
        key TEXT NOT NULL,
        checked INTEGER NOT NULL,
        PRIMARY KEY (week, key)
      );
      CREATE TABLE IF NOT EXISTS shopping_extras (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        week TEXT NOT NULL,
        text TEXT NOT NULL,
        checked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ah_choices (
        key TEXT PRIMARY KEY,
        product TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS hellofresh_planned (
        key TEXT PRIMARY KEY,
        at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS shopping_sources (
        week TEXT NOT NULL,
        source TEXT NOT NULL,
        label TEXT NOT NULL,
        items TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (week, source)
      );
      CREATE TABLE IF NOT EXISTS secrets (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const planCols = this.db.prepare("PRAGMA table_info(plan)").all().map((c) => String(c.name));
    if (!planCols.includes("box")) {
      this.db.exec("ALTER TABLE plan ADD COLUMN box INTEGER NOT NULL DEFAULT 0");
      // Box meals auto-planned before this column existed (hellofresh_planned keys are week:recipe id).
      this.db.exec(`UPDATE plan SET box = 1 WHERE EXISTS (
        SELECT 1 FROM hellofresh_planned h JOIN recipes r ON r.source_url LIKE '%' || substr(h.key, instr(h.key, ':') + 1)
        WHERE r.id = plan.recipe_id)`);
    }
    const recipeCols = this.db.prepare("PRAGMA table_info(recipes)").all().map((c) => String(c.name));
    if (!recipeCols.includes("nutrition")) this.db.exec("ALTER TABLE recipes ADD COLUMN nutrition TEXT"); // JSON, per serving
  }

  // --- recipes ---

  private toRecipe(r: Row): Recipe {
    return {
      id: Number(r.id),
      title: String(r.title),
      description: String(r.description),
      servings: Number(r.servings),
      totalMinutes: r.total_minutes === null ? null : Number(r.total_minutes),
      image: (r.image as string | null) ?? null,
      sourceUrl: (r.source_url as string | null) ?? null,
      sourceType: String(r.source_type),
      tags: JSON.parse(String(r.tags)),
      ingredients: JSON.parse(String(r.ingredients)),
      steps: JSON.parse(String(r.steps)),
      notes: String(r.notes),
      favorite: Boolean(r.favorite),
      nutrition: r.nutrition ? JSON.parse(String(r.nutrition)) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listRecipes(): Recipe[] {
    return this.db.prepare("SELECT * FROM recipes ORDER BY favorite DESC, title COLLATE NOCASE").all().map((r) => this.toRecipe(r));
  }

  getRecipe(id: number): Recipe | null {
    const r = this.db.prepare("SELECT * FROM recipes WHERE id = ?").get(id);
    return r ? this.toRecipe(r) : null;
  }

  createRecipe(input: RecipeInput): Recipe {
    const res = this.db
      .prepare(
        `INSERT INTO recipes (title, description, servings, total_minutes, image, source_url, source_type, tags, ingredients, steps, notes, favorite, nutrition)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...this.recipeValues(input));
    return this.getRecipe(Number(res.lastInsertRowid))!;
  }

  updateRecipe(id: number, input: RecipeInput): Recipe | null {
    this.db
      .prepare(
        `UPDATE recipes SET title = ?, description = ?, servings = ?, total_minutes = ?, image = ?, source_url = ?, source_type = ?,
           tags = ?, ingredients = ?, steps = ?, notes = ?, favorite = ?, nutrition = ?, updated_at = datetime('now') WHERE id = ?`,
      )
      .run(...this.recipeValues(input), id);
    return this.getRecipe(id);
  }

  setRecipeNutrition(id: number, nutrition: Nutrition | null): void {
    this.db.prepare("UPDATE recipes SET nutrition = ?, updated_at = datetime('now') WHERE id = ?").run(nutrition ? JSON.stringify(nutrition) : null, id);
  }

  setRecipeImage(id: number, image: string | null): void {
    this.db.prepare("UPDATE recipes SET image = ?, updated_at = datetime('now') WHERE id = ?").run(image, id);
  }

  deleteRecipe(id: number): void {
    this.db.prepare("DELETE FROM recipes WHERE id = ?").run(id);
  }

  private recipeValues(r: RecipeInput) {
    return [
      r.title,
      r.description,
      r.servings,
      r.totalMinutes,
      r.image,
      r.sourceUrl,
      r.sourceType,
      JSON.stringify(r.tags),
      JSON.stringify(r.ingredients),
      JSON.stringify(r.steps),
      r.notes,
      r.favorite ? 1 : 0,
      r.nutrition ? JSON.stringify(r.nutrition) : null,
    ] as const;
  }

  // --- plan ---

  private toPlan(r: Row): PlanEntry {
    return {
      id: Number(r.id),
      date: String(r.date),
      recipeId: r.recipe_id === null ? null : Number(r.recipe_id),
      note: String(r.note),
      servings: Number(r.servings),
      box: Boolean(r.box),
    };
  }

  listPlan(from: string, to: string): PlanEntry[] {
    return this.db
      .prepare("SELECT * FROM plan WHERE date >= ? AND date <= ? ORDER BY date, id")
      .all(from, to)
      .map((r) => this.toPlan(r));
  }

  getPlanEntry(id: number): PlanEntry | null {
    const r = this.db.prepare("SELECT * FROM plan WHERE id = ?").get(id);
    return r ? this.toPlan(r) : null;
  }

  addPlanEntry(e: Omit<PlanEntry, "id">): PlanEntry {
    const res = this.db
      .prepare("INSERT INTO plan (date, recipe_id, note, servings, box) VALUES (?, ?, ?, ?, ?)")
      .run(e.date, e.recipeId, e.note, e.servings, e.box ? 1 : 0);
    return this.getPlanEntry(Number(res.lastInsertRowid))!;
  }

  updatePlanEntry(id: number, e: Omit<PlanEntry, "id">): PlanEntry | null {
    // A box meal stays one while it keeps its recipe (moved to another day, servings changed).
    this.db
      .prepare("UPDATE plan SET date = ?, recipe_id = ?, note = ?, servings = ?, box = CASE WHEN recipe_id IS ? THEN box ELSE 0 END WHERE id = ?")
      .run(e.date, e.recipeId, e.note, e.servings, e.recipeId, id);
    return this.getPlanEntry(id);
  }

  deletePlanEntry(id: number): void {
    this.db.prepare("DELETE FROM plan WHERE id = ?").run(id);
  }

  /** How often a recipe was cooked, when last, and when it is planned next, for "haven't had this in a while" hints. */
  recipeHistory(today: string): Map<number, { count: number; last: string | null; next: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT recipe_id,
                SUM(date <= ?) AS n,
                MAX(CASE WHEN date <= ? THEN date END) AS last,
                MIN(CASE WHEN date > ? THEN date END) AS next
         FROM plan WHERE recipe_id IS NOT NULL GROUP BY recipe_id`,
      )
      .all(today, today, today);
    return new Map(
      rows.map((r) => [Number(r.recipe_id), { count: Number(r.n), last: (r.last as string | null) ?? null, next: (r.next as string | null) ?? null }]),
    );
  }

  // --- shopping ---

  shoppingChecks(week: string): Map<string, boolean> {
    const rows = this.db.prepare("SELECT key, checked FROM shopping_checks WHERE week = ?").all(week);
    return new Map(rows.map((r) => [String(r.key), Boolean(r.checked)]));
  }

  setShoppingCheck(week: string, key: string, checked: boolean): void {
    this.db
      .prepare("INSERT INTO shopping_checks (week, key, checked) VALUES (?, ?, ?) ON CONFLICT(week, key) DO UPDATE SET checked = excluded.checked")
      .run(week, key, checked ? 1 : 0);
  }

  listExtras(week: string): ShoppingExtra[] {
    return this.db
      .prepare("SELECT * FROM shopping_extras WHERE week = ? ORDER BY id")
      .all(week)
      .map((r) => ({ id: Number(r.id), week: String(r.week), text: String(r.text), checked: Boolean(r.checked) }));
  }

  addExtra(week: string, text: string): void {
    this.db.prepare("INSERT INTO shopping_extras (week, text) VALUES (?, ?)").run(week, text);
  }

  setExtraChecked(id: number, checked: boolean): void {
    this.db.prepare("UPDATE shopping_extras SET checked = ? WHERE id = ?").run(checked ? 1 : 0, id);
  }

  deleteExtra(id: number): void {
    this.db.prepare("DELETE FROM shopping_extras WHERE id = ?").run(id);
  }

  // --- shopping lines from other apps, per week and source ---

  /** Replaces all lines of `source` for `week`. */
  setShoppingSource(week: string, source: string, label: string, items: SourceItem[]): void {
    this.db
      .prepare(
        `INSERT INTO shopping_sources (week, source, label, items) VALUES (?, ?, ?, ?)
         ON CONFLICT(week, source) DO UPDATE SET label = excluded.label, items = excluded.items, updated_at = datetime('now')`,
      )
      .run(week, source, label, JSON.stringify(items));
  }

  getShoppingSource(week: string, source: string): ShoppingSourceList | null {
    const r = this.db.prepare("SELECT * FROM shopping_sources WHERE week = ? AND source = ?").get(week, source);
    return r ? { source: String(r.source), label: String(r.label), items: JSON.parse(String(r.items)) } : null;
  }

  listShoppingSources(week: string): ShoppingSourceList[] {
    return this.db
      .prepare("SELECT * FROM shopping_sources WHERE week = ? ORDER BY source")
      .all(week)
      .map((r) => ({ source: String(r.source), label: String(r.label), items: JSON.parse(String(r.items)) }));
  }

  // --- settings ---

  getSettings(): Settings {
    const rows = this.db.prepare("SELECT key, value FROM settings").all();
    const stored = Object.fromEntries(rows.map((r) => [String(r.key), JSON.parse(String(r.value))]));
    return { ...DEFAULT_SETTINGS, ...stored };
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const stmt = this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    for (const [key, value] of Object.entries(patch)) {
      if (key in DEFAULT_SETTINGS && value !== undefined) stmt.run(key, JSON.stringify(value));
    }
    return this.getSettings();
  }

  // --- Albert Heijn product per ingredient (shopping list key) ---

  getAhChoices(): Map<string, AhProduct> {
    const rows = this.db.prepare("SELECT key, product FROM ah_choices").all();
    return new Map(rows.map((r) => [String(r.key), JSON.parse(String(r.product)) as AhProduct]));
  }

  setAhChoice(key: string, product: AhProduct): void {
    this.db
      .prepare("INSERT INTO ah_choices (key, product) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET product = excluded.product, updated_at = datetime('now')")
      .run(key, JSON.stringify(product));
  }

  // --- secrets (tokens; never exposed through the API) ---

  getSecret(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM secrets WHERE key = ?").get(key);
    return r ? String(r.value) : null;
  }

  /** HelloFresh box meals that were put in the plan once (week:recipe id); moved or deleted entries stay that way. */
  wasAutoPlanned(key: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM hellofresh_planned WHERE key = ?").get(key));
  }

  markAutoPlanned(key: string): void {
    this.db.prepare("INSERT OR IGNORE INTO hellofresh_planned (key) VALUES (?)").run(key);
  }

  deleteSecret(key: string): void {
    this.db.prepare("DELETE FROM secrets WHERE key = ?").run(key);
  }

  setSecret(key: string, value: string): void {
    this.db.prepare("INSERT INTO secrets (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
}
