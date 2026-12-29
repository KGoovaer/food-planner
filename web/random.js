// Random recipe pick for the "Random" chip. Kept apart from app.js (which touches the DOM) so it can be tested.

/**
 * One recipe out of `list` (the recipes matching the current filters), or null when the list is empty.
 * The previous pick is skipped so "Another one" always changes, and recipes that are already planned
 * ahead (`planned.next`) only come up when nothing else matches.
 */
export function pickRandom(list, { previousId = null, random = Math.random } = {}) {
  if (!list.length) return null;
  const others = list.length > 1 ? list.filter((r) => r.id !== previousId) : list;
  const fresh = others.filter((r) => !r.planned?.next);
  const pool = fresh.length ? fresh : others;
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
}
