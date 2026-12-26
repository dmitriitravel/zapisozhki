import { Injectable, inject, signal } from '@angular/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AppDatabase } from '../db/app-database';
import type { Card, Deck } from '../models/interfaces';
import {
  ALL,
  applyIntent,
  emptyOrder,
  indexCards,
  Intent,
  normalize,
  Orders,
  OrderState,
  rebase,
  scopeKey,
  StoredOrder,
} from './order';

interface Prepared {
  before?: StoredOrder;
  after: StoredOrder;
  state: OrderState;
}
interface OrderWriter {
  get(key: string): Promise<StoredOrder | undefined>;
  put(value: StoredOrder): Promise<string>;
}
interface RemoteOrder {
  scope: string;
  revision: number;
  sealed: string;
}
const localKey = (scope: string) => 'queue/local/' + scope;
const remoteKey = (scope: string, revision: number) =>
  'queue/cloud/' + scope + '/' + revision;

/** Local snapshots and unconfirmed changes are sealed together. A compare-and-swap
 * inside the caller's transaction also guards against a stale network reply. */
@Injectable({ providedIn: 'root' })
export class OrderStore {
  private readonly database = inject(AppDatabase);
  private readonly rows = signal(new Map<string, OrderState>());
  readonly changes = signal(0);
  private get cipher() {
    const c = this.database.cipher;
    if (!c) throw new Error('База заблокирована');
    return c;
  }
  async load() {
    const db = await this.database.getDb();
    const rows = await db.getAll('orders');
    const values = await Promise.all(
      rows.map(async (row) => [row.scope, await this.decode(row)] as const)
    );
    this.rows.set(new Map(values));
  }
  private decode(row?: StoredOrder) {
    return row
      ? this.cipher.open<OrderState>(localKey(row.scope), row.sealed)
      : Promise.resolve(emptyOrder());
  }
  list(scope: string, members: readonly Card[]) {
    return normalize(this.rows().get(scope)?.ids ?? [], members);
  }
  export(cards: readonly Card[], decks: readonly Deck[]): Orders {
    return Object.fromEntries(
      [...indexCards(cards, decks).byScope].map(([key, list]) => [
        key,
        this.list(key, list),
      ])
    );
  }
  private async encode(
    scope: string,
    state: OrderState,
    before?: StoredOrder
  ): Promise<Prepared> {
    const sealed = await this.cipher.seal(localKey(scope), state);
    return {
      before,
      after: { scope, sealed, dirty: !!state.pending.length },
      state,
    };
  }
  private async stage(
    scope: string,
    intent: Intent,
    members?: readonly Card[],
    visible?: ReadonlySet<string>
  ) {
    const db = await this.database.getDb();
    const before = await db.get('orders', scope);
    const old = await this.decode(before);
    const previous = members ? normalize(old.ids, members) : old.ids;
    const ids = applyIntent(previous, intent, visible);
    if (intent.kind === 'move' && ids === previous) return null;
    const pending = [...old.pending, { token: crypto.randomUUID(), intent }];
    return this.encode(scope, { revision: old.revision, ids, pending }, before);
  }
  async membership(
    deckId: string,
    ids: readonly string[],
    kind: 'insert' | 'remove'
  ) {
    if (!ids.length) return [];
    const db = await this.database.getDb();
    // Pre-existing cards need a deterministic baseline even on the first insert.
    const all = await db.getAll('cards');
    const changes = await Promise.all(
      [ALL, scopeKey(deckId)].map((key) =>
        this.stage(
          key,
          { kind, ids },
          key === ALL ? all : all.filter((c) => c.deckId === deckId)
        )
      )
    );
    return changes.filter((c): c is Prepared => !!c);
  }
  async restore(
    cards: readonly Card[],
    decks: readonly Deck[],
    orders: Orders = {}
  ) {
    return Promise.all(
      [...indexCards(cards, decks).byScope].map(([scope, list]) => {
        const ids = normalize(orders[scope] ?? [], list);
        return this.encode(scope, {
          ids,
          revision: 0,
          pending: [
            { token: crypto.randomUUID(), intent: { kind: 'restore', ids } },
          ],
        });
      })
    );
  }
  async checkAndWrite(
    writer: OrderWriter,
    abort: () => void,
    changes: Prepared[]
  ) {
    const current = await Promise.all(
      changes.map((c) => writer.get(c.after.scope))
    );
    if (current.some((r, i) => r?.sealed !== changes[i].before?.sealed)) {
      abort();
      throw new Error('Очередь изменилась. Повторите действие');
    }
    await Promise.all(changes.map((c) => writer.put(c.after)));
  }
  publish(changes: Prepared[], clear = false) {
    if (!changes.length && !clear) return;
    const map = clear ? new Map<string, OrderState>() : new Map(this.rows());
    for (const c of changes) map.set(c.after.scope, c.state);
    this.rows.set(map);
    if (changes.some((c) => c.after.dirty)) this.changes.update((n) => n + 1);
  }
  private async commit(c: Prepared) {
    const db = await this.database.getDb();
    const tx = db.transaction('orders', 'readwrite');
    try {
      await this.checkAndWrite(tx.store, () => tx.abort(), [c]);
      await tx.done;
    } catch (e) {
      await tx.done.catch(() => undefined);
      throw e;
    }
    this.publish([c]);
  }
  async move(
    deck: string | null,
    card: string,
    direction: 'first' | 'later',
    cards: readonly Card[],
    decks: readonly Deck[]
  ) {
    const { byScope, visible } = indexCards(cards, decks);
    const scope = scopeKey(deck);
    const c = await this.stage(
      scope,
      { kind: 'move', card, direction },
      byScope.get(scope) ?? [],
      deck === null ? visible : undefined
    );
    if (c) await this.commit(c);
    return !!c;
  }
  private async readRemote(row: RemoteOrder) {
    const ids = await this.cipher.open<string[]>(
      remoteKey(row.scope, row.revision),
      row.sealed
    );
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string'))
      throw new Error('Повреждён порядок карточек');
    return ids;
  }
  async sync(
    client: SupabaseClient,
    cards: readonly Card[],
    decks: readonly Deck[],
    pull: boolean
  ) {
    const db = await this.database.getDb();
    const rows = await db.getAll('orders');
    if (!pull && !rows.some((r) => r.dirty)) return;
    const { byScope, visible } = indexCards(cards, decks);
    const versions: Record<string, number> = {};
    for (const row of rows) {
      const scope = row.scope;
      let prev = row;
      let state = await this.decode(row);
      const members = byScope.get(scope) ?? [];
      for (let attempt = 0; state.pending.length && attempt < 3; attempt++) {
        const ids = normalize(state.ids, members);
        const sealed = await this.cipher.seal(
          remoteKey(scope, state.revision + 1),
          ids
        );
        const { data, error } = await client.rpc('memo_order_push', {
          list_key: scope,
          base_revision: state.revision,
          snapshot: sealed,
          operations: state.pending.map((p) => p.token),
          vault_salt: this.cipher.salt,
        });
        if (error || !data)
          throw new Error(
            'Очередь сохранена на устройстве. Повторим синхронизацию'
          );
        if (data.accepted)
          state = { ids, pending: [], revision: data.revision };
        else {
          const remote = data.revision
            ? await this.readRemote({ scope, ...data })
            : [];
          const next = rebase(
            remote,
            state.pending,
            data.seen,
            members,
            scope === ALL ? visible : undefined
          );
          state = { ...next, revision: data.revision };
        }
        const change = await this.encode(scope, state, prev);
        await this.commit(change);
        prev = change.after;
      }
      if (state.pending.length) throw new Error('Обновляем порядок карточек');
      versions[scope] = state.revision;
    }
    if (!pull) return;
    const { data, error } = await client.rpc('memo_order_pull', { versions });
    if (error || !Array.isArray(data))
      throw new Error('Не удалось загрузить порядок карточек');
    for (const remote of data as RemoteOrder[]) {
      const old = await db.get('orders', remote.scope);
      if (old?.dirty || (await this.decode(old)).revision >= remote.revision)
        continue;
      const ids = await this.readRemote(remote);
      await this.commit(
        await this.encode(
          remote.scope,
          { ids, pending: [], revision: remote.revision },
          old
        )
      );
    }
  }
}
