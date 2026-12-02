import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { AhClient, AhError, dbTokenStore, type TokenStore } from "../src/ah.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: any;
}

function mockFetch(handler: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const call = {
      method: init.method ?? "GET",
      url: String(input),
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return calls;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function memoryTokens(initial: string | null): TokenStore & { value: string | null } {
  return {
    value: initial,
    get() {
      return this.value;
    },
    set(v) {
      this.value = v;
    },
  };
}

const kip = { id: 543332, title: "AH Scharrel kipfilet naturel", unitSize: "150 g", price: 3.49, image: null, bonus: null, previouslyBought: false, orderable: true };

test("addProductsToList refreshes the token, stores the rotated one and sends product items to ah.be", async () => {
  const tokens = memoryTokens("rt-1");
  const calls = mockFetch((c) =>
    c.url.endsWith("/token/refresh") ? json({ access_token: "at-1", refresh_token: "rt-2", expires_in: 7200 }) : json({ items: [] }),
  );
  const client = new AhClient(tokens);
  await client.addProductsToList([
    { product: kip, quantity: 3 },
    { product: kip, quantity: 1 },
    { product: { ...kip, id: 1, title: "skipped" }, quantity: 0 },
  ]);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://api.ah.be/mobile-auth/v1/auth/token/refresh");
  assert.deepEqual(calls[0].body, { clientId: "appie-be-ios", refreshToken: "rt-1" });
  assert.equal(tokens.value, "rt-2");

  assert.equal(calls[1].method, "PATCH");
  assert.equal(calls[1].url, "https://api.ah.be/mobile-services/shoppinglist/v2/items");
  assert.equal(calls[1].headers.Authorization, "Bearer at-1");
  assert.equal(calls[1].headers["x-application"], "AHBEWEBSHOP");
  assert.deepEqual(calls[1].body.items, [
    { description: kip.title, searchTerm: kip.title, originCode: "PRD", productId: 543332, type: "SHOPPABLE", quantity: 4, strikeThrough: false },
  ]);

  // The access token is reused until it expires.
  await client.addProductsToList([{ product: kip, quantity: 1 }]);
  assert.equal(calls.length, 3);
});

test("search maps AH products", async () => {
  mockFetch((c) =>
    c.url.endsWith("/token/refresh")
      ? json({ access_token: "at", refresh_token: "rt", expires_in: 3600 })
      : json({
          products: [
            {
              webshopId: 1, title: "AH Rode uien", salesUnitSize: "3 stuks", priceBeforeBonus: 1.5, currentPrice: 1.2, isBonus: true,
              bonusMechanism: "2e halve prijs", isPreviouslyBought: true, isOrderable: true,
              images: [{ width: 800, url: "https://x/800" }, { width: 48, url: "https://x/48" }, { width: 200, url: "https://x/200" }],
            },
          ],
        }),
  );
  const [p] = await new AhClient(memoryTokens("rt")).search("rode ui");
  assert.deepEqual(p, { id: 1, title: "AH Rode uien", unitSize: "3 stuks", price: 1.2, image: "https://x/200", bonus: "2e halve prijs", previouslyBought: true, orderable: true });
});

test("concurrent requests share one refresh (refresh tokens are single-use)", async () => {
  const calls = mockFetch((c) => (c.url.endsWith("/token/refresh") ? json({ access_token: "at", refresh_token: "rt-2", expires_in: 3600 }) : json({})));
  const client = new AhClient(memoryTokens("rt-1"));
  await Promise.all([client.addProductsToList([{ product: kip, quantity: 1 }]), client.addProductsToList([{ product: kip, quantity: 2 }])]);
  assert.equal(calls.filter((c) => c.url.endsWith("/token/refresh")).length, 1);
});

test("a 401 refreshes once and retries", async () => {
  let n = 0;
  const calls = mockFetch((c) => {
    if (c.url.endsWith("/token/refresh")) return json({ access_token: `at-${++n}`, refresh_token: `rt-${n + 1}`, expires_in: 3600 });
    return c.headers.Authorization === "Bearer at-1" ? json({}, 401) : json({});
  });
  await new AhClient(memoryTokens("rt-1")).addProductsToList([{ product: kip, quantity: 1 }]);
  assert.deepEqual(
    calls.map((c) => c.url.split("/").pop()),
    ["refresh", "items", "refresh", "items"],
  );
});

test("an expired refresh token asks to log in again", async () => {
  mockFetch(() => json({ error: "invalid" }, 400));
  await assert.rejects(new AhClient(memoryTokens("old")).addProductsToList([{ product: kip, quantity: 1 }]), (err: unknown) => {
    assert.ok(err instanceof AhError);
    assert.equal(err.status, 503);
    assert.match(err.message, /log in again/);
    return true;
  });
});

test("nothing to add means no requests", async () => {
  const calls = mockFetch(() => json({}));
  await new AhClient(memoryTokens(null)).addProductsToList([{ product: kip, quantity: 0 }]);
  assert.equal(calls.length, 0);
});

test("dbTokenStore seeds from env once and lets a new env token win", () => {
  const store = new Store(":memory:");
  const first = dbTokenStore(store, "seed-1");
  assert.equal(first.get(), "seed-1");
  first.set("rotated-1");
  assert.equal(first.get(), "rotated-1"); // same env value: the rotated token is kept

  const restarted = dbTokenStore(store, "seed-1");
  assert.equal(restarted.get(), "rotated-1");

  const relogin = dbTokenStore(store, "seed-2");
  assert.equal(relogin.get(), "seed-2");

  assert.equal(dbTokenStore(new Store(":memory:"), undefined).get(), null);
  assert.equal(store.getSettings().hasOwnProperty("ah.refresh"), false);
});
