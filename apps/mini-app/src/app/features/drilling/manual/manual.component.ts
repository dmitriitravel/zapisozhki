import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  Injectable,
  OnDestroy,
  output,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { TelegramService } from '@memo/shared/telegram';
import { Card } from '../../../core/models/interfaces';
import { OrderStore } from '../../../core/manual/order-store';
import {
  Direction,
  indexCards,
  scopeKey,
  swipe,
} from '../../../core/manual/order';
import { MemoStore } from '../../../core/store/memo-store.service';
import { StudySession } from '../../../core/study/study-session.service';
import { ToastService } from '../../../core/toast/toast.service';
import { ImageService } from '../../../core/images/image.service';
import { SpeechService } from '../../../core/speech/speech.service';
import { IconComponent } from '../../../ui/icon/icon.component';
import { BottomSheetComponent } from '../../../ui/bottom-sheet/bottom-sheet.component';

@Injectable({ providedIn: 'root' })
export class ManualPositions {
  readonly positions = signal(
    new Map<string, { id: string | null; index: number }>()
  );
  save(key: string, id: string | null, index: number) {
    this.positions.update((old) => new Map(old).set(key, { id, index }));
  }
}

@Component({
  selector: 'memo-manual',
  standalone: true,
  imports: [IconComponent, BottomSheetComponent, RouterLink],
  templateUrl: './manual.component.html',
  styleUrl: './manual.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ManualComponent implements OnDestroy {
  readonly hasActive = computed(() =>
    this.store.decks().some((d) => d.isActive)
  );
  readonly store = inject(MemoStore);
  readonly session = inject(StudySession);
  private readonly orders = inject(OrderStore);
  private readonly positions = inject(ManualPositions);
  private readonly toast = inject(ToastService);
  private readonly telegram = inject(TelegramService);
  private readonly images = inject(ImageService);
  readonly speech = inject(SpeechService);
  readonly menu = output<Card>();
  readonly addCard = output<void>();
  readonly choose = output<void>();
  readonly settings = this.store.settings;
  readonly key = computed(() => scopeKey(this.session.deckId()));
  readonly list = computed(() => {
    const { byScope, visible } = indexCards(
      this.store.cards(),
      this.store.decks()
    );
    const cards = byScope.get(this.key()) ?? [];
    const byId = new Map(cards.map((card) => [card.id, card]));
    return this.orders
      .list(this.key(), cards)
      .filter((id) => this.session.deckId() !== null || visible.has(id))
      .map((id) => byId.get(id))
      .filter((card): card is Card => !!card);
  });
  readonly index = computed(() => {
    const saved = this.positions.positions().get(this.key());
    if (!saved) return 0;
    if (saved.id === null) return this.list().length;
    const index = this.list().findIndex((c) => c.id === saved.id);
    return index === -1 ? Math.min(saved.index, this.list().length) : index;
  });
  readonly current = computed<Card | undefined>(
    () => this.list()[this.index()]
  );
  readonly back = signal(false);
  readonly busy = signal(false);
  readonly opened = signal(false);
  readonly failed = signal(false);
  readonly photo = signal<string | null>(null);
  readonly canShowPhoto = computed(
    () =>
      !!this.current()?.imageId &&
      (this.settings().showFrontImage !== false || !this.current()?.question)
  );
  readonly text = computed(
    () =>
      !this.canShowPhoto() || !this.settings().imageOnlyFront || this.failed()
  );
  readonly spoken = computed(() => {
    const c = this.current();
    return this.back() || this.settings().hearAnswer ? c?.answer : c?.question;
  });
  private gesture?: { x: number; y: number; id: number; card: string };
  private ignoreUntil = 0;
  private dead = false;
  readonly offset = signal({ x: 0, y: 0 });
  readonly drag = computed(() => {
    const { x, y } = this.offset();
    return (
      'translate(' +
      x * 0.25 +
      'px,' +
      y * 0.23 +
      'px) rotate(' +
      x * 0.018 +
      'deg)'
    );
  });
  readonly hint = computed(() => {
    const { x, y } = this.offset();
    const kind = swipe(x, y);
    return kind === 'next'
      ? 'Дальше'
      : kind === 'prev'
      ? 'Назад'
      : !this.back()
      ? ''
      : kind === 'first'
      ? 'В начало'
      : kind === 'later'
      ? 'На 10 ниже'
      : '';
  });
  constructor() {
    effect(
      () => {
        const c = this.current(),
          key = this.key(),
          index = this.index();
        const saved = this.positions.positions().get(key);
        untracked(() => {
          if (c && (saved?.id !== c.id || saved.index !== index))
            this.positions.save(key, c.id, index);
        });
      },
      { allowSignalWrites: true }
    );
    effect(
      () => {
        const c = this.current();
        this.key();
        untracked(() => {
          this.cancel();
          this.back.set(false);
          this.speech.stop();
          this.opened.set(false);
          this.photo.set(null);
          this.failed.set(false);
          if (c?.imageId) void this.loadImage(c);
        });
      },
      { allowSignalWrites: true }
    );
  }
  ngOnDestroy() {
    this.dead = true;
    this.speech.stop();
  }
  async loadImage(c: Card) {
    this.failed.set(false);
    if (!c.imageId) return;
    const image = await this.images.getDataUrl(c.imageId).catch(() => null);
    if (!this.dead && c === this.current()) {
      this.photo.set(image);
      this.failed.set(!image);
    }
  }
  flip(event?: MouseEvent) {
    if (
      this.busy() ||
      !this.current() ||
      (event?.detail && performance.now() < this.ignoreUntil)
    )
      return;
    this.speech.stop();
    this.back.update((v) => !v);
    if (this.back() && this.settings().autoSpeak && this.current()?.answer)
      this.speak();
  }
  speak() {
    const c = this.current(),
      what = this.spoken();
    if (c && what)
      this.speech.toggle(what, this.store.getDeckById(c.deckId)?.voice);
  }
  go(i: number) {
    if (this.busy() || i < 0) return;
    this.positions.save(this.key(), this.list()[i]?.id ?? null, i);
    this.opened.set(false);
    this.back.set(false);
    this.speech.stop();
  }
  async move(direction: Direction) {
    const c = this.current(),
      index = this.index(),
      deck = this.session.deckId(),
      key = this.key();
    if (!c || !this.back() || this.busy()) return;
    const next = this.list()[index + 1]?.id ?? null;
    this.busy.set(true);
    try {
      const moved = await this.orders.move(
        deck,
        c.id,
        direction,
        this.store.cards(),
        this.store.decks()
      );
      if (this.dead || key !== this.key()) return;
      const to = this.list().findIndex((x) => x.id === c.id);
      if (moved && to >= 0)
        this.toast.show('С ' + (index + 1) + '-го на ' + (to + 1) + '-е место');
      this.positions.save(key, next, index);
      this.back.set(false);
      this.speech.stop();
      this.telegram.hapticSelection();
    } catch {
      this.toast.error('Не удалось сохранить очередь. Повторите действие');
    } finally {
      this.busy.set(false);
    }
  }
  start(e: PointerEvent) {
    const card = this.current();
    if (!card || !e.isPrimary || this.busy() || e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    const text = el.querySelector('.words');
    if (
      text &&
      text.scrollHeight > text.clientHeight &&
      text.contains(e.target as Node)
    )
      return;
    this.ignoreUntil = 0;
    this.gesture = {
      x: e.clientX,
      y: e.clientY,
      id: e.pointerId,
      card: card.id,
    };
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* older WebViews */
    }
  }
  dragTo(e: PointerEvent) {
    const g = this.gesture;
    if (!g || g.id !== e.pointerId) return;
    this.offset.set({
      x: e.clientX - g.x,
      y: this.back() ? e.clientY - g.y : 0,
    });
  }
  end(e: PointerEvent) {
    const g = this.gesture;
    if (!g || g.id !== e.pointerId) return;
    const x = e.clientX - g.x,
      y = e.clientY - g.y;
    this.cancel();
    if (Math.hypot(x, y) < 9) return;
    this.ignoreUntil = performance.now() + 420;
    if (g.card !== this.current()?.id) return;
    const action = swipe(x, y);
    if (action === 'next' || action === 'prev')
      this.go(this.index() + (action === 'next' ? 1 : -1));
    else if (action && this.back()) void this.move(action);
  }
  cancel() {
    this.gesture = undefined;
    this.offset.set({ x: 0, y: 0 });
  }
}
