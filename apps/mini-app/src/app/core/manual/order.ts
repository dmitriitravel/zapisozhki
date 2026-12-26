import type { Card, Deck } from '../models/interfaces';

export const ALL = 'all';
export const scopeKey = (deck: string | null) =>
  deck === null ? ALL : 'deck/' + deck;
export type Orders = Record<string, readonly string[]>;
export type Direction = 'first' | 'later';
export type Intent =
  | { kind: 'insert' | 'remove' | 'restore'; ids: readonly string[] }
  | { kind: 'move'; card: string; direction: Direction };
export type Pending = { token: string; intent: Intent };
export interface OrderState {
  revision: number;
  ids: readonly string[];
  pending: readonly Pending[];
}
export interface StoredOrder {
  scope: string;
  sealed: string;
  dirty: boolean;
}
export const emptyOrder = (): OrderState => ({
  revision: 0,
  ids: [],
  pending: [],
});

/** Missing IDs are new cards, never ghosts. Scope membership is owned by the card table. */
export function normalize(
  saved: readonly string[],
  members: readonly Card[]
): string[] {
  const missing = new Map(members.map((card) => [card.id, card]));
  const known = saved.filter((id) => missing.delete(id));
  const recent = [...missing.values()].sort(
    (a, b) =>
      b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  return [...recent.map((c) => c.id), ...known];
}
export function indexCards(cards: readonly Card[], decks: readonly Deck[]) {
  const all: Card[] = [];
  const byScope = new Map<string, Card[]>([[ALL, all]]);
  const active = new Set(decks.filter((d) => d.isActive).map((d) => d.id));
  const visible = new Set<string>();
  for (const d of decks) byScope.set(scopeKey(d.id), []);
  for (const card of cards) {
    const list = byScope.get(scopeKey(card.deckId));
    if (!list) continue;
    list.push(card);
    all.push(card);
    if (active.has(card.deckId)) visible.add(card.id);
  }
  return { byScope, visible };
}
export function applyIntent(
  ids: readonly string[],
  intent: Intent,
  visible?: ReadonlySet<string>
): readonly string[] {
  if (intent.kind === 'restore') return intent.ids;
  if (intent.kind !== 'move') {
    const set = new Set(intent.ids);
    const rest = ids.filter((id) => !set.has(id));
    return intent.kind === 'insert' ? [...set, ...rest] : rest;
  }
  const list = visible ? ids.filter((id) => visible.has(id)) : [...ids];
  const start = list.indexOf(intent.card);
  const end =
    intent.direction === 'first' ? 0 : Math.min(start + 10, list.length - 1);
  if (start < 0 || end === start) return ids;
  list.splice(start, 1);
  list.splice(end, 0, intent.card);
  let i = 0;
  return visible ? ids.map((id) => (visible.has(id) ? list[i++] : id)) : list;
}
export function rebase(
  remote: readonly string[],
  pending: readonly Pending[],
  seen: readonly string[],
  members: readonly Card[],
  visible?: ReadonlySet<string>
) {
  const ack = new Set(seen);
  const remaining = pending.filter((p) => !ack.has(p.token));
  let ids: readonly string[] = normalize(remote, members);
  for (const entry of remaining) ids = applyIntent(ids, entry.intent, visible);
  return { ids: normalize(ids, members), pending: remaining };
}
export function swipe(x: number, y: number) {
  if (Math.abs(x) >= 56 && Math.abs(x) >= 1.5 * Math.abs(y))
    return x < 0 ? 'next' : 'prev';
  if (Math.abs(y) >= 56 && Math.abs(y) >= 1.5 * Math.abs(x))
    return y < 0 ? 'first' : 'later';
  return null;
}
