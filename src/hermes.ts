// Hermes (the homelab's agent, OpenAI-compatible API server) picks AH products for shopping list lines.
// HERMES_URL (e.g. http://192.168.0.27:8642) and HERMES_API_KEY. Without them the heuristic in ahmatch.ts is used.

export interface PickRequest {
  key: string;
  name: string;
  amount: string;
  candidates: { id: number; title: string; unitSize: string; price: number | null; previouslyBought: boolean }[];
}

const SYSTEM =
  "You do the grocery shopping for a home cook in Belgium at Albert Heijn. For each recipe ingredient, pick the candidate " +
  "product a cook would buy for it: the plain ingredient rather than a ready meal, sauce or substitute (no plant-based " +
  "alternatives unless asked), a sensible pack size for the amount, and prefer products bought before. Use null when no " +
  'candidate is that ingredient. Do not use tools. Reply with only JSON: {"picks":[{"key":string,"productId":number|null}]}, ' +
  "one entry per key.";

export function hermesEnabled(): boolean {
  return Boolean(process.env.HERMES_URL && process.env.HERMES_API_KEY);
}

/** Pulls {"picks": [...]} out of a reply that may wrap the JSON in prose or a code fence. */
export function parsePicks(text: string): Map<string, number | null> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Hermes reply has no JSON");
  const data = JSON.parse(text.slice(start, end + 1)) as { picks?: { key?: unknown; productId?: unknown }[] };
  const picks = new Map<string, number | null>();
  for (const p of data.picks ?? []) {
    if (typeof p.key !== "string") continue;
    picks.set(p.key, Number.isInteger(p.productId) ? (p.productId as number) : null);
  }
  return picks;
}

/** key → chosen product id (null: none fits). Keys Hermes leaves out are missing from the map. */
export async function pickAhProducts(requests: PickRequest[]): Promise<Map<string, number | null>> {
  if (requests.length === 0 || !hermesEnabled()) return new Map();
  const res = await fetch(`${process.env.HERMES_URL!.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.HERMES_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "hermes-agent",
      stream: false,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: JSON.stringify(requests) },
      ],
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`Hermes chat completions: HTTP ${res.status}`);
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return parsePicks(body.choices?.[0]?.message?.content ?? "");
}
