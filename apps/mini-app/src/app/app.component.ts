import { Location } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { TelegramService } from '@memo/shared/telegram';
import { filter } from 'rxjs';
import { VaultActivationError, VaultService } from './core/privacy/vault.service';
import { PinAttemptError, validPin } from './core/privacy/device-pin';
import { SyncService } from './core/cloud/sync.service';
import { MemoStore } from './core/store/memo-store.service';
import { TabBarComponent } from './ui/tab-bar/tab-bar.component';
import { ToastComponent } from './ui/toast/toast.component';

const ROOT_TABS: readonly string[] = ['/drilling', '/decks', '/library', '/more'];

@Component({
  selector: 'memo-root',
  standalone: true,
  imports: [RouterOutlet, TabBarComponent, ToastComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (stage()==='open' && store.isLoaded()) {
    <router-outlet />
    @if (showTabBar()) {
    <memo-tab-bar />
    } } @else if (stage()==='loading') {
    <div class="memo-loading"><div class="memo-spinner"></div></div>
    } @else {
    <main class="vault-screen">
      <section class="vault-panel">
        <div class="vault-label">MemoCards</div>
        @if (stage()==='error') { @if (activationFailed()) {
        <h1>Шифрование не подтверждено</h1>
        <p>
          Не удалось подтвердить сохранение карточек в облаке. Нажмите «Повторить» и введите тот же
          пароль. Не очищайте данные приложения.
        </p>
        } @else {
        <h1>Не удалось открыть карточки</h1>
        <p>
          Закройте другие окна MemoCards. Проверьте интернет и откройте приложение заново из
          Telegram. Не очищайте данные на устройстве.
        </p>
        }
        <button class="memo-btn memo-btn--navy" (click)="retry()">Повторить</button>
        } @else { @if (usePin()) {
        <h1>Введите PIN-код</h1>
        <p>Шесть цифр для входа на этом устройстве.</p>
        <form (submit)="$event.preventDefault(); unlock(pinInput, null)">
          <input
            #pinInput
            class="memo-vault-input pin-digits"
            aria-label="PIN-код"
            type="password"
            inputmode="numeric"
            autocomplete="off"
            maxlength="6"
            minlength="6"
            pattern="[0-9]{6}"
            required
            placeholder="••••••"
            [disabled]="busy()"
          />
          @if (failure()) {
          <p role="alert">{{ failure() }}</p>
          }
          <button type="submit" class="memo-btn memo-btn--navy" [disabled]="busy()">
            {{ busy() ? 'Проверяем…' : 'Открыть' }}
          </button>
          <button
            type="button"
            class="memo-btn memo-btn--ghost"
            [disabled]="busy()"
            (click)="switchMode(false)"
          >
            Войти по паролю
          </button>
        </form>
        } @else {
        <h1>{{ creating() ? 'Защитите карточки' : 'Открыть карточки' }}</h1>
        @if (!vault.onlineAccount) {
        <p>
          Режим браузера. Это отдельное хранилище на устройстве. Чтобы открыть свои колоды, войдите
          через бота в Telegram.
        </p>
        } @if (creating()) {
        <p>
          Придумайте пароль от 14 символов. Сохраните его в менеджере паролей. Без пароля
          восстановить карточки и новые копии нельзя.
        </p>
        @if (vault.onlineAccount) {
        <p>
          Приложение зашифрует колоды, карточки и картинки на устройстве и в облаке. Старые картинки
          в облаке будут удалены после проверки зашифрованных копий.
        </p>
        } } @else {
        <p>
          Введите пароль хранилища. Он остаётся на этом устройстве только до закрытия приложения.
        </p>
        }
        <form (submit)="$event.preventDefault(); unlock(password, repeat)">
          <label
            >Пароль хранилища
            <input
              #password
              class="memo-vault-input"
              type="password"
              required
              [autocomplete]="creating() ? 'new-password' : 'current-password'"
            />
          </label>
          <label [hidden]="!creating()"
            >Повторите пароль
            <input
              #repeat
              class="memo-vault-input"
              type="password"
              [required]="creating()"
              autocomplete="new-password"
            />
          </label>
          @if (creating()) {
          <label class="vault-saved"
            ><input type="checkbox" required /> Я сохранил пароль и понимаю, что сбросить его
            нельзя</label
          >
          } @if (failure()) {
          <p role="alert">{{ failure() }}</p>
          }
          <button type="submit" class="memo-btn memo-btn--navy" [disabled]="busy()">
            {{ busy() ? 'Проверяем данные…' : creating() ? 'Включить шифрование' : 'Открыть' }}
          </button>
          @if (vault.pinEnabled()) {
          <button
            type="button"
            class="memo-btn memo-btn--ghost"
            [disabled]="busy()"
            (click)="switchMode(true)"
          >
            Войти по PIN-коду
          </button>
          }
        </form>
        } }
      </section>
    </main>
    }
    <memo-toast />
  `,
})
export class AppComponent {
  readonly vault = inject(VaultService);
  readonly stage = signal<'loading' | 'password' | 'error' | 'open'>('loading');
  readonly usePin = signal(false);
  readonly creating = signal(false);
  readonly activationFailed = signal(false);
  readonly busy = signal(false);
  readonly failure = signal('');
  readonly store = inject(MemoStore);

  private readonly telegram = inject(TelegramService);
  private readonly sync = inject(SyncService);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly destroyRef = inject(DestroyRef);
  private readonly showTabBarState = signal(true);

  readonly showTabBar = this.showTabBarState.asReadonly();

  constructor() {
    this.telegram.init();
    void this.prepare();

    this.router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((event) => this.onNavigated(event.urlAfterRedirects));
  }

  retry(): void {
    window.location.reload();
  }

  private async prepare(): Promise<void> {
    try {
      this.creating.set(await this.vault.prepare());
      this.usePin.set(this.vault.pinEnabled());
      this.stage.set('password');
    } catch {
      this.stage.set('error');
    }
  }

  switchMode(pin: boolean): void {
    if (this.busy()) return;
    this.failure.set('');
    this.usePin.set(pin && this.vault.pinEnabled());
  }

  async unlock(input: HTMLInputElement, repeat: HTMLInputElement | null): Promise<void> {
    if (this.busy()) return;
    const password = input.value;
    if (this.usePin() && !validPin(password)) {
      this.failure.set('Введите 6 цифр.');
      return;
    }
    if (this.creating() && (password.trim().length < 14 || password !== repeat?.value)) {
      this.failure.set('Нужно не меньше 14 символов. Оба пароля должны совпадать.');
      return;
    }
    this.busy.set(true);
    this.failure.set('');
    input.value = '';
    if (repeat) repeat.value = '';
    try {
      if (this.usePin()) await this.vault.unlockWithPin(password);
      else await this.vault.unlock(password);
      await this.store.load();
      await this.sync.start();
      if (
        this.vault.onlineAccount &&
        !this.store.decks().length &&
        this.sync.status().state !== 'idle'
      ) {
        this.stage.set('error');
        return;
      }
      this.stage.set('open');
    } catch (error) {
      if (this.usePin() && !this.store.isLoaded()) {
        if (!(error instanceof PinAttemptError) || !error.remaining) this.usePin.set(false);
        this.failure.set(
          error instanceof PinAttemptError
            ? error.message
            : 'Быстрый вход недоступен. Введите пароль хранилища.'
        );
        return;
      }
      this.activationFailed.set(error instanceof VaultActivationError);
      if (this.creating() || this.store.isLoaded()) this.stage.set('error');
      else this.failure.set('Не удалось открыть данные. Проверьте пароль и соединение.');
    } finally {
      this.busy.set(false);
    }
  }

  private onNavigated(url: string): void {
    const path = url.split('?')[0];
    const isRoot = ROOT_TABS.includes(path);
    this.showTabBarState.set(isRoot);

    if (isRoot) {
      this.telegram.hideBackButton();
    } else {
      this.telegram.showBackButton(() => this.location.back());
    }
  }
}
