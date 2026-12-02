// Minimal client for Albert Heijn Belgium's (unofficial) mobile API, modelled on https://github.com/gwillem/appie-go
// (see its doc/albertheijn_api.md). Only adds free-text items (ingredient names) to the member's AH shopping list ("Mijn lijst");
// turning that list into a basket and booking a delivery slot happens in the AH app.
//
// Auth: a one-off browser login yields a refresh token (AH_REFRESH_TOKEN). AH rotates refresh tokens on every
// refresh, so the latest one is persisted through the TokenStore; the env value only seeds it.

const API = "https://api.ah.be";
const CLIENT_ID = "appie-be-ios";
const CLIENT_VERSION = "9.28";
const APPLICATION = "AHBEWEBSHOP";
const USER_AGENT = `Appie/${CLIENT_VERSION} (iPhone17,3; iPhone; CPU OS 26_1 like Mac OS X)`;

export interface AhItem {
  name: string;
  spec: string;
}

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

/**
 * List entry for an item. AH searches products on the entry's text, and any amount in it ("kipfilet 600 g") makes that
 * search come up empty, so only the name goes in; a plain count ("2" uien) becomes the entry's quantity. Weights stay
 * visible in the food planner.
 */
export function listEntry(item: AhItem): { text: string; quantity: number } {
  const spec = item.spec.trim();
  return { text: item.name.trim(), quantity: /^\d+$/.test(spec) ? Math.max(1, Number(spec)) : 1 };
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

  /** Adds the items as free-text entries to the AH shopping list, in one request. */
  async addToList(items: AhItem[]): Promise<void> {
    if (items.length === 0) return;
    const body = {
      items: items.map((item) => {
        const { text, quantity } = listEntry(item);
        return { description: text, searchTerm: text, originCode: "TXT", type: "SHOPPABLE", quantity, strikeThrough: false };
      }),
    };
    await this.request("PATCH", "/mobile-services/shoppinglist/v2/items", body);
  }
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
