import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { VaultService } from '../../core/privacy/vault.service';
import { validPin } from '../../core/privacy/device-pin';
import { ToastService } from '../../core/toast/toast.service';

@Component({
  selector: 'memo-pin-settings',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="memo-section" aria-label="Быстрый вход">
      <div class="memo-section__title">Безопасность</div>
      <div class="memo-row memo-row--static">
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
        >
          <rect x="5" y="10" width="14" height="11" rx="3" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
        </svg>
        <div class="memo-row__body">
          <div class="memo-row__title">Вход по PIN-коду</div>
          <div class="memo-row__subtitle">
            {{
              enabled() ? 'Включён на этом устройстве' : '6 цифр вместо пароля на этом устройстве'
            }}
          </div>
        </div>
      </div>
      @if (!mode()) {
      <div class="pin-actions">
        <button
          class="memo-btn memo-btn--secondary memo-btn--small"
          type="button"
          (click)="start('edit')"
        >
          {{ enabled() ? 'Изменить PIN' : 'Включить PIN' }}
        </button>
        @if(enabled()){
        <button
          class="memo-btn memo-btn--ghost memo-btn--small"
          type="button"
          (click)="start('remove')"
        >
          Отключить
        </button>
        }
      </div>
      } @else {
      <form (submit)="$event.preventDefault(); save($event)">
        <p>
          {{
            mode() === 'remove'
              ? 'Для отключения PIN подтвердите пароль хранилища.'
              : 'После 5 ошибок быстрый вход отключится. Для входа на другом устройстве и восстановления копий сохраните основной пароль.'
          }}
        </p>
        <label
          >Пароль хранилища
          <input
            class="memo-vault-input"
            name="password"
            autocomplete="current-password"
            type="password"
            required
          />
        </label>
        @if(mode()==='edit'){
        <label
          >Новый PIN-код
          <input
            class="memo-vault-input pin-digits"
            name="pin"
            type="password"
            inputmode="numeric"
            autocomplete="off"
            required
            minlength="6"
            maxlength="6"
            pattern="[0-9]{6}"
          />
        </label>
        <label
          >Повторите PIN-код
          <input
            class="memo-vault-input pin-digits"
            name="confirmation"
            type="password"
            inputmode="numeric"
            autocomplete="off"
            required
            minlength="6"
            maxlength="6"
            pattern="[0-9]{6}"
          />
        </label>
        } @if(error()){
        <p role="alert">{{ error() }}</p>
        }
        <button type="submit" class="memo-btn memo-btn--navy" [disabled]="busy()">
          {{ busy() ? 'Проверяем…' : mode() === 'remove' ? 'Отключить PIN' : 'Сохранить PIN' }}
        </button>
        <button
          type="button"
          [disabled]="busy()"
          class="memo-btn memo-btn--ghost"
          (click)="start(null)"
        >
          Отмена
        </button>
      </form>
      }
    </section>
  `,
  styles: [
    `
      :host {
        display: block;
      }
      svg {
        color: var(--memo-accent);
        flex: none;
      }
      .pin-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        padding: 8px 16px 16px;
      }
      .pin-actions button {
        flex: 1 0 auto;
      }
      form {
        display: grid;
        gap: 14px;
        padding: 14px 16px;
      }
      label {
        font-size: 14px;
        font-weight: 500;
      }
      p {
        color: var(--memo-hint);
        font-size: 14px;
        line-height: 1.4;
        margin: 0;
      }
      p[role='alert'] {
        color: var(--memo-destructive);
      }
    `,
  ],
})
export class PinSettingsComponent {
  private readonly vault = inject(VaultService);
  private readonly toast = inject(ToastService);
  readonly enabled = this.vault.pinEnabled;
  readonly mode = signal<'edit' | 'remove' | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');

  start(mode: 'edit' | 'remove' | null): void {
    this.error.set('');
    this.mode.set(mode);
  }

  async save(event: Event): Promise<void> {
    if (this.busy() || !this.mode()) return;
    const form = event.currentTarget as HTMLFormElement;
    const values = new FormData(form);
    const password = String(values.get('password') ?? '');
    const pin = String(values.get('pin') ?? '');
    const removing = this.mode() === 'remove';
    this.error.set('');
    if (!removing && (!validPin(pin) || pin !== values.get('confirmation'))) {
      this.error.set('Введите одинаковый код из 6 цифр в оба поля.');
      return;
    }
    if (
      !removing &&
      (/^(\d)\1{5}$/.test(pin) ||
        '0123456789012345'.includes(pin) ||
        '9876543210987654'.includes(pin))
    ) {
      this.error.set('Выберите код без простых последовательностей и повторов одной цифры.');
      return;
    }
    this.busy.set(true);
    form.reset();
    try {
      if (removing) await this.vault.disablePin(password);
      else await this.vault.setPin(password, pin);
      this.start(null);
      this.toast.success(removing ? 'Вход по PIN отключён' : 'PIN сохранён на этом устройстве');
    } catch (e) {
      this.error.set(
        e instanceof Error && !(e instanceof DOMException)
          ? e.message
          : 'Не удалось изменить PIN. Используйте пароль хранилища.'
      );
    } finally {
      this.busy.set(false);
    }
  }
}
