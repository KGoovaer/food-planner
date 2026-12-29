# Food planner

Plan the week's meals from your phone, import recipes in seconds and turn the plan into a shopping list (optionally sent to [Bring!](https://www.getbring.com)).

- **Import recipes**
  - **HelloFresh & recipe websites**: paste a link, or install the app on your home screen and use *Share → Food* from the HelloFresh app / browser. HelloFresh's embedded data is used (per-serving amounts, pantry items marked); other sites via schema.org JSON-LD.
  - **Cookbook photos**: snap one or more pages; Claude reads the recipe (ingredients, method, servings, time). The first photo can become the recipe picture.
  - **Pasted text** and sites that block bots go through Claude as well.
  - Always lands in an editor first so you can check it before saving.
- **HelloFresh box**: log in once with a magic link (Settings → HelloFresh); the meals in the box arriving now and in next week's box are imported every 6 hours (tag `hellofresh`), ready to plan.
- **Week planner**: Monday–Sunday, per-meal servings (ingredients scale), notes like "eating out", move meals between days.
- **Shopping list**: ingredients of the week merged and summed (`600 g` + `0.5 kg` → `1.1 kg`), pantry basics (oil, salt, …) kept aside with a "Need" button, extra items, tick off while shopping, share as text, **send to Bring!** or **shop it at Albert Heijn** (ah.be): a product and number of packs per ingredient (remembered, or picked by Hermes), checked by you, added to your AH list.
- **Find something to cook**: filter on protein (poultry, beef & red meat, pork, lamb, fish, seafood, vegetarian), *healthy*, *easy* (few ingredients, short method), *child-friendly* (not spicy, raw, offal, spirits or acquired tastes; kid favourites), cooking time, mains vs desserts, classics, chef and tags; sort A–Z, quickest first or "not cooked lately". The same quick filters are in the meal picker. **Random** picks one recipe that matches the current filters (and search), with *Another one* to reroll; recipes already planned ahead only come up when nothing else matches. In the meal picker the pick can be planned for that day straight away. These facts are derived from each recipe's ingredients, tags and title (`src/classify.ts`), so they also apply to recipes you add later – add the tag `dessert` or `healthy` to correct a recipe.
- **Nutrition per serving** (kcal, protein, carbs, fat): taken from HelloFresh's recipe data (also for box meals) or the site's schema.org data on import, estimated by Claude for photo/text imports, or typed in the editor. Recipes without it get an *Estimate nutrition* button (Claude, from title, servings and ingredients); *Settings → Estimate missing nutrition* does all of them once. Each value keeps its source (`hellofresh`, `site`, `estimate`, `manual`).
- **Lines from other apps**: another app (Kettlebell Planner) can put its own meal-plan ingredients on a week's shopping list. They merge with the recipe ingredients like any other line (pantry, ticking, Bring!, AH) and carry a small chip (*KB*); the header shows "+ 12 from Kettlebell Planner". See [Integrations](#integrations).
- **Cooking**: servings scaler, tap-to-tick ingredients and steps, *cook mode* keeps the screen on.
- Mobile-first PWA (installable, works with patchy reception in the shop), light/dark mode.

## Stack

Node 22 with native TypeScript (type stripping), `node:sqlite`, no framework; the frontend is plain ES modules without a build step. Runtime dependencies: `@anthropic-ai/sdk` and `zod` (AI import only).

```
src/server.ts       HTTP API + static files
src/db.ts           SQLite store
src/ingredients.ts  ingredient parsing (NL/EN units), scaling, shopping list aggregation
src/scrape.ts       HelloFresh / JSON-LD recipe extraction
src/ai.ts           Claude: photos, text, bot-protected pages
src/bring.ts        Bring! API client
src/ah.ts           Albert Heijn Belgium API client (product search, shopping list)
src/ahmatch.ts      pack sizes → packs needed, default product pick
src/ahbasket.ts     AH basket of a week: remembered/suggested product per line
src/hermes.ts       Hermes agent: picks AH products (optional)
src/hellofresh.ts   HelloFresh Belgium client (magic-link login, box contents)
src/planner.ts      weeks + shopping list for a week
src/nutrition.ts    per-serving nutrition: HelloFresh / schema.org parsing, validation
web/                PWA (web/random.js: the "Random" pick, tested from test/)
```

## Running

```bash
npm install
npm run dev          # http://localhost:8080, data in ./data
npm test
npm run typecheck
```

| Variable | Default | |
|---|---|---|
| `PORT` | `8080` | |
| `DATA_DIR` | `/data` | SQLite database and recipe images |
| `ANTHROPIC_API_KEY` | – | Enables photo / text import and the fallback for bot-protected sites |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | |
| `ANTHROPIC_EFFORT` | `medium` | `low` / `medium` / `high` |
| `ANTHROPIC_NUTRITION_MODEL` | `claude-sonnet-5-5` | Per-serving nutrition estimates (one call per recipe) |
| `ANTHROPIC_NUTRITION_EFFORT` | `low` | |
| `BRING_EMAIL`, `BRING_PASSWORD` | – | Enables "Send to Bring!" (pick the list in Settings) |
| `AH_REFRESH_TOKEN` | – | Enables "AH": adds the shopping list to your Albert Heijn (ah.be) list. See Notes |
| `HERMES_URL`, `HERMES_API_KEY` | – | Hermes agent API server (OpenAI-compatible); picks AH products for new ingredients. Without it a heuristic picks |
| `TZ` | `Europe/Brussels` (image) | Determines "today" |

