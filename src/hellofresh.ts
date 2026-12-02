// HelloFresh Belgium through the website's private /gw/ gateway, modelled on pantherale0/pyhellofresh (client.py,
// weeks.py). Reads which meals are in the household's box; the recipes themselves are imported from their public
// hellofresh.be page by the existing scraper (src/scrape.ts), so ingredients and steps match a pasted link.
//
// Auth: passwordless magic link. startLogin(email) makes HelloFresh e-mail a link; the link pasted into finishLogin()
// yields an access token plus a refresh token. The refresh token rotates and lives in the secrets table.
// Unauthenticated calls (login, refresh) carry the website's guest token, read from the login page like the site does.

const BASE = (process.env.HELLOFRESH_BASE_URL ?? "https://www.hellofresh.be").replace(/\/$/, "");
const COUNTRY = process.env.HELLOFRESH_COUNTRY ?? "BE";
const LOCALE = process.env.HELLOFRESH_LOCALE ?? "nl-BE";
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const SKIPPED = new Set(["PAUSED", "CANCELLED", "CANCELED", "DONATED"]);

export interface SecretStore {
  getSecret(key: string): string | null;
  setSecret(key: string, value: string): void;
  deleteSecret(key: string): void;
}

export interface BoxMeal {
  week: string; // ISO week of the delivery, e.g. 2026-W49
  hfId: string;
  name: string;
  headline: string;
  image: string | null;
  url: string | null; // public recipe page, imported by the scraper
  totalMinutes: number | null;
}

export interface DeliveryWeek {
  week: string;
  cutoff: string | null;
  delivery: string | null;
  status: string | null;
}

export class HelloFreshError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

type Fetch = typeof fetch;

export class HelloFresh {
  private store: SecretStore;
  private fetchImpl: Fetch;
  private access: { token: string; expiresAt: number } | null = null;
  private guest: string | null = null;
  private refreshing: Promise<string> | null = null;

  constructor(store: SecretStore, fetchImpl: Fetch = fetch) {
    this.store = store;
    this.fetchImpl = fetchImpl;
  }

  connected(): boolean {
    return Boolean(this.store.getSecret("hellofresh.refresh"));
  }

  email(): string | null {
    return this.store.getSecret("hellofresh.email");
  }

  logout(): void {
    for (const k of ["hellofresh.refresh", "hellofresh.email", "hellofresh.public_id"]) this.store.deleteSecret(k);
    this.access = null;
  }

  // --- auth ---

  async startLogin(email: string): Promise<void> {
    const publicId = crypto.randomUUID();
    await this.call("POST", "/gw/v1/passwordless/start", { country: COUNTRY, locale: LOCALE }, {
      email, channel: "email", send: "link", redirect_url: `${BASE}/my-account/deliveries/menu`, public_id: publicId,
    }, await this.guestToken());
    this.store.setSecret("hellofresh.public_id", publicId);
    this.store.setSecret("hellofresh.email", email);
  }

  /** Accepts the magic link (or a click-tracking link that redirects to it). */
  async finishLogin(link: string): Promise<void> {
    let q = magicLinkParams(link);
    if (!q.code || !q.email) {
      const res = await this.fetchImpl(link, { redirect: "manual", headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(15_000) });
      const location = res.headers.get("location");
      if (location) q = { ...magicLinkParams(location), public_id: magicLinkParams(location).public_id ?? q.public_id };
    }
    const publicId = q.public_id ?? this.store.getSecret("hellofresh.public_id");
    if (!q.code || !q.email || !publicId) throw new HelloFreshError("That is not a HelloFresh login link (code/email missing).", 400);
    const tokens = await this.call("GET", "/gw/v1/passwordless/magic-link/finish", {
      channel: "email", code: q.code, country: COUNTRY.toLowerCase(), email: q.email, public_id: publicId,
      redirect_url: q.redirect_url ?? `${BASE}/my-account/deliveries/menu`,
    }, undefined, await this.guestToken());
    this.keep(tokens);
    this.store.setSecret("hellofresh.email", q.email);
    this.store.deleteSecret("hellofresh.public_id");
  }

  private keep(tokens: any): void {
    if (!tokens?.access_token || !tokens?.refresh_token) throw new HelloFreshError("HelloFresh did not return tokens; request a new login link.", 401);
    this.access = { token: tokens.access_token, expiresAt: Date.now() + (Number(tokens.expires_in) || 1800) * 1000 };
    this.store.setSecret("hellofresh.refresh", tokens.refresh_token);
  }

