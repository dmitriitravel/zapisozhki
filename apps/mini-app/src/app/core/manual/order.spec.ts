import { applyIntent, normalize, rebase, swipe } from './order';
import { Card } from '../models/interfaces';
const ids = Array.from({ length: 20 }, (_, i) => String(i + 1));
const cards = ids.map((id, i) => ({ id, createdAt: 20 - i } as Card));
describe('Manual queue', () => {
  it('moves ten positions without changing the original or losing adjacent cards', () => {
    const moved = applyIntent(ids, {
      kind: 'move',
      card: '3',
      direction: 'later',
    });
    expect(moved[12]).toBe('3');
    expect(moved[2]).toBe('4');
    expect(ids[2]).toBe('3');
    expect(new Set(moved)).toEqual(new Set(ids));
  });
  it('leaves hidden positions fixed and handles short/empty lists', () => {
    expect(
      applyIntent(
        ['a', 'x', 'b', 'c'],
        { kind: 'move', card: 'c', direction: 'first' },
        new Set(['a', 'b', 'c'])
      )
    ).toEqual(['c', 'x', 'a', 'b']);
    expect(
      applyIntent(ids.slice(0, 7), {
        kind: 'move',
        card: '6',
        direction: 'later',
      }).slice(-2)
    ).toEqual(['7', '6']);
    for (const list of [[], ['1']])
      expect(
        applyIntent(list, { kind: 'move', card: '1', direction: 'later' })
      ).toBe(list);
  });
  it('keeps incoming batch order and repairs legacy/duplicate entries', () => {
    expect(
      applyIntent(['c', 'd'], { kind: 'insert', ids: ['a', 'b', 'c'] })
    ).toEqual(['a', 'b', 'c', 'd']);
    expect(normalize(['2', '2', 'missing', '1'], cards.slice(0, 3))).toEqual([
      '3',
      '2',
      '1',
    ]);
    expect(normalize([], cards)).toEqual(ids);
  });
  it('replays only unconfirmed moves and cannot resurrect a deleted card', () => {
    const moves = [
      {
        token: 'sent',
        intent: {
          kind: 'move' as const,
          card: '1',
          direction: 'later' as const,
        },
      },
      {
        token: 'pending',
        intent: {
          kind: 'move' as const,
          card: '3',
          direction: 'first' as const,
        },
      },
    ];
    expect(rebase(ids, moves, ['sent'], cards).ids.slice(0, 3)).toEqual([
      '3',
      '1',
      '2',
    ]);
    expect(rebase(ids, moves, [], cards.slice(3)).ids).toEqual(ids.slice(3));
  });
  it('rejects ambiguous drags', () => {
    expect(swipe(60, 54)).toBeNull();
    expect(swipe(0, -55)).toBeNull();
    expect(swipe(1, -60)).toBe('first');
    expect(swipe(1, 70)).toBe('later');
    expect(swipe(-90, 0)).toBe('next');
    expect(swipe(80, -10)).toBe('prev');
  });
});
