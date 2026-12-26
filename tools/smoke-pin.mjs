// Browser-only fixture. Do not access the network, Telegram, Supabase or a user's profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const base = process.env.GITHUB_REPOSITORY?.split('/').pop() ?? 'zapisozhki';
const origin = 'http://127.0.0.1:4173';
const prefix = '/' + base + '/';
const root = resolve('dist/apps/mini-app/browser');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 375, height: 750 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') console.log(message.text().slice(0, 180));
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'telegram.org')
      return route.fulfill({ contentType: 'text/javascript', body: '' });
    if (url.origin !== origin || !url.pathname.startsWith(prefix))
      return route.abort();
    const file = resolve(
      root,
      url.pathname.slice(prefix.length) || 'index.html'
    );
    if (!file.startsWith(root + sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  const password = randomUUID();
  const pin = '047183';
  const heading = (name) =>
    page.getByRole('heading', { name, exact: true }).waitFor();
  const click = (name) =>
    page.getByRole('button', { name, exact: true }).click();
  const enter = (name, value) =>
    page.getByLabel(name, { exact: true }).fill(value);
  const pinSettings = page.locator('memo-pin-settings');
  const enabled = () =>
    pinSettings.getByText('Включён на этом устройстве').waitFor();
  const loginPin = async (code) => {
    await heading('Введите PIN-код');
    await enter('PIN-код', code);
    await click('Открыть');
  };
  await page.goto(origin + prefix + '#/more');
  await heading('Защитите карточки');
  await enter('Пароль хранилища', password);
  await enter('Повторите пароль', password);
  await page.getByRole('checkbox').check();
  await click('Включить шифрование');
  await click('Включить PIN');
  await enter('Пароль хранилища', password);
  await enter('Новый PIN-код', pin);
  await enter('Повторите PIN-код', '039162');
  await click('Сохранить PIN');
  await pinSettings.getByRole('alert').waitFor();
  await enter('Повторите PIN-код', pin);
  await click('Сохранить PIN');
  await enabled();
  await page.reload();
  await loginPin('036418');
  await page.getByRole('alert').filter({ hasText: '4' }).waitFor();
  await page.reload();
  await loginPin(pin);
  await enabled();
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth
    ),
    true
  );
  await page.reload();
  await click('Войти по паролю');
  await enter('Пароль хранилища', password);
  await click('Открыть');
  await enabled();
  await click('Изменить PIN');
  await enter('Пароль хранилища', password);
  const replacement = '831597';
  await enter('Новый PIN-код', replacement);
  await enter('Повторите PIN-код', replacement);
  await click('Сохранить PIN');
  await pinSettings
    .getByRole('button', { name: 'Отключить', exact: true })
    .waitFor();
  await page.reload();
  await loginPin(replacement);
  await enabled();
  await click('Отключить');
  await enter('Пароль хранилища', password);
  await click('Отключить PIN');
  await pinSettings.getByText('Включить PIN', { exact: true }).waitFor();
  await page.reload();
  await heading('Открыть карточки');
  assert.equal(await page.getByText('Войти по PIN-коду').count(), 0);
  await enter('Пароль хранилища', password);
  await click('Открыть');
  await click('Включить PIN');
  await enter('Пароль хранилища', password);
  await enter('Новый PIN-код', pin);
  await enter('Повторите PIN-код', pin);
  await click('Сохранить PIN');
  await enabled();
  for (let remaining = 4; remaining >= 0; remaining--) {
    await page.reload();
    await loginPin('036418');
    if (remaining > 0) {
      await page
        .getByRole('alert')
        .filter({ hasText: String(remaining) })
        .waitFor();
    }
  }
  await heading('Открыть карточки');
  await page.getByRole('alert').filter({ hasText: 'отключён' }).waitFor();
  await page.reload();
  await heading('Открыть карточки');
  await enter('Пароль хранилища', password);
  await click('Открыть');
  await pinSettings.getByText('Включить PIN', { exact: true }).waitFor();
  // Run on a phone viewport, with only the bundled example data and a disposable vault.
  const tab = (name) => page.getByRole('tab', { name, exact: true }).click();
  const link = (name) => page.getByRole('link', { name, exact: true }).click();
  const face = page.locator('memo-manual .face');
  const question = (text) => face.getByText(text, { exact: true }).waitFor();
  const rows = page.locator('memo-manual .jump');
  const drag = async (dx, dy) => {
    const box = await face.boundingBox();
    assert.ok(box);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 6 });
    await page.mouse.up();
  };
  await link('Библиотека');
  const capitals = page
    .locator('.shelf-tile')
    .filter({ hasText: 'Столицы мира' });
  await capitals.click();
  await page.locator('.peek').first().waitFor();
  await click('Добавить в мои колоды');
  await click('Открыть очередь');
  await question('Австралия');
  await face.click();
  await question('Канберра');
  await click('На 10 ниже');
  await question('Канада');
  await click('Список карточек');
  await rows.nth(10).waitFor();
  assert.match(await rows.nth(10).innerText(), /Австралия/);
  await rows.nth(2).click();
  await question('Турция');
  await click('Дальше');
  await question('Бразилия');
  await link('Тренировка');
  await question('Австралия');
  await tab('По расписанию');
  await tab('Очередь');
  await drag(-85, 3);
  await question('Канада');
  await click('Дальше');
  await question('Швейцария');
  await face.click();
  await question('Берн');
  await drag(0, 90);
  await question('Турция');
  await click('Список карточек');
  assert.match(await rows.nth(12).innerText(), /Швейцария/);
  await rows.nth(7).click();
  const moved = await face.innerText();
  await face.click();
  await drag(2, -90);
  await question('Нигерия');
  await link('Колоды');
  await click('Открыть очередь Столицы мира');
  await question('Бразилия');
  await link('Тренировка');
  await question('Нигерия');
  await page.reload();
  await heading('Открыть карточки');
  await enter('Пароль хранилища', password);
  await click('Открыть');
  await question(moved);
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth
    )
  );
  console.log(
    'Manual queue passed: library, scope independence, selection, gestures, restart.'
  );
  // A new card belongs to both lists. Editing and deleting act on the same record.
  await click('Добавить');
  await click('Новая карточка');
  const prompt = page.getByPlaceholder('Слово, фраза или вопрос');
  const solution = page.getByPlaceholder('Перевод, определение или ответ');
  await prompt.fill('Португалия');
  assert.equal(
    await page.getByRole('button', { name: 'Готово' }).isDisabled(),
    true
  );
  await solution.fill('Лиссабон');
  await click('Готово');
  await question(moved);
  await click('Список карточек');
  assert.match(await rows.first().innerText(), /Португалия/);
  await rows.first().click();
  await click('Действия с карточкой');
  await click('Редактировать');
  await solution.fill('Лиссабон, Португалия');
  await click('Готово');
  await question('Португалия');
  await link('Колоды');
  await click('Скрыть из общей ленты');
  await link('Тренировка');
  await heading('Все колоды скрыты');
  await link('Колоды');
  await click('Открыть очередь Столицы мира');
  await click('Список карточек');
  await rows.first().click();
  await question('Португалия');
  await face.click();
  await question('Лиссабон, Португалия');
  await link('Колоды');
  await click('Включить в общую ленту');
  await link('Тренировка');
  await question('Португалия');
  for (const accept of [false, true]) {
    await click('Действия с карточкой');
    page.once('dialog', (dialog) =>
      accept ? dialog.accept() : dialog.dismiss()
    );
    await click('Удалить карточку');
    await question(accept ? moved : 'Португалия');
  }
  await link('Колоды');
  await click('Открыть очередь Столицы мира');
  await question('Канада');
  await click('Список карточек');
  await rows.first().waitFor();
  assert.equal(await rows.filter({ hasText: 'Португалия' }).count(), 0);
  await rows.first().click();
  const controls = await page
    .getByRole('button', { name: 'Дальше' })
    .boundingBox();
  const bar = await page.locator('memo-tab-bar').boundingBox();
  assert.ok(controls && bar && controls.y + controls.height <= bar.y);
  console.log(
    'Manual queue passed: new card, editing, hidden decks, cancellation and deletion.'
  );
  assert.deepEqual(errors, []);
  console.log(
    'PIN setup, mismatch, retry, browser restart, password fallback, change, removal and five-attempt limit passed.'
  );
} finally {
  await browser.close();
}
