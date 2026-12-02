// The AH basket of a week: each open shopping list line with a product (remembered, or suggested from AH's search)
// and a number of packs. The user reviews it in the app; sending puts the products on the AH list and remembers them.

import type { Store } from "./db.ts";
import { ingredientKey, type ShoppingAmount } from "./ingredients.ts";
import { shoppingForWeek } from "./planner.ts";
import { ah } from "./ah.ts";
import { hermesEnabled, pickAhProducts } from "./hermes.ts";
import { packsNeeded, suggestProduct, type AhProduct } from "./ahmatch.ts";

export interface BasketLine {
  key: string;
  name: string;
  amountText: string;
  product: AhProduct | null;
  quantity: number;
  remembered: boolean;
  candidates: AhProduct[];
}

interface OpenLine {
  key: string;
  name: string;
  amountText: string;
  amounts: ShoppingAmount[];
}

function openLines(store: Store, week: string): OpenLine[] {
  const view = shoppingForWeek(store, week);
  return [
    ...view.items.filter((i) => !i.checked).map((i) => ({ key: i.key, name: i.name, amountText: i.amountText, amounts: i.amounts })),
    ...view.extras
      .filter((e) => !e.checked)
      .map((e) => ({ key: `extra:${ingredientKey(e.text)}`, name: e.text, amountText: "", amounts: [] })),
  ];
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function basketProposal(store: Store, week: string): Promise<BasketLine[]> {
  const lines = openLines(store, week);
  const choices = store.getAhChoices();
  const client = ah(store);
  const unmapped = lines.filter((l) => !choices.has(l.key));
  const results = await mapLimit(unmapped, 4, (l) => client.search(l.name).catch(() => [] as AhProduct[]));
  const candidates = new Map(unmapped.map((l, i) => [l.key, results[i]]));

  let picks = new Map<string, number | null>();
  if (hermesEnabled()) {
    const requests = unmapped
      .filter((l) => candidates.get(l.key)!.length)
      .map((l) => ({ key: l.key, name: l.name, amount: l.amountText, candidates: candidates.get(l.key)!.filter((p) => p.orderable) }));
    picks = await pickAhProducts(requests).catch((err) => {
      console.warn("ah: Hermes pick failed, using heuristics:", (err as Error).message);
      return new Map<string, number | null>();
    });
  }

  return lines.map((l) => {
    const remembered = choices.get(l.key) ?? null;
    if (remembered) {
      return { ...pick(l), product: remembered, quantity: packsNeeded(l.amounts, remembered.unitSize), remembered: true, candidates: [] };
    }
    const found = candidates.get(l.key) ?? [];
    const picked = picks.has(l.key) ? (found.find((p) => p.id === picks.get(l.key)) ?? null) : suggestProduct(l.name, found);
    return { ...pick(l), product: picked, quantity: picked ? packsNeeded(l.amounts, picked.unitSize) : 0, remembered: false, candidates: found };
  });
}

function pick(l: OpenLine) {
  return { key: l.key, name: l.name, amountText: l.amountText };
}

/** Search results for one line, each with the packs that line would need. */
export async function searchForLine(store: Store, week: string, key: string, query: string) {
  const line = openLines(store, week).find((l) => l.key === key);
  const products = await ah(store).search(query, 12);
  return products.map((p) => ({ ...p, quantity: packsNeeded(line?.amounts ?? [], p.unitSize) }));
}

export interface SendLine {
  key: string;
  product: AhProduct;
  quantity: number;
}

/** Remembers every chosen product and puts those with a quantity on the AH list. */
export async function sendBasket(store: Store, lines: SendLine[]): Promise<{ products: number; packs: number }> {
  const toSend = lines.filter((l) => l.quantity > 0);
  await ah(store).addProductsToList(toSend);
  for (const l of lines) store.setAhChoice(l.key, l.product);
  return { products: toSend.length, packs: toSend.reduce((n, l) => n + l.quantity, 0) };
}
