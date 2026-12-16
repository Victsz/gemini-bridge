const $ = id => document.getElementById(id);
let chats = [];
let recent = [];
let task = null;
let binding = null;
let bindingMismatch = false;
let tabId = null;
let contextReady = false;
let actionPending = false;
let epoch = 0;
let contextRequest = 0;
let versionRequest = 0;
let listRequest = 0;
let debugLayout = '点击“检测当前页面”获取';
const statuses = { loading: '正在打开聊天…', sending: '正在填写并发送…', waiting: '等待 Gemini 回复…', done: '回复已获取', error: '任务未完成', uncertain: '任务结果不确定，请检查聊天'  };
const busy = () => task && ['loading', 'sending', 'waiting'].includes(task.status);

function renderSnapshots(items) {
  if (!Array.isArray(items) || !items.length) { $('debug-snapshots').textContent = '尚无自动快照（未启用、任务尚未到达页面或采集失败）'; return; }
  const stages = ['发送前', '生成中', '结束时'];
  $('debug-snapshots').textContent = stages.map(stage => {
    const item = items.find(x => x.stage === stage);
    return item ? `【${stage} ${item.time}】\n${JSON.stringify(item.data, null, 2)}` : `【${stage}】未采集（可能尚未到达此阶段或未观察到生成状态）`;
  }).join('\n\n');
}
function renderLog(log) {
  $('debug-log').textContent = Array.isArray(log) ? (log.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('\n') || '暂无日志') : (typeof log === 'string' ? log : log ? JSON.stringify(log, null, 2) : '暂无日志');
}
function renderBinding() {
  let description = '未绑定';
  if (binding) {
    if (typeof binding === 'string') description = binding;
    else description = binding.title || binding.url || binding.chatUrl || JSON.stringify(binding);
    description = `已绑定：${description}${bindingMismatch ? '（当前页面已离开绑定聊天，请返回或解绑）' : ''}`;
  }
  $('binding-status').textContent = contextReady ? (tabId == null ? '无法确定当前标签页' : description) : '正在获取当前标签页…';
  $('bind').disabled = !contextReady || tabId == null || !!binding || !!busy() || actionPending;
  $('unbind').disabled = !contextReady || tabId == null || !binding || !!busy() || actionPending;
}
function renderTask() {
  $('status').textContent = !contextReady ? '正在获取当前标签页…' : task ? (statuses[task.status] || task.status) : '暂无任务';
  $('detail').textContent = task?.error || task?.completion || (busy() ? '任务会在页面中继续执行；请勿关闭 Gemini 页面。' : '');
  $('send').disabled = !contextReady || tabId == null || !!busy() || actionPending;
  $('reset').hidden = !busy();
  $('reset').disabled = !contextReady || actionPending;
  $('reply').hidden = !task?.reply; $('reply').textContent = task?.reply || '';
  $('copy').hidden = !task?.reply;
  const completed = task?.status === 'done' && !!task?.reply;
  const safeUrl = completed && validChatLink(task.url);
  $('copy-link').hidden = !safeUrl;
  $('link-status').hidden = !completed || !!safeUrl;
  $('link-status').textContent = completed && !safeUrl ? '暂未获取到有效聊天链接' : '';
  $('chat-link').hidden = !safeUrl;
  if (safeUrl) $('chat-link').href = task.url;
  else $('chat-link').removeAttribute('href');
  renderBinding();
}
async function refreshContext() {
  const request = ++contextRequest;
  const currentEpoch = epoch;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'CONTEXT' });
    if (request !== contextRequest || currentEpoch !== epoch) return;
    if (!result?.ok) throw new Error(result?.error || '获取当前标签页状态失败');
    if (tabId !== result.tabId || task?.id !== result.task?.id) {
      $('copy').textContent = '复制回复'; $('copy-link').textContent = '复制链接';
    }
    tabId = result.tabId ?? null;
    task = result.task?.tabId === tabId ? result.task : null;
    binding = result.binding || null;
    bindingMismatch = !!result.bindingMismatch;
    contextReady = true;
    renderLog(result.log); renderSnapshots(result.snapshots); renderTask();
  } catch (e) {
    if (request !== contextRequest || currentEpoch !== epoch) return;
    contextReady = false; task = null; binding = null; tabId = null;
    renderLog(null); renderSnapshots(null); renderTask();
    $('binding-status').textContent = `状态获取失败：${e.message}`;
    $('status').textContent = '无法获取当前标签页状态';
  }
}
function switchTab() {
  epoch++; contextRequest++; listRequest++; versionRequest++;
  contextReady = false; task = null; binding = null; tabId = null; actionPending = false;
  chats = []; $('selected').textContent = ''; $('url').value = '';
  $('refresh').disabled = false; $('diagnose').disabled = false;
  debugLayout = '点击“检测当前页面”获取'; $('debug-layout').textContent = debugLayout;
  $('copy-debug').textContent = '复制调试信息';
  renderLog(null); renderSnapshots(null); renderTask(); renderChats();
  void refreshContext(); void checkVersion();
}
$('auto-snapshot').addEventListener('change', () => chrome.storage.local.set({ autoSnapshot: $('auto-snapshot').checked }));
$('version').textContent = `Spike v${chrome.runtime.getManifest().version}`;
async function checkVersion() {
  const request = ++versionRequest;
  $('page-version').textContent = '页面脚本版本：检测中…';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'VERSION_STATUS' });
    if (request !== versionRequest) return;
    $('page-version').textContent = r?.ok ? `页面脚本版本：${r.contentVersion}${r.stale ? '（版本不一致，请刷新 Gemini 页面）' : '（已连接）'}` : `页面脚本：${r?.error || '检测失败'}`;
  } catch (e) { if (request === versionRequest) $('page-version').textContent = `页面脚本：${e.message}`; }
}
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
  const request = ++listRequest;
  $('refresh').disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'LIST', tabId });
    if (request !== listRequest) return;
    chats = result.chats || [];
    $('list-note').textContent = result.note || result.error || '仅显示已加载的聊天。';
    renderChats();
  } catch (e) { if (request === listRequest) $('list-note').textContent = e.message; }
  finally { if (request === listRequest) $('refresh').disabled = false; }
}
for (const radio of document.querySelectorAll('[name=mode]')) radio.addEventListener('change', () => { $('existing').hidden = mode() !== 'existing'; if (mode() === 'existing') void refresh(); });
$('filter').addEventListener('input', renderChats);
$('url').addEventListener('input', () => { $('selected').textContent = ''; });
$('refresh').addEventListener('click', refresh);
async function runAction(message, errorTarget) {
  if (!contextReady || tabId == null || actionPending) return;
  const currentEpoch = epoch;
  actionPending = true; renderTask();
  let error = '';
  try {
    const result = await chrome.runtime.sendMessage({ ...message, tabId });
    if (currentEpoch !== epoch) return;
    if (!result?.ok) throw new Error(result?.error || '操作失败');
  } catch (e) {
    error = e.message;
  } finally {
    if (currentEpoch === epoch) {
      actionPending = false; renderTask(); await refreshContext();
      if (currentEpoch === epoch && error) $(errorTarget).textContent = error;
    }
  }
}
$('reset').addEventListener('click', () => {
  if (!contextReady || !busy()) return;
  const currentEpoch = epoch;
  if (!confirm('停止当前标签页的插件等待并解锁？这不能保证停止发送或 Gemini 生成。请先检查聊天，避免重复发送。')) return;
  if (currentEpoch === epoch && contextReady && busy()) void runAction({ type: 'RESET' }, 'detail');
});
$('bind').addEventListener('click', () => { if (!binding) void runAction({ type: 'BIND_CURRENT' }, 'binding-status'); });
$('unbind').addEventListener('click', () => { if (binding) void runAction({ type: 'UNBIND' }, 'binding-status'); });
$('send').addEventListener('click', () => {
  if (busy()) return;
  void runAction({ type: 'START', mode: mode(), url: $('url').value.trim(), text: $('text').value, autoSnapshot: $('auto-snapshot').checked }, 'detail');
});
$('copy').addEventListener('click', async () => { if (!task?.reply) return; const currentEpoch = epoch; await navigator.clipboard.writeText(task.reply); if (currentEpoch === epoch) $('copy').textContent = '已复制'; });
$('copy-link').addEventListener('click', async () => {
  if (task?.status !== 'done' || !task.reply || !validChatLink(task.url)) return;
  const currentEpoch = epoch;
  try { await navigator.clipboard.writeText(task.url); if (currentEpoch === epoch) $('copy-link').textContent = '链接已复制'; }
  catch { if (currentEpoch === epoch) { $('link-status').hidden = false; $('link-status').textContent = '复制失败，请使用“打开聊天”后手动复制地址'; } }
});
$('diagnose').addEventListener('click', async () => {
  const currentEpoch = epoch;
  void checkVersion();
  $('diagnose').disabled = true;
  $('debug-layout').textContent = '正在检测…';
  try {
    const result = await chrome.runtime.sendMessage({ type: 'DEBUG', tabId });
    if (currentEpoch !== epoch) return;
    debugLayout = result?.ok ? JSON.stringify(result.data, null, 2) : `检测失败：${result?.error || '未知错误'}`;
  } catch (e) { if (currentEpoch !== epoch) return; debugLayout = `检测失败：${e.message}`; }
  $('debug-layout').textContent = debugLayout;
  $('diagnose').disabled = false;
});
$('copy-debug').addEventListener('click', async () => {
  const currentEpoch = epoch;
  await navigator.clipboard.writeText(`当前标签页：${tabId ?? '未知'}\n自动快照（当前标签页任务）\n${$('debug-snapshots').textContent}\n\n定位过程\n${$('debug-log').textContent}\n\n手动检测页面控件布局\n${debugLayout}`);
  if (currentEpoch === epoch) $('copy-debug').textContent = '已复制';
});
$('clear-debug').addEventListener('click', async () => {
  if (!contextReady || tabId == null) return;
  const currentEpoch = epoch;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'CLEAR_DEBUG', tabId });
    if (currentEpoch !== epoch) return;
    if (!result?.ok) throw new Error(result?.error || '清空失败');
    debugLayout = '点击“检测当前页面”获取'; $('debug-layout').textContent = debugLayout;
    void refreshContext();
  } catch (e) { if (currentEpoch === epoch) $('debug-layout').textContent = `清空失败：${e.message}`; }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && ['bridgeTasks', 'chatBindings', 'debugLogs', 'debugSnapshotsByTask'].some(key => key in changes)) void refreshContext();
  if (area === 'local' && changes.recent) { recent = changes.recent.newValue || []; renderChats(); }
  if (area === 'local' && changes.autoSnapshot) $('auto-snapshot').checked = changes.autoSnapshot.newValue === true;
});
chrome.tabs.onActivated.addListener(switchTab);
chrome.windows.onFocusChanged.addListener(switchTab);
chrome.tabs.onUpdated.addListener((id, changeInfo) => { if (id === tabId && (changeInfo.url || changeInfo.status === 'loading')) switchTab(); });
chrome.storage.local.get(['recent', 'autoSnapshot']).then(data => { recent = data.recent || []; $('auto-snapshot').checked = data.autoSnapshot === true; renderChats(); });
switchTab();
