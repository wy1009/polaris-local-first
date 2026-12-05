// Drives only the rendered controls of the disposable simulator build. The retail bundle and API handler are untouched.
(async () => {
  const base = 'https://127.0.0.1:47891';
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const key = 'polaris.ci.phone';
  const report = (stage) => {
    localStorage.setItem(key, stage);
    void fetch(base + '/__test/phone-stage', { method: 'POST', body: stage, mode: 'no-cors' }).catch(() => {});
  };
  const wait = async (read, description, ms = 80000) => {
    const until = Date.now() + ms;
    do {
      const result = read();
      if (result) return result;
      await pause(200);
    } while (Date.now() < until);
    throw Error(description);
  };
  const button = (label) => [...document.querySelectorAll('button, [role=tab]')].find(el => el.getClientRects().length && (el.getAttribute('aria-label') === label || el.textContent.trim() === label));
  const input = (element, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value);
    element.dispatchEvent(new Event('input', {bubbles: true}));
  };
  try {
    const prior = localStorage.getItem(key);
    await wait(() => window.Capacitor?.getPlatform() === 'ios' && document.querySelector('.app-shell'), 'boot');
    if (prior === 'phone-read') {
      await wait(() => button('切换到对话') || document.body.innerText.includes('Confirmed on the server'), 'relaunch');
      button('切换到对话')?.click();
      await wait(() => document.body.innerText.includes('Confirmed on the server'), 'saved conversation');
      report('passed');
      return;
    }
    if (prior !== 'login-submitted') {
      const address = await wait(() => document.querySelector('.server-form input[type=url]'), 'login form');
      report('login-ready');
      const form = address.closest('form');
      input(address, base);
      input(form.querySelector('input[type=password]'), 'simulator-login-test');
      await pause(250);
      report('login-submitted');
      form.requestSubmit();
    }
    const tab = await wait(() => !document.querySelector('.server-form input[type=url]') && button('协作者'), 'workspace after login');
    tab.click();
    (await wait(() => button('打开 顾守测试 的信息页'), 'profile entry')).click();
    const nickname = await wait(() => document.querySelector('input[placeholder*="旅人"]'), 'profile field');
    input(nickname, 'phone-sync-fixture');
    nickname.blur();
    report('phone-edited');
    await wait(() => document.querySelector('input[placeholder*="旅人"]')?.value === 'mac-sync-fixture', 'Mac edit', 100000);
    report('phone-read');
  } catch (error) {
    report('failed-' + String(error.message).slice(0,65));
  }
})();
