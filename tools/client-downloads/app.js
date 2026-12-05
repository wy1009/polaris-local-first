const button = document.querySelector('#sync');
const statusText = document.querySelector('#status');
const version = document.querySelector('#version');
const progress = document.querySelector('#progress');
const megabytes = bytes => (bytes / 1_000_000).toFixed(1) + ' MB';
let timer;
let requestNumber = 0;

const controls = document.querySelector('#platforms fieldset');
const choices = Array.from(controls.querySelectorAll('input'));
const save = document.querySelector('#save');
const note = document.querySelector('#selection-note');
const chosen = document.querySelector('#chosen');
let saved = [];
let busy = false;
let writing = false;

function selected() {
  return choices.filter(input => input.checked).map(input => input.value);
}
function same(a, b) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}
function buttons() {
  const draft = selected();
  const dirty = !same(draft, saved);
  save.disabled = writing || !dirty || !draft.length;
  controls.disabled = writing || !saved.length;
  button.disabled = writing || busy || dirty || !saved.length;
  button.textContent = busy ? '正在同步…' : '同步最新安装包';
}

function render(state) {
  if (!same(state.selected, saved)) {
    const changedWhileEditing = saved.length && !same(selected(), saved);
    saved = state.selected;
    for (const input of choices) input.checked = saved.includes(input.value);
    chosen.textContent = choices.filter(input => input.checked).map(input => input.parentElement.textContent.trim()).join('、');
    if (changedWhileEditing) note.textContent = '服务器的同步平台已更新，请核对当前选择。';
  }
  busy = state.busy;
  buttons();
  const current = state.current;
  const built = current?.built ? new Date(current.built).toLocaleString('zh-CN', {hour12: false}) : '';
  version.textContent = current ? ['2.0 分支', current.sha.slice(0, 8), built].filter(Boolean).join(' · ') : '服务器暂无安装包';
  statusText.textContent = state.message;
  statusText.classList.toggle('error', state.phase === 'error');
  progress.hidden = !(state.busy && state.total);
  if (!progress.hidden) {
    progress.max = state.total;
    progress.value = state.downloaded;
    statusText.textContent += ' ' + Math.round(100 * state.downloaded / state.total) + '%';
  }
  for (const link of document.querySelectorAll('[data-file]')) {
    const size = current?.files[link.dataset.file];
    link.download = link.dataset.file;
    if (size) link.href = './' + link.dataset.file;
    else link.removeAttribute('href');
    link.setAttribute('aria-disabled', String(!size));
    link.previousElementSibling.textContent = size ? megabytes(size) : '未同步';
  }
}

async function update(action = 'status') {
  if (writing) return;
  clearTimeout(timer);
  const number = ++requestNumber;
  writing = action !== 'status';
  const payload = action === 'selection' ? { selected: selected(), expected: saved } : { expected: saved };
  if (writing) buttons();
  try {
    const response = await fetch('./' + action, writing ? {
      method: 'POST', headers: {'X-Polaris-Sync': '1', 'Content-Type': 'application/json'},
      body: JSON.stringify(payload), cache: 'no-store',
    } : {cache: 'no-store'});
    if (!response.ok) {
      if (response.status === 409) {
        note.textContent = '其他设备已修改同步平台，正在刷新。';
        throw Error('请核对最新的平台选择。');
      }
      throw Error(response.status === 401 ? '登录已失效，请刷新页面重新登录。' : '无法连接下载服务。');
    }
    const state = await response.json();
    if (number !== requestNumber) return;
    render(state);
    if (action === 'selection') note.textContent = '选择已保存，下次同步时生效。';
    if (state.busy) timer = setTimeout(update, 2000);
  } catch (err) {
    if (number !== requestNumber) return;
    statusText.textContent = err.message || '读取失败，请重试。';
    statusText.classList.add('error');
    progress.hidden = true;
    // Refresh state after a lost acknowledgement without resubmitting the write.
    timer = setTimeout(update, 2000);
  } finally {
    if (number === requestNumber) { writing = false; buttons(); }
  }
}

controls.addEventListener('change', () => {
  const draft = selected();
  note.textContent = !draft.length ? '请至少选择一个平台。'
    : same(draft, saved) ? '选择保存在此服务器，下次同步时生效。' : '请保存选择，再开始同步。';
  buttons();
});
save.addEventListener('click', () => update('selection'));
button.addEventListener('click', () => update('sync'));
window.addEventListener('pageshow', () => update());
document.addEventListener('visibilitychange', () => { if (!document.hidden) update(); });
