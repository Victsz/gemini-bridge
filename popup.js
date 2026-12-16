const $ = id => document.getElementById(id);
let chats = [];
let recent = [];
let task = null;
let debugLayout = '点击“检测当前页面”获取';
function renderSnapshots(items) {
  if (!items?.length) { $('debug-snapshots').textContent = '尚无自动快照（未启用、任务尚未到达页面或采集失败）'; return; }
  const stages = ['发送前', '生成中', '结束时'];
  $('debug-snapshots').textContent = stages.map(stage => {
    const item = items.find(x => x.stage === stage);
    return item ? `【${stage} ${item.time}】\n${JSON.stringify(item.data, null, 2)}` : `【${stage}】未采集（可能尚未到达此阶段或未观察到生成状态）`;
  }).join('\n\n');
}
$('auto-snapshot').addEventListener('change', () => chrome.storage.local.set({ autoSnapshot: $('auto-snapshot').checked }));
$('version').textContent = `Spike v${chrome.runtime.getManifest().version}`;
async function checkVersion() {
  $('page-version').textContent = '页面脚本版本：检测中…';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'VERSION_STATUS' });
    $('page-version').textContent = r.ok ? `页面脚本版本：${r.contentVersion}${r.stale ? '（版本不一致，请刷新 Gemini 页面）' : '（已连接）'}` : `页面脚本：${r.error}`;
  } catch (e) { $('page-version').textContent = `页面脚本：${e.message}`; }
}
checkVersion();
chrome.tabs.onActivated.addListener(() => { void checkVersion(); });
const statuses = { loading: '正在打开聊天…', sending: '正在填写并发送…', waiting: '等待 Gemini 回复…', done: '回复已获取', error: '任务未完成' };
const busy = () => task && ['loading', 'sending', 'waiting'].includes(task.status);

function mode() { return document.querySelector('[name=mode]:checked').value; }
function validChatLink(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://gemini.google.com' && /^\/(?:u\/\d+\/)?(?:app\/[\w-]+|gem\/[\w-]+\/[\w-]+)\/?$/.test(url.pathname);
  } catch { return false; }
}
function renderChats() {
  const q = $('filter').value.trim().toLocaleLowerCase();
  const items = new Map();
  for (const x of [...recent, ...chats]) if (!items.has(x.url)) items.set(x.url, x);
  const filtered = [...items.values()].filter(x => x.title.toLocaleLowerCase().includes(q));
  $('chats').replaceChildren();
  for (const item of filtered) {
    const button = document.createElement('button'); button.className = 'chat'; button.type = 'button';
    const title = document.createElement('span'); title.textContent = item.title;
    const meta = document.createElement('small'); meta.textContent = `${item.source} · ${item.url}`;
    button.append(title, meta);
    button.addEventListener('click', () => { $('url').value = item.url; $('selected').textContent = `已选择：${item.title}`; });
    $('chats').append(button);
  }
  if (!filtered.length) $('chats').textContent = '没有匹配项；可刷新或直接粘贴链接。';
}
async function refresh() {
  $('refresh').disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'LIST' });
    chats = result.chats || [];
    $('list-note').textContent = result.note || result.error || '仅显示已加载的聊天。';
    renderChats();
  } catch (e) { $('list-note').textContent = e.message; }
  finally { $('refresh').disabled = false; }
}
function renderTask() {
  $('status').textContent = task ? (statuses[task.status] || task.status) : '暂无任务';
  $('detail').textContent = task?.error || task?.completion || (busy() ? '任务会在页面中继续执行；请勿关闭 Gemini 页面。' : '');
  $('send').disabled = !!busy();
  $('reset').hidden = !busy();
  $('reply').hidden = !task?.reply; $('reply').textContent = task?.reply || '';
  $('copy').hidden = !task?.reply;
  const completed = task?.status === 'done' && !!task?.reply;
  const safeUrl = completed && validChatLink(task.url);
  $('copy-link').hidden = !safeUrl;
  $('link-status').hidden = !completed || !!safeUrl;
  $('link-status').textContent = completed && !safeUrl ? '暂未获取到有效聊天链接' : '';
  $('chat-link').hidden = !safeUrl;
  if (safeUrl) $('chat-link').href = task.url;
}
for (const radio of document.querySelectorAll('[name=mode]')) radio.addEventListener('change', () => { $('existing').hidden = mode() !== 'existing'; if (mode() === 'existing') refresh(); });
$('filter').addEventListener('input', renderChats);
$('url').addEventListener('input', () => { $('selected').textContent = ''; });
$('refresh').addEventListener('click', refresh);
$('reset').addEventListener('click', async () => {
  if (!confirm('停止插件等待并解锁？这不能保证停止发送或 Gemini 生成。请先检查聊天，避免重复发送。')) return;
  await chrome.runtime.sendMessage({ type: 'RESET' });
});
$('send').addEventListener('click', async () => {
  $('send').disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'START', mode: mode(), url: $('url').value.trim(), text: $('text').value, autoSnapshot: $('auto-snapshot').checked });
    if (!result?.ok) { $('status').textContent = result?.error || '启动失败'; $('send').disabled = false; }
  } catch (e) { $('status').textContent = e.message; $('send').disabled = false; }
});
$('copy').addEventListener('click', async () => { await navigator.clipboard.writeText(task.reply); $('copy').textContent = '已复制'; });
$('copy-link').addEventListener('click', async () => {
  if (task?.status !== 'done' || !task.reply || !validChatLink(task.url)) return;
  try { await navigator.clipboard.writeText(task.url); $('copy-link').textContent = '链接已复制'; }
  catch { $('link-status').hidden = false; $('link-status').textContent = '复制失败，请使用“打开聊天”后手动复制地址'; }
});
$('diagnose').addEventListener('click', async () => {
  void checkVersion();
  $('diagnose').disabled = true;
  $('debug-layout').textContent = '正在检测…';
  try {
    const result = await chrome.runtime.sendMessage({ type: 'DEBUG' });
    debugLayout = result?.ok ? JSON.stringify(result.data, null, 2) : `检测失败：${result?.error || '未知错误'}`;
  } catch (e) { debugLayout = `检测失败：${e.message}`; }
  $('debug-layout').textContent = debugLayout;
  $('diagnose').disabled = false;
});
$('copy-debug').addEventListener('click', async () => {
  await navigator.clipboard.writeText(`自动快照（最近一次任务）\n${$('debug-snapshots').textContent}\n\n定位过程\n${$('debug-log').textContent}\n\n手动检测页面控件布局\n${debugLayout}`);
  $('copy-debug').textContent = '已复制';
});
$('clear-debug').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_DEBUG' });
  debugLayout = '点击“检测当前页面”获取'; $('debug-layout').textContent = debugLayout;
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.bridgeTask) { const next = changes.bridgeTask.newValue; if (next?.id !== task?.id) $('copy-link').textContent = '复制链接'; task = next; renderTask(); }
  if (changes.recent) { recent = changes.recent.newValue || []; renderChats(); }
  if (changes.debugLog) $('debug-log').textContent = (changes.debugLog.newValue || []).join('\n') || '暂无日志';
  if (changes.debugSnapshots) renderSnapshots(changes.debugSnapshots.newValue);
});
chrome.storage.local.get(['bridgeTask', 'recent', 'debugLog', 'debugSnapshots', 'autoSnapshot']).then(data => { task = data.bridgeTask; recent = data.recent || []; $('auto-snapshot').checked = data.autoSnapshot === true; $('debug-log').textContent = (data.debugLog || []).join('\n') || '暂无日志'; renderSnapshots(data.debugSnapshots); renderTask(); renderChats(); });