There is no login: the app is meant to sit behind the homelab's internal gateway / Tailscale.

## Integrations

No auth, like the rest of the API (internal network only). Kettlebell Planner uses both endpoints.

**Planned dinners with nutrition**: `GET /api/plan?start=YYYY-MM-DD&days=N` (week from the Monday of `start`). Each entry's `recipe` (null for notes like "eating out") includes `nutrition` for ONE serving, or null when unknown:

```json
{ "id": 12, "date": "2026-12-08", "recipeId": 4, "note": "", "servings": 2, "box": false,
  "recipe": { "id": 4, "title": "Kip curry", "image": "/images/4-….jpg", "totalMinutes": 30, "servings": 2,
              "nutrition": { "kcal": 620, "protein": 38, "carbs": 55, "fat": 22, "source": "hellofresh" } } }
```

Macros are grams; `source` is `hellofresh`, `site`, `estimate` or `manual`. Multiply by the entry's `servings` for the whole meal.

**Shopping lines from another app**: `PUT /api/shopping/sources/:source?week=YYYY-MM-DD` replaces all lines of that source for the week (normalised to its Monday; an empty `items` clears them) and answers `{ "week": "2026-12-07", "count": 2 }`.

```json
{ "label": "Kettlebell Planner",
  "items": [ { "name": "Rolled oats", "quantity": 560, "unit": "g" }, { "name": "Banana", "quantity": 7, "unit": "pc" } ] }
```

`:source` is a slug `[a-z0-9-]{1,40}` (`kettlebell-planner`). Units are any the ingredient parser knows (`g`, `kg`, `ml`, `l`, `pc`, `slices`, …); `quantity` may be null. At most 300 items, names up to 120 characters; anything else is a 400. `GET /api/shopping/sources/:source?week=` returns `{ week, label, items }` (`label` null and `items` empty when nothing was sent). Lines with the same name and a compatible unit are summed with the recipe ingredients; `GET /api/shopping` lists each line's contributing `sources` and a per-source `count`.

## Deployment

Pushing to `main` runs the tests and publishes `ghcr.io/kgoovaer/food-planner:latest`. The homelab repo deploys it with ArgoCD from `proxmox/cluster/applications/food-planner` (see the readme there for secrets and backups). After deploying, open the app on the phone and use *Add to Home Screen* so it can act as a share target.

## Notes

- HelloFresh has no public API. The client uses the website's own `/gw/` gateway like [pyhellofresh](https://github.com/pantherale0/pyhellofresh): passwordless login, `/gw/api/customers/me/deliveries` for the box weeks, `/gw/my-deliveries/menu` for the chosen meals. Recipes come from their public hellofresh.be page through the normal scraper. The rotating refresh token is kept in the database. `HELLOFRESH_BASE_URL` / `HELLOFRESH_COUNTRY` / `HELLOFRESH_LOCALE` default to Belgium (`https://www.hellofresh.be`, `BE`, `nl-BE`).
- The Bring! integration uses Bring!'s unofficial API (same calls as the [bring-api](https://github.com/miaucl/bring-api) Python library). Item names that match Bring!'s catalog in the list's language get Bring!'s icons; the rest are added as custom items with the amount as specification.
- Ingredient editor format: one ingredient per line (`200 g kipfilet`, `1½ el olijfolie`, `2 cloves garlic, minced`); lines below a `Pantry:` line are basics you usually have at home.
- `node scripts/make-icons.ts` regenerates the PNG app icons.
- The Albert Heijn integration uses AH Belgium's unofficial mobile API (`api.ah.be`, documented by [appie-go](https://github.com/gwillem/appie-go/blob/main/doc/albertheijn_api.md)). *Shop at AH* on the shopping list opens a review screen: each unticked line gets an AH product and a number of packs (`600 g` kipfilet → 4 × 150 g). Products you confirmed before are reused per ingredient; new ones are picked by Hermes (or, without Hermes, a heuristic: name match, bought before, AH brand, no meat substitutes unless asked). You can change or skip each line; the result goes to "Mijn lijst" as products, and in the AH app you move the list into the basket and book a slot. (Adding straight to the basket needs a booked delivery slot, so the list is the reliable route.)
  - Get a token: `go run github.com/gwillem/appie-go/cmd/appie@latest --site be login`, log in in the browser, then take `refresh_token` from `~/.config/appie/config.json` and set it as `AH_REFRESH_TOKEN`.
  - AH rotates the refresh token on every use, so the app keeps the latest one in its database; the env value only seeds it. After logging in again, set the new token and restart. The CLI's copy stops working once the app has used it.