  private accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt > Date.now() + 60_000) return Promise.resolve(this.access.token);
    // Refresh tokens rotate: concurrent callers share one refresh.
    this.refreshing ??= this.refresh().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const refreshToken = this.store.getSecret("hellofresh.refresh");
    if (!refreshToken) throw new HelloFreshError("HelloFresh is not connected (log in under Settings).", 503);
    try {
      this.keep(await this.call("POST", "/gw/refresh", { country: COUNTRY, locale: LOCALE }, { refresh_token: refreshToken }, await this.guestToken()));
    } catch (err) {
      if (err instanceof HelloFreshError && (err.status === 400 || err.status === 401 || err.status === 403)) {
        this.store.deleteSecret("hellofresh.refresh");
        throw new HelloFreshError("HelloFresh login expired; log in again under Settings.", 401);
      }
      throw err;
    }
    return this.access!.token;
  }

  private async guestToken(): Promise<string | undefined> {
    if (this.guest) return this.guest;
    try {
      const res = await this.fetchImpl(`${BASE}/login`, { headers: { "User-Agent": USER_AGENT, Accept: "text/html" }, signal: AbortSignal.timeout(15_000) });
      const m = (await res.text()).match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s);
      const token = m ? JSON.parse(m[1])?.props?.pageProps?.ssrPayload?.serverAuth?.access_token : null;
      if (typeof token === "string" && token) this.guest = token;
    } catch {
      /* the gateway may still accept the call without one */
    }
    return this.guest ?? undefined;
  }

  // --- HTTP ---

  private async call(method: string, path: string, params: Record<string, string>, body?: unknown, bearer?: string): Promise<any> {
    const url = `${BASE}${path}?${new URLSearchParams(params)}`;
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!res.ok) throw new HelloFreshError(`HelloFresh ${path.replace(/\/[0-9a-f]{24}$/, "/…")}: HTTP ${res.status}`, res.status);
    return text ? JSON.parse(text) : null;
  }

  /** Authenticated GET; one retry with a fresh token when the access token was rejected. */
  private async get(path: string, params: Record<string, string>): Promise<any> {
    try {
      return await this.call("GET", path, params, undefined, await this.accessToken());
    } catch (err) {
      if (!(err instanceof HelloFreshError) || (err.status !== 401 && err.status !== 403)) throw err;
      this.access = null;
      return this.call("GET", path, params, undefined, await this.accessToken());
    }
  }

  // --- data ---

  async deliveries(from: string, to: string): Promise<DeliveryWeek[]> {
    const data = await this.get("/gw/api/customers/me/deliveries", { country: COUNTRY, locale: LOCALE, rangeStart: from, rangeEnd: to });
    return parseDeliveries(data);
  }

  async menu(week: string): Promise<BoxMeal[]> {
    const params: Record<string, string> = { week, country: COUNTRY.toLowerCase(), locale: LOCALE };
    try {
      const info = await this.get("/gw/api/customers/me/info", { country: COUNTRY, locale: LOCALE });
      if (info?.activeSubscriptionId) params.subscription = String(info.activeSubscriptionId);
      if (info?.activeSubscriptionSkus) params["product-sku"] = String(info.activeSubscriptionSkus);
    } catch {
      /* the menu call works without them, like in pyhellofresh */
    }
    return parseMenu(await this.get("/gw/my-deliveries/menu", params), week);
  }

  /** Full recipe (ingredients per serving count, steps), the same object the recipe page embeds. */
  async recipe(id: string): Promise<any> {
    if (!/^[\w-]+$/.test(id)) throw new HelloFreshError("Invalid HelloFresh recipe id", 400);
    return this.get(`/gw/recipes/recipes/${id}`, { country: COUNTRY, locale: LOCALE });
  }

  /** Public page of a recipe, for the library's source link. */
  static pageUrl(r: { websiteUrl?: string; slug?: string; id?: string }): string | null {
    return r.websiteUrl ?? (r.id ? `${BASE}/recipes/${r.slug ?? "recept"}-${r.id}` : null);
  }

  /** Meals in the box arriving now (latest locked week) and in the next one, if already chosen. */
  async box(now = new Date()): Promise<{ weeks: string[]; deliveries: Record<string, string | null>; meals: BoxMeal[] }> {
    const current = isoWeek(now);
    const schedule = await this.deliveries(shiftWeek(current, -8), shiftWeek(current, 6));
    const latest = latestLockedWeek(schedule, now);
    const weeks = [latest, shiftWeek(latest, 1)];
    const deliveries = Object.fromEntries(weeks.map((w) => [w, localDate(schedule.find((d) => d.week === w)?.delivery ?? null)]));
    const meals = (await Promise.all(weeks.map((w) => this.menu(w).catch(() => [])))).flat();
    return { weeks, deliveries, meals };
  }
}

// --- parsing (exported for tests) ---

export function magicLinkParams(link: string): { code?: string; email?: string; public_id?: string; redirect_url?: string } {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return {};
  }
  const get = (k: string) => url.searchParams.get(k) ?? undefined;
  return { code: get("code"), email: get("email"), public_id: get("public_id"), redirect_url: get("redirect_url") };
}

