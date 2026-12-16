const ORIGIN = 'https://gemini.google.com';
const KEY = 'bridgeTask';
const BUSY = ['loading', 'sending', 'waiting'];
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(e => console.error('side panel:', e));
let debugQueue = Promise.resolve();
function log(message) {
  debugQueue = debugQueue.catch(() => {}).then(async () => {
    const { debugLog = [] } = await chrome.storage.local.get('debugLog');
    await chrome.storage.local.set({ debugLog: [...debugLog, `${new Date().toLocaleTimeString()} ${message}`].slice(-150) });
  });
  return debugQueue;
}
let queue = Promise.resolve();
function serial(fn) { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next; }
function validChatUrl(value) {
  try { const u = new URL(value); return u.origin === ORIGIN && /^\/(?:u\/\d+\/)?(?:app\/[\w-]+|gem\/[\w-]+\/[\w-]+)\/?$/.test(u.pathname); }
  catch { return false; }
}
async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !tab.url || new URL(tab.url).origin !== ORIGIN) throw new Error('请先切换到已登录的 Gemini 标签页，再打开插件');
  return tab;
}
async function updateTask(id, patch) {
  return serial(async () => {
    const task = (await chrome.storage.local.get(KEY))[KEY];
    if (!task || task.id !== id || !BUSY.includes(task.status)) return false;
    await chrome.storage.local.set({ [KEY]: { ...task, ...patch } });
    return true;
  });
}
async function ping(tabId, timeout = 25000, requireEditor = false) {
  const end = Date.now() + timeout;
  let injected = false, lastError = '', last = null;
  await log(`连接当前标签页 #${tabId}；等待内容脚本${requireEditor ? '和输入框' : ''}`);
  while (Date.now() < end) {
    try {
      last = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
      if (last?.ok && last.contentVersion !== chrome.runtime.getManifest().version) {
        await log(`页面脚本版本 ${last.contentVersion || '旧版/未知'} 与插件版本 ${chrome.runtime.getManifest().version} 不一致；请刷新 Gemini 页面`);
        return { stale: true, contentVersion: last.contentVersion || '旧版/未知' };
      }
      if (last?.ok && (!requireEditor || last.editorReady)) {
        await log(`内容脚本 v${last.contentVersion} 已连接；输入框=${last.editorReady ? '找到' : '未找到'}，草稿=${last.hasDraft ? '有' : '无'}`);
        return last;
      }
      if (last?.ok) lastError = '内容脚本已连接，但未找到输入框';
    } catch (e) {
      lastError = e.message;
      if (!injected) {
        injected = true;
        try { await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }); await log('声明式脚本未响应；已尝试注入 content.js'); }
        catch (err) { await log(`脚本注入失败：${err.message}`); }
      }
    }
    await new Promise(r => setTimeout(r, 400));
  }
  await log(`页面未就绪：${lastError || '超时'}`);
  throw new Error(`页面未就绪：${lastError || '超时'}；请展开调试区并点击检测页面`);
}
async function runTask(id, tab, mode, target, text, autoSnapshot) {
  try {
    // PING is read-only and retryable. RUN is deliberately sent at most once.
    const state = await ping(tab.id, 25000, true);
    if (state.stale) throw new Error(`页面脚本版本 ${state.contentVersion} 已过期，请刷新 Gemini 页面`);
    if (!state.editorReady) throw new Error('未找到聊天输入框，请确认已登录并等待页面加载');
    if (state.hasDraft) throw new Error('当前页面输入框有草稿，已停止以避免覆盖或丢失');
    if (state.generating) throw new Error('当前页面正在生成回复，已停止');
    const current = new URL(state.url);
    if (mode !== 'current') {
      const path = mode === 'new' ? `${current.pathname.match(/^\/u\/\d+/)?.[0] || ''}/app` : new URL(target).pathname;
      const currentAccount = current.pathname.match(/^\/u\/\d+/)?.[0] || '';
      const targetAccount = path.match(/^\/u\/\d+/)?.[0] || '';
      if (mode === 'existing' && currentAccount !== targetAccount) throw new Error('聊天链接的账号路径与当前页面不一致，请先切换账号');
      const dest = ORIGIN + path;
      if (current.pathname.replace(/\/$/, '') !== path.replace(/\/$/, '') || mode === 'new') {
        await chrome.tabs.update(tab.id, { url: dest });
        const end = Date.now() + 30000;
        while (Date.now() < end) {
          const t = await chrome.tabs.get(tab.id);
          if (t.status === 'complete' && new URL(t.url).pathname.replace(/\/$/, '') === path.replace(/\/$/, '')) break;
          await new Promise(r => setTimeout(r, 300));
        }
        const ready = await ping(tab.id, 25000, true);
        if (ready.stale) throw new Error(`页面脚本版本 ${ready.contentVersion} 已过期，请刷新 Gemini 页面`);
        if (new URL(ready.url).pathname.replace(/\/$/, '') !== path.replace(/\/$/, '')) throw new Error('目标聊天未打开，可能需要登录或没有访问权限');
        if (ready.hasDraft) throw new Error('目标聊天输入框有草稿，已停止发送');
      }
      target = dest;
    } else {
      if (!validChatUrl(state.url)) {
        if (!/^\/(?:u\/\d+\/)?app\/?$/.test(current.pathname)) throw new Error('当前页面不是 Gemini 聊天页面');
        // The Gemini home page is an unsent new conversation; use it without navigating.
        mode = 'new';
        await log('当前页是新聊天首页：直接在本页发送');
      }
      target = ORIGIN + current.pathname;
    }
    if (!await updateTask(id, { status: 'sending', target })) return;
    // A lost acknowledgement is uncertain: never resend RUN automatically.
    await log(`页面已就绪，启动任务：模式=${mode}；RUN 最多发送一次`);
    const accepted = await chrome.tabs.sendMessage(tab.id, { type: 'RUN', id, text, mode, target, autoSnapshot });
    if (!accepted?.ok) throw new Error(accepted?.error || '页面未接受任务');
  } catch (e) {
    await log(`任务失败：${e.message || e}`);
    await updateTask(id, { status: 'error', error: `${e.message || e}。如已进入发送阶段，请检查聊天，勿盲目重试。` });
  }
}
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg.type === 'START') {
    (async () => {
      const tab = await currentTab();
      if (!msg.text?.trim()) throw new Error('请输入消息');
      if (!['current', 'new', 'existing'].includes(msg.mode)) throw new Error('无效的聊天模式');
      if (msg.mode === 'existing' && !validChatUrl(msg.url)) throw new Error('请输入有效的 Gemini 聊天链接');
      const id = crypto.randomUUID();
      await serial(async () => {
        const old = (await chrome.storage.local.get(KEY))[KEY];
        if (old && BUSY.includes(old.status)) throw new Error('已有任务进行中');
        await chrome.storage.local.set({ [KEY]: { id, status: 'loading', startedAt: Date.now(), tabId: tab.id, mode: msg.mode, text: msg.text, autoSnapshot: msg.autoSnapshot === true }, debugSnapshots: [] });
      });
      void runTask(id, tab, msg.mode, msg.url, msg.text, msg.autoSnapshot === true);
      return { ok: true };
    })().then(respond, e => respond({ ok: false, error: e.message })); return true;
  }
  if (msg.type === 'SNAPSHOT') {
    serial(async () => {
      const data = await chrome.storage.local.get([KEY, 'debugSnapshots']);
      const task = data[KEY];
      if (!task || task.id !== msg.id || task.tabId !== sender.tab?.id || !task.autoSnapshot) return { ok: false };
      const snapshots = (data.debugSnapshots || []).filter(x => x.stage !== msg.stage);
      snapshots.push({ stage: msg.stage, time: new Date().toLocaleTimeString(), data: msg.data });
      await chrome.storage.local.set({ debugSnapshots: snapshots.slice(-3) });
      return { ok: true };
    }).then(respond, e => respond({ ok: false, error: e.message })); return true;
  }
  if (msg.type === 'TRACE') {
    if (sender.tab?.url?.startsWith(ORIGIN + '/') && typeof msg.message === 'string') log(`页面：${msg.message.slice(0, 400)}`).then(() => respond({ ok: true }));
    else respond({ ok: false });
    return true;
  }
  if (msg.type === 'VERIFY') {
    chrome.storage.local.get(KEY).then(data => { const task = data[KEY]; respond({ ok: !!task && task.id === msg.id && task.tabId === sender.tab?.id && BUSY.includes(task.status) }); }, () => respond({ ok: false })); return true;
  }
  if (msg.type === 'PROGRESS') {
    (async () => {
      const task = (await chrome.storage.local.get(KEY))[KEY];
      if (!task || task.id !== msg.id || task.tabId !== sender.tab?.id) return { ok: false, error: '任务已失效' };
      const allowed = ['waiting', 'done', 'error'];
      if (!allowed.includes(msg.patch?.status)) return { ok: false, error: '无效状态' };
      if (!await updateTask(msg.id, msg.patch)) return { ok: false, error: '任务已结束' };
      await log(`任务状态：${msg.patch.status}${msg.patch.error ? '；' + msg.patch.error : ''}`);
      if (msg.patch.status === 'done' && validChatUrl(msg.patch.url)) {
        const { recent = [] } = await chrome.storage.local.get('recent');
        const item = { url: msg.patch.url, title: msg.patch.title || msg.patch.url, source: '本插件' };
        await chrome.storage.local.set({ recent: [item, ...recent.filter(x => x.url !== item.url)].slice(0, 50) });
      }
      return { ok: true };
    })().then(respond, e => respond({ ok: false, error: e.message })); return true;
  }
  if (msg.type === 'VERSION_STATUS') {
    (async () => { const tab = await currentTab(); const state = await ping(tab.id, 5000); return { ok: true, contentVersion: state.contentVersion || '未知', stale: !!state.stale }; })()
      .then(respond, e => respond({ ok: false, error: e.message })); return true;
  }
  if (msg.type === 'CLEAR_DEBUG') {
    debugQueue = debugQueue.catch(() => {}).then(() => chrome.storage.local.set({ debugLog: [], debugSnapshots: [] }));
    debugQueue.then(() => respond({ ok: true }), e => respond({ ok: false, error: e.message })); return true;
  }
  if (msg.type === 'DEBUG') {
    (async () => {
      const tab = await currentTab();
      await log(`开始检测页面 #${tab.id}`);
      const state = await ping(tab.id, 5000);
      if (state.stale) throw new Error(`页面脚本版本 ${state.contentVersion} 已过期，请刷新 Gemini 页面`);
      const result = await chrome.tabs.sendMessage(tab.id, { type: 'DEBUG' });
      await log(`页面检测结束：${result?.summary || '无摘要'}`);
      return result;
    })().then(respond, async e => { await log(`页面检测失败：${e.message}`); respond({ ok: false, error: e.message }); }); return true;
  }
  if (msg.type === 'LIST') {
    (async () => { const tab = await currentTab(); const state = await ping(tab.id, 5000); if (state.stale) throw new Error(`页面脚本版本 ${state.contentVersion} 已过期，请刷新 Gemini 页面`); return chrome.tabs.sendMessage(tab.id, { type: 'LIST' }); })()
      .then(respond, e => respond({ ok: false, error: e.message })); return true;
  }
  if (msg.type === 'RESET') {
    serial(async () => {
      const task = (await chrome.storage.local.get(KEY))[KEY];
      if (task && BUSY.includes(task.status)) await chrome.storage.local.set({ [KEY]: { ...task, status: 'error', error: '已在插件中停止等待。消息可能已发送，页面可能仍在生成，请检查后再操作。' } });
    }).then(() => respond({ ok: true }), e => respond({ ok: false, error: e.message })); return true;
  }
});
