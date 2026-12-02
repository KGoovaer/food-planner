import { test } from "node:test";
import assert from "node:assert/strict";
import { HelloFresh, isoWeek, latestLockedWeek, magicLinkParams, parseMenu, shiftWeek, durationMinutes } from "../src/hellofresh.ts";

test("ISO weeks, including year boundaries", () => {
  assert.equal(isoWeek(new Date(2026, 11, 2)), "2026-W49");
  assert.equal(isoWeek(new Date(2027, 0, 1)), "2026-W53");
  assert.equal(shiftWeek("2026-W53", 1), "2027-W01");
  assert.equal(shiftWeek("2026-W02", -3), "2025-W51");
});

test("the box arriving now is the newest active week past its cutoff", () => {
  const now = new Date("2026-12-02T10:00:00Z");
  const weeks = [
    { week: "2026-W48", cutoff: "2026-11-18T23:59:00Z", delivery: "2026-11-25", status: "DELIVERED" },
    { week: "2026-W49", cutoff: "2026-11-25T23:59:00Z", delivery: "2026-12-02", status: "RUNNING" },
    { week: "2026-W50", cutoff: "2026-12-02T23:59:00Z", delivery: "2026-12-09", status: "RUNNING" },
    { week: "2026-W51", cutoff: "2026-11-30T23:59:00Z", delivery: "2026-12-16", status: "PAUSED" },
  ];
  assert.equal(latestLockedWeek(weeks, now), "2026-W49");
});

test("menu keeps selected meals only", () => {
  const meals = parseMenu(
    {
      meals: [
        { selection: { quantity: 1 }, recipe: { id: "a".repeat(24), name: "Kip teriyaki", headline: "met rijst", totalTime: "PT35M", websiteUrl: "https://www.hellofresh.be/recipes/kip-aaa" } },
        { selection: { quantity: 1, skipped: true }, recipe: { id: "b", name: "Skipped" } },
        { selection: null, recipe: { id: "c", name: "Not chosen" } },
      ],
    },
    "2026-W49",
  );
  assert.deepEqual(meals.map((m) => [m.name, m.totalMinutes]), [["Kip teriyaki", 35]]);
  assert.equal(durationMinutes("PT1H10M"), 70);
});

test("magic link params", () => {
  assert.deepEqual(magicLinkParams("https://www.hellofresh.be/my-account/deliveries/menu?code=C1&email=a%40b.be&public_id=P1"), {
    code: "C1", email: "a@b.be", public_id: "P1", redirect_url: undefined,
  });
  assert.deepEqual(magicLinkParams("not a link"), {});
});

test("login, rotating refresh and box read against a fake gateway", async () => {
  const secrets = new Map<string, string>();
  const store = { getSecret: (k: string) => secrets.get(k) ?? null, setSecret: (k: string, v: string) => void secrets.set(k, v), deleteSecret: (k: string) => void secrets.delete(k) };
  const calls: string[] = [];
  let refreshes = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization");
    calls.push(`${init?.method ?? "GET"} ${url.pathname} ${auth ?? ""}`);
    if (url.pathname === "/login") return new Response(`<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"ssrPayload":{"serverAuth":{"access_token":"GUEST"}}}}}</script>`);
    if (url.pathname === "/gw/v1/passwordless/start") return json({});
    if (url.pathname === "/gw/v1/passwordless/magic-link/finish") {
      assert.equal(url.searchParams.get("public_id"), secrets.get("hellofresh.public_id"));
      return json({ access_token: "A1", refresh_token: "R1", expires_in: 1 }); // expires immediately → next call refreshes
    }
    if (url.pathname === "/gw/refresh") {
      refreshes++;
      return json({ access_token: "A2", refresh_token: "R2", expires_in: 1800 });
    }
    if (url.pathname === "/gw/api/customers/me/deliveries")
      return json({ weeks: [{ id: "2026-W49", cutoffDate: "2026-11-25T23:59:00Z", deliveryDate: "2026-12-02", status: "RUNNING" }] });
    if (url.pathname === "/gw/api/customers/me/info") return json({ activeSubscriptionId: 42, activeSubscriptionSkus: "BE-CBT3-4-2-0" });
    if (url.pathname === "/gw/my-deliveries/menu") {
      assert.equal(url.searchParams.get("subscription"), "42");
      return json({ meals: [{ selection: { quantity: 1 }, recipe: { id: url.searchParams.get("week"), name: `Meal ${url.searchParams.get("week")}` } }] });
    }
    return json({}, 404);
  }) as typeof fetch;

  const hf = new HelloFresh(store, fakeFetch);
  await hf.startLogin("a@b.be");
  await hf.finishLogin(`https://www.hellofresh.be/my-account/deliveries/menu?code=C1&email=a%40b.be`);
  assert.ok(hf.connected());
  assert.equal(secrets.get("hellofresh.refresh"), "R1");

  const box = await hf.box(new Date("2026-12-02T10:00:00Z"));
  assert.deepEqual(box.weeks, ["2026-W49", "2026-W50"]);
  assert.deepEqual(box.meals.map((m) => m.name), ["Meal 2026-W49", "Meal 2026-W50"]);
  assert.equal(refreshes, 1);
  assert.equal(secrets.get("hellofresh.refresh"), "R2");
  assert.ok(calls.some((c) => c.startsWith("GET /gw/my-deliveries/menu Bearer A2")));
  assert.ok(calls.some((c) => c === "POST /gw/v1/passwordless/start Bearer GUEST"));

  hf.logout();
  assert.equal(hf.connected(), false);
});

test("box meals go on free days from delivery, fish first, never in the past", async () => {
  const { autoPlan, localDate } = await import("../src/hellofresh.ts");
  const meals = [
    { key: "W49:a", recipeId: 1, week: "2026-W49", proteins: ["poultry"] },
    { key: "W49:b", recipeId: 2, week: "2026-W49", proteins: ["vegetarian"] },
    { key: "W49:c", recipeId: 3, week: "2026-W49", proteins: ["fish"] },
    { key: "W50:d", recipeId: 4, week: "2026-W50", proteins: ["beef"] },
  ];
  const taken = new Set(["2026-12-03"]); // Thursday already has something
  const plan = autoPlan(meals, { "2026-W49": "2026-11-30", "2026-W50": "2026-12-07" }, taken, "2026-12-02");
  assert.deepEqual(plan.map((p) => [p.recipeId, p.date]), [
    [3, "2026-12-02"], // delivered Monday, but today is Wednesday; fish first
    [1, "2026-12-04"], // Thursday taken
    [2, "2026-12-05"],
    [4, "2026-12-07"], // next box from its own delivery day
  ]);
  assert.equal(localDate("2026-12-01T23:30:00Z"), "2026-12-02");
});