export function parseDeliveries(data: any): DeliveryWeek[] {
  const raw: any[] = data?.weeks ?? data?.items ?? [];
  return raw
    .filter((w) => w && typeof w === "object")
    .map((w) => ({
      week: typeof (w.week ?? w.hfWeek) === "string" ? (w.week ?? w.hfWeek) : /^\d{4}-W\d{2}$/.test(w.id ?? "") ? w.id : "",
      cutoff: w.cutoffDate ?? w.cutoffDateTime ?? null,
      delivery: w.deliveryDate ?? w.deliveryDateTime ?? null,
      status: (typeof w.status === "string" && w.status) || (typeof w.state === "string" ? w.state : null),
    }))
    .filter((w) => /^\d{4}-W\d{2}$/.test(w.week));
}

function selectionQuantity(s: any): number {
  if (typeof s === "number") return Math.trunc(s);
  if (typeof s === "string") return Number.parseInt(s, 10) || 0;
  if (!s || typeof s !== "object" || s.skipped) return 0;
  return Number.parseInt(String(s.quantity ?? 0), 10) || 0;
}

export function durationMinutes(iso: unknown): number | null {
  const m = typeof iso === "string" ? iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?$/) : null;
  return m && (m[1] || m[2]) ? Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) : null;
}

export function parseMenu(data: any, week: string): BoxMeal[] {
  return ((data?.meals ?? []) as any[])
    .filter((m) => m && selectionQuantity(m.selection) > 0 && m.recipe)
    .map((m) => ({
      week,
      hfId: String(m.recipe.id ?? ""),
      name: String(m.recipe.name ?? ""),
      headline: String(m.recipe.headline ?? ""),
      image: m.recipe.imageLink ?? null,
      url: m.recipe.websiteUrl ?? null,
      totalMinutes: durationMinutes(m.recipe.totalTime ?? m.recipe.prepTime),
    }));
}

export function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export function weekMonday(week: string): Date {
  const [y, w] = week.split("-W").map(Number);
  const jan4 = new Date(Date.UTC(y, 0, 4));
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() || 7) - 1) + (w - 1) * 7);
  return monday;
}

export function shiftWeek(week: string, offset: number): string {
  const d = weekMonday(week);
  d.setUTCDate(d.getUTCDate() + offset * 7);
  return isoWeek(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

const time = (s: string | null) => (s ? Date.parse(s) : NaN);

/** The box arriving now: the newest active week whose cutoff has passed (pyhellofresh select_latest_delivery_week). */
export function latestLockedWeek(weeks: DeliveryWeek[], now: Date): string {
  if (!weeks.length) throw new HelloFreshError("HelloFresh returned no delivery weeks.");
  const active = weeks.filter((w) => !SKIPPED.has((w.status ?? "").toUpperCase()));
  const pool = active.length ? active : weeks;
  const byWeek = (a: DeliveryWeek, b: DeliveryWeek) => a.week.localeCompare(b.week);
  const locked = pool.filter((w) => time(w.cutoff) <= now.getTime());
  if (locked.length) return locked.sort(byWeek).at(-1)!.week;
  const dated = pool.filter((w) => !Number.isNaN(time(w.delivery)));
  if (dated.length) {
    const soon = dated.filter((w) => time(w.delivery) <= now.getTime() + 7 * 86_400_000);
    return (soon.length ? soon : dated).sort(byWeek).at(-1)!.week;
  }
  return pool.sort(byWeek).at(-1)!.week;
}

/** Delivery timestamp → YYYY-MM-DD in Brussels time (the API sends UTC instants or plain dates). */
export function localDate(value: string | null): string | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Intl.DateTimeFormat("en-CA", { timeZone: process.env.TZ || "Europe/Brussels" }).format(new Date(t));
}

export interface PlanCandidate {
  key: string; // week:hfId, so a meal is auto-planned once
  recipeId: number;
  week: string;
  proteins: string[];
}

const FRESHNESS = ["fish", "seafood", "poultry"]; // cook these first after delivery

/**
 * Puts box meals on free days from the delivery day on (never before today): fish and seafood first, then chicken,
 * then the rest. `taken` holds dates that already have something planned; it is updated as days get used.
 */
export function autoPlan(meals: PlanCandidate[], deliveries: Record<string, string | null>, taken: Set<string>, today: string): { key: string; recipeId: number; date: string }[] {
  const out: { key: string; recipeId: number; date: string }[] = [];
  const rank = (m: PlanCandidate) => {
    const i = FRESHNESS.findIndex((p) => m.proteins.includes(p));
    return i === -1 ? FRESHNESS.length : i;
  };
  for (const week of [...new Set(meals.map((m) => m.week))].sort()) {
    const monday = weekMonday(week).toISOString().slice(0, 10);
    let day = [deliveries[week] ?? monday, today].sort().at(-1)!;
    const last = addDay(day, 6);
    for (const meal of meals.filter((m) => m.week === week).sort((a, b) => rank(a) - rank(b))) {
      while (taken.has(day) && day <= last) day = addDay(day, 1);
      if (day > last) break;
      out.push({ key: meal.key, recipeId: meal.recipeId, date: day });
      taken.add(day);
    }
  }
  return out;
}

function addDay(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
