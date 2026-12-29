export interface Pickable {
  id: number;
  planned?: { next?: string | null; last?: string | null } | null;
}

export function pickRandom<T extends Pickable>(list: T[], options?: { previousId?: number | null; random?: () => number }): T | null;
