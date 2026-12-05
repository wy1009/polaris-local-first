// The test runs in the packaged renderer. Login reloads its document.
(async () => {
  const key = 'polaris.ci.phone';
  const base = 'https://127.0.0.1:47891';
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const report = async (stage) => {
    localStorage.setItem(key, stage);
    await fetch(base + '/__test/phone-stage', {method:'POST', body:stage, mode:'no-cors'}).catch(() => {});
  };
  const visible = el => !!el?.getClientRects().length;
  const button = (label) => [...document.querySelectorAll('button, [role=tab]')].find(el => visible(el) && (el.getAttribute('aria-label') === label || el.textContent.trim() === label));
  const input = (element, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value);
    element.dispatchEvent(new Event('input', {bubbles:true}));
  };
  let submitted = false;
  let detailEntered = false;
  let selected = false;
  let spoke = false;
  for (;;) {
    await pause(350);
    if (window.Capacitor?.getPlatform() !== 'ios' || !document.querySelector('.app-shell')) continue;
    const last = localStorage.getItem(key);
    if (last === 'passed') return;
    if (last === 'phone-read') {
      if (document.body.innerText.includes('Confirmed on the server')) { await report('passed'); return; }
      button('切换到对话')?.click();
      const room = [...document.querySelectorAll('button')].find(el=>visible(el) && el.textContent.includes('Mobile fixture room'));
      room?.click();
      continue;
    }
    const address = document.querySelector('.server-form input[type=url]');
    if (visible(address)) {
      if (!submitted) {
        const form = address.closest('form');
        input(address, base); input(form.querySelector('input[type=password]'), 'simulator-login-test');
        await pause(300);
        if (!visible(address)) continue;
        submitted=true;
        await report('login-submitted');
        form.requestSubmit();
      }
      continue;
    }
    const nickname = document.querySelector('input[placeholder*="旅人"]');
    if (visible(nickname)) {
      if (nickname.value === 'mac-sync-fixture' && (last === 'phone-edited' || spoke)) {
        await report('phone-read');
        return; // Only a new renderer after simctl terminate/launch may check the reopened app.
      }
      if (last !== 'phone-edited' && !spoke) {
        spoke=true;
        input(nickname, 'phone-sync-fixture'); nickname.blur();
        await report('phone-edited');
      }
      continue;
    }
    const profile = button('打开 顾守测试 的信息页');
    if (profile && !detailEntered) { detailEntered=true; profile.click(); continue; }
    const tab = button('协作者');
    if (tab && !selected) { selected=true; tab.click(); }
  }
})().catch(() => {});
