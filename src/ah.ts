// Minimal client for Albert Heijn Belgium's (unofficial) mobile API, modelled on https://github.com/gwillem/appie-go
// (see its doc/albertheijn_api.md). Searches products and adds products (with a number of packs) to the member's AH
// shopping list ("Mijn lijst"); moving that list into the basket and booking a delivery slot happens in the AH app.
//
// Auth: a one-off browser login yields a refresh token (AH_REFRESH_TOKEN). AH rotates refresh tokens on every
// refresh, so the latest one is persisted through the TokenStore; the env value only seeds it.

import type { AhProduct } from "./ahmatch.ts";

const API = "https://api.ah.be";
const CLIENT_ID = "appie-be-ios";
const CLIENT_VERSION = "9.28";
const APPLICATION = "AHBEWEBSHOP";
const USER_AGENT = `Appie/${CLIENT_VERSION} (iPhone17,3; iPhone; CPU OS 26_1 like Mac OS X)`;

export interface TokenStore {
  get(): string | null;
  set(refreshToken: string): void;
}

export class AhError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

interface Session {
  accessToken: string;
  expiresAt: number;
}

export class AhClient {
  private session: Session | null = null;
  private refreshing: Promise<Session> | null = null;
  private tokens: TokenStore;

  constructor(tokens: TokenStore) {
    this.tokens = tokens;
  }

  private headers(accessToken?: string): Record<string, string> {
    const h: Record<string, string> = {
      "User-Agent": USER_AGENT,
      "x-client-name": CLIENT_ID,
      "x-client-version": CLIENT_VERSION,
      "x-application": APPLICATION,
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    if (accessToken) h.Authorization = `Bearer ${accessToken}`;
    return h;
  }

  private async login(force = false): Promise<Session> {
    if (!force && this.session && this.session.expiresAt > Date.now() + 60_000) return this.session;
    // Refresh tokens are single-use: concurrent requests must share one refresh.
    this.refreshing ??= this.refresh().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async refresh(): Promise<Session> {
    const refreshToken = this.tokens.get();
    if (!refreshToken) throw new AhError("Albert Heijn is not connected (set AH_REFRESH_TOKEN).", 503);
    const res = await fetch(`${API}/mobile-auth/v1/auth/token/refresh`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ clientId: CLIENT_ID, refreshToken }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 400 || res.status === 401) {
      throw new AhError("Albert Heijn login expired: log in again and update AH_REFRESH_TOKEN.", 503);
    }
    if (!res.ok) throw new AhError(`Albert Heijn token refresh failed: HTTP ${res.status}`);
    const tok = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!tok.access_token || !tok.refresh_token) throw new AhError("Unexpected Albert Heijn token response.");
    this.tokens.set(tok.refresh_token);
    this.session = {
      accessToken: tok.access_token,
      expiresAt: Date.now() + (Number(tok.expires_in) > 0 ? Number(tok.expires_in) : 3600) * 1000,
    };
    return this.session;
  }

  private async request<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    const s = await this.login(retried);
    const res = await fetch(`${API}${path}`, {
      method,
      headers: this.headers(s.accessToken),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) {
      if (!retried) return this.request(method, path, body, true);
      throw new AhError("Albert Heijn rejected the session.");
    }
    if (!res.ok) throw new AhError(`Albert Heijn API ${method} ${path} failed: HTTP ${res.status}`);
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Product search, in AH's relevance order. */
  async search(query: string, size = 8): Promise<AhProduct[]> {
    const params = new URLSearchParams({ query, page: "0", size: String(size), sortOn: "RELEVANCE" });
    const res = await this.request<{ products?: RawProduct[] }>("GET", `/mobile-services/product/search/v2?${params}`);
    return (res?.products ?? []).map(toProduct);
  }

  /** Adds products (with a number of packs) to the AH shopping list, in one request. */
  async addProductsToList(items: { product: { id: number; title: string }; quantity: number }[]): Promise<void> {
    const merged = new Map<number, { title: string; quantity: number }>();
    for (const { product, quantity } of items) {
      if (quantity <= 0) continue;
      const prev = merged.get(product.id);
      merged.set(product.id, { title: product.title, quantity: (prev?.quantity ?? 0) + quantity });
    }
    if (merged.size === 0) return;
    const body = {
      items: [...merged].map(([productId, { title, quantity }]) => ({
        description: title,
        searchTerm: title,
        originCode: "PRD",
        productId,
        type: "SHOPPABLE",
        quantity,
        strikeThrough: false,
      })),
    };
    await this.request("PATCH", "/mobile-services/shoppinglist/v2/items", body);
  }
}

interface RawProduct {
  webshopId: number;
  title: string;
  salesUnitSize?: string;
  currentPrice?: number | null;
  priceBeforeBonus?: number | null;
  images?: { width: number; url: string }[];
  isBonus?: boolean;
  bonusMechanism?: string | null;
  isPreviouslyBought?: boolean;
  isOrderable?: boolean;
}

function toProduct(p: RawProduct): AhProduct {
  const images = [...(p.images ?? [])].sort((a, b) => a.width - b.width);
  return {
    id: p.webshopId,
    title: p.title,
    unitSize: p.salesUnitSize ?? "",
    price: p.currentPrice ?? p.priceBeforeBonus ?? null,
    image: (images.find((i) => i.width >= 200) ?? images.at(-1))?.url ?? null,
    bonus: p.isBonus ? (p.bonusMechanism ?? "Bonus") : null,
    previouslyBought: Boolean(p.isPreviouslyBought),
    orderable: p.isOrderable !== false,
  };
}

interface SecretStore {
  getSecret(key: string): string | null;
  setSecret(key: string, value: string): void;
}

/**
 * Keeps the rotating refresh token in the database. A new AH_REFRESH_TOKEN (after logging in again) replaces the
 * stored one; an unchanged env value is ignored because it has already been used up by a refresh.
 */
export function dbTokenStore(db: SecretStore, seed = process.env.AH_REFRESH_TOKEN): TokenStore {
  return {
    get() {
      if (seed && db.getSecret("ah.seed") !== seed) {
        db.setSecret("ah.refresh", seed);
        db.setSecret("ah.seed", seed);
      }
      return db.getSecret("ah.refresh");
    },
    set(refreshToken) {
      db.setSecret("ah.refresh", refreshToken);
    },
  };
}

let shared: AhClient | null = null;

export function ahEnabled(db: SecretStore): boolean {
  return Boolean(process.env.AH_REFRESH_TOKEN || db.getSecret("ah.refresh"));
}

export function ah(db: SecretStore): AhClient {
  if (!ahEnabled(db)) throw new AhError("Albert Heijn is not configured (set AH_REFRESH_TOKEN).", 503);
  shared ??= new AhClient(dbTokenStore(db));
  return shared;
}
