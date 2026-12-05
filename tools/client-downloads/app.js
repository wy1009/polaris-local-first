const button = document.querySelector('#sync');
const statusText = document.querySelector('#status');
const version = document.querySelector('#version');
const progress = document.querySelector('#progress');
const megabytes = bytes => (bytes / 1_000_000).toFixed(1) + ' MB';
let timer;
let requestNumber = 0;

function render(state) {
  button.disabled = state.busy;
  button.textContent = state.busy ? '正在同步…' : '同步最新安装包';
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
    if (size) link.href = './' + link.dataset.file;
    else link.removeAttribute('href');
    link.setAttribute('aria-disabled', String(!size));
    link.previousElementSibling.textContent = size ? megabytes(size) : '';
  }
}

async function update(start = false) {
  clearTimeout(timer);
  const number = ++requestNumber;
  if (start) { button.disabled = true; statusText.textContent = '正在提交同步请求…'; }
  try {
    const response = await fetch(start ? './sync' : './status', start ? {
      method: 'POST', headers: {'X-Polaris-Sync': '1'}, cache: 'no-store',
    } : {cache: 'no-store'});
    if (!response.ok) throw Error(response.status === 401 ? '登录已失效，请刷新页面重新登录。' : '无法连接下载服务。');
    const state = await response.json();
    if (number !== requestNumber) return;
    render(state);
    if (state.busy) timer = setTimeout(update, 2000);
  } catch (err) {
    if (number !== requestNumber) return;
    statusText.textContent = err.message || '读取失败，请重试。';
    statusText.classList.add('error');
    button.disabled = false;
    button.textContent = '同步最新安装包';
    progress.hidden = true;
    // Query state after a lost acknowledgement without submitting a second job.
    timer = setTimeout(update, 8000);
  }
}

button.addEventListener('click', () => update(true));
window.addEventListener('pageshow', () => update());
document.addEventListener('visibilitychange', () => { if (!document.hidden) update(); });
