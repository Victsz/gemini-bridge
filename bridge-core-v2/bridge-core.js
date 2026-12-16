/* Shared task and chat binding core. No DOM or transport-specific logic. */
(() => {
  const ORIGIN = 'https://gemini.google.com';
  const BUSY = new Set(['loading', 'sending', 'waiting']);
  const KEYS = ['bridgeTasks', 'chatBindings', 'debugLogs', 'debugSnapshotsByTask'];
  let serialQueue = Promise.resolve();
  const serial = fn => { const p = serialQueue.then(fn, fn); serialQueue = p.catch(() => {}); return p; };
  const read = async () => {
    const data = await chrome.storage.session.get(KEYS);
    return { bridgeTasks: data.bridgeTasks || {}, chatBindings: data.chatBindings || {}, debugLogs: data.debugLogs || {}, debugSnapshotsByTask: data.debugSnapshotsByTask || {} };
  };
  const waiters = new Map();
  const listeners = new Set();
  const notify = task => { for (const fn of listeners) { try { fn(task); } catch {} } };
  function chatKey(value) {
    try {
      const u = new URL(value);
      if (u.origin !== ORIGIN) return null;
      const m = u.pathname.match(/^\/(?:u\/\d+\/)?(?:app\/([\w-]+)|gem\/([\w-]+)\/([\w-]+))\/?$/);
      // Ignore account prefix conservatively: never bind the same ID in two tabs.
      return m ? `chat:${m[1] || m[3]}` : null;
    } catch { return null; }
  }
  const homePath = path => /^\/(?:u\/\d+\/)?app\/?$/.test(path);
  const tabBinding = (bindings, tabId) => Object.entries(bindings).find(([, value]) => value.tabId === tabId) || null;
  const error = (code, message) => Object.assign(new Error(message), { code });
  async function log(tabId, message) {
    return serial(async () => {
      const d = await read(); const k = String(tabId);
      d.debugLogs[k] = [...(d.debugLogs[k] || []), `${new Date().toLocaleTimeString()} ${message}`].slice(-150);
      await chrome.storage.session.set({ debugLogs: d.debugLogs });
    });
  }
  async function bind(tabId, url, taskId) {
    const key = chatKey(url);
    if (!key) throw error('INVALID_CHAT', '无法确认聊天身份，未绑定');
    return serial(async () => {
      const d = await read();
      if (taskId && (!d.bridgeTasks[tabId] || d.bridgeTasks[tabId].id !== taskId || !BUSY.has(d.bridgeTasks[tabId].status))) throw error('TASK_INACTIVE', '任务已结束');
      if (!taskId && BUSY.has(d.bridgeTasks[tabId]?.status)) throw error('TAB_BUSY', '任务进行中，不能手动绑定');
      const current = tabBinding(d.chatBindings, tabId);
      if (current && current[0] !== key) throw error('TAB_ALREADY_BOUND', '标签页已绑定其他聊天，请先解绑');
      if (d.chatBindings[key] && d.chatBindings[key].tabId !== tabId) throw error('CHAT_ALREADY_BOUND', '此聊天已绑定到其他标签页');
      d.chatBindings[key] = { tabId, url: new URL(url).origin + new URL(url).pathname };
      await chrome.storage.session.set({ chatBindings: d.chatBindings });
      return { key, ...d.chatBindings[key] };
    });
  }
  async function update(tabId, id, patch) {
    const task = await serial(async () => {
      const d = await read(), old = d.bridgeTasks[tabId];
      if (!old || old.id !== id || !BUSY.has(old.status)) return null;
      const next = { ...old, ...patch };
      d.bridgeTasks[tabId] = next;
      await chrome.storage.session.set({ bridgeTasks: d.bridgeTasks });
      return next;
    });
    if (!task) return false;
    notify(task);
    if (!BUSY.has(task.status)) {
      const done = waiters.get(id); waiters.delete(id); if (done) done(task);
    }
    return true;
  }
  async function ping(tabId, timeout = 25000, requireEditor = false) {
    const end = Date.now() + timeout; let injected = false, lastError = '';
    await log(tabId, `连接标签页 #${tabId}${requireEditor ? '，等待输入框' : ''}`);
    while (Date.now() < end) {
      let r;
      try { r = await chrome.tabs.sendMessage(tabId, { type: 'PING' }); }
      catch (e) {
        lastError = e.message;
        if (!injected) {
          injected = true;
          try { await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }); await log(tabId, '已尝试注入内容脚本'); }
          catch (err) { await log(tabId, `注入失败：${err.message}`); }
        }
      }
      if (r?.ok) {
        if (r.contentVersion !== chrome.runtime.getManifest().version) throw error('STALE_SCRIPT', `页面脚本版本 ${r.contentVersion || '未知'} 已过期，请刷新页面`);
        if (!requireEditor || r.editorReady) return r;
        lastError = '未找到输入框';
      }
      await new Promise(r => setTimeout(r, 400));
    }
    throw error('PAGE_NOT_READY', `页面未就绪：${lastError || '超时'}`);
  }
  async function run(task) {
    const { id, tabId, text, target, autoSnapshot } = task;
    try {
      const state = await ping(tabId, 25000, true);
      if (state.hasDraft) throw error('DRAFT', '当前页面有草稿，请先处理');
      if (state.generating) throw error('GENERATING', '当前页面正在生成回复');
      const current = new URL(state.url);
      if (current.pathname.replace(/\/$/, '') !== task.initialPath.replace(/\/$/, '')) throw error('PAGE_CHANGED', '请求开始后页面已切换，请重新操作');
      let mode = target.kind, dest;
      if (mode === 'current') {
        if (chatKey(state.url)) { dest = ORIGIN + current.pathname; await bind(tabId, dest, id); }
        else if (homePath(current.pathname)) { const d = await read(); if (tabBinding(d.chatBindings, tabId)) throw error('TAB_ALREADY_BOUND', '标签页已绑定聊天，请先解绑再新建'); mode = 'new'; dest = ORIGIN + current.pathname; }
        else throw error('INVALID_PAGE', '当前页面不是聊天页');
      } else if (mode === 'url') {
        if (!chatKey(target.url)) throw error('INVALID_CHAT', '聊天链接无效');
        const wanted = new URL(target.url);
        const a = current.pathname.match(/^\/u\/\d+/)?.[0] || '';
        const b = wanted.pathname.match(/^\/u\/\d+/)?.[0] || '';
        if (a !== b) throw error('ACCOUNT_MISMATCH', '聊天链接的账号路径与当前页面不一致');
        dest = ORIGIN + wanted.pathname;
        await bind(tabId, dest, id);
        mode = 'existing';
      } else if (mode === 'new') {
        const d = await read();
        if (tabBinding(d.chatBindings, tabId)) throw error('TAB_ALREADY_BOUND', '标签页已绑定聊天，请先解绑再新建');
        dest = ORIGIN + (current.pathname.match(/^\/u\/\d+/)?.[0] || '') + '/app';
      } else throw error('INVALID_TARGET', '未知聊天目标');
      if (current.pathname.replace(/\/$/, '') !== new URL(dest).pathname.replace(/\/$/, '') || (target.kind === 'new')) {
        if (!await verify(tabId, id)) return;
        const tabBeforeNavigation = await chrome.tabs.get(tabId);
        if (!tabBeforeNavigation.url || new URL(tabBeforeNavigation.url).pathname.replace(/\/$/, '') !== current.pathname.replace(/\/$/, '')) throw error('PAGE_CHANGED', '跳转前页面已变化，已停止');
        if (!await verify(tabId, id)) return;
        await chrome.tabs.update(tabId, { url: dest });
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          const tab = await chrome.tabs.get(tabId);
          if (tab.status === 'complete' && new URL(tab.url).pathname.replace(/\/$/, '') === new URL(dest).pathname.replace(/\/$/, '')) break;
          await new Promise(r => setTimeout(r, 300));
        }
        const ready = await ping(tabId, 25000, true);
        if (new URL(ready.url).pathname.replace(/\/$/, '') !== new URL(dest).pathname.replace(/\/$/, '')) throw error('NAVIGATION', '目标聊天未打开');
        if (ready.hasDraft) throw error('DRAFT', '目标聊天有草稿，请先处理');
      }
      if (!await update(tabId, id, { status: 'sending', targetUrl: dest, lastHeartbeat: Date.now() })) return;
      await log(tabId, `准备完成，启动页面任务：${mode}`);
      const accepted = await chrome.tabs.sendMessage(tabId, { type: 'RUN', id, text, mode, target: dest, autoSnapshot });
      if (!accepted?.ok) throw error('NOT_ACCEPTED', accepted?.error || '页面未接受任务');
    } catch (e) {
      await log(tabId, `任务中断：${e.message}`);
      // If RUN was dispatched, a broken message channel cannot prove that it was not sent.
      const d = await read(), t = d.bridgeTasks[tabId];
      const uncertain = t?.status === 'sending' || t?.status === 'waiting';
      await update(tabId, id, { status: uncertain ? 'uncertain' : 'error', errorCode: e.code || 'PAGE_ERROR', error: `${e.message}${uncertain ? '；消息可能已发送，请检查聊天' : ''}` });
    }
  }
  async function begin(request) {
    const { tabId, target, text } = request;
    if (!Number.isInteger(tabId) || !text?.trim() || !target || !['current', 'new', 'url'].includes(target.kind)) throw error('INVALID_REQUEST', '请求参数无效');
    const tab = await chrome.tabs.get(tabId);
    if (!tab.url || new URL(tab.url).origin !== ORIGIN) throw error('INVALID_TAB', '请先切换到 Gemini 标签页');
    const task = await serial(async () => {
      const d = await read(), previous = d.bridgeTasks[tabId];
      const binding = tabBinding(d.chatBindings, tabId);
      if (binding && chatKey(tab.url) !== binding[0]) throw error('BINDING_MISMATCH', '页面已离开绑定的聊天，请先解绑或返回该聊天');
      if (previous && BUSY.has(previous.status)) throw error('TAB_BUSY', '当前标签页已有任务');
      const task = { id: crypto.randomUUID(), tabId, status: 'loading', startedAt: Date.now(), lastHeartbeat: Date.now(), initialPath: new URL(tab.url).pathname, target, text, autoSnapshot: request.autoSnapshot === true };
      d.bridgeTasks[tabId] = task;
      if (previous) delete d.debugSnapshotsByTask[previous.id];
      await chrome.storage.session.set({ bridgeTasks: d.bridgeTasks, debugSnapshotsByTask: d.debugSnapshotsByTask });
      return task;
    });
    let resolve; const result = new Promise(r => { resolve = r; }); waiters.set(task.id, resolve);
    notify(task); void run(task);
    return { taskId: task.id, result };
  }
  async function sendMessage(request) {
    const started = await begin(request);
    const task = await started.result;
    return { taskId: task.id, tabId: task.tabId, status: task.status === 'done' ? 'completed' : task.status === 'uncertain' ? 'uncertain' : 'failed', reply: task.reply, conversationUrl: task.url, completionEvidence: task.completion, error: task.error ? { code: task.errorCode || 'TASK_ERROR', message: task.error } : undefined };
  }
  async function listChats(tabId) { await ping(tabId, 5000); const result = await chrome.tabs.sendMessage(tabId, { type: 'LIST' }); if (!result?.ok) throw error('LIST_FAILED', result?.error || '无法读取聊天列表'); return result; }
  async function progress(tabId, msg) {
    const d = await read(), task = d.bridgeTasks[tabId];
    if (!task || task.id !== msg.id) return { ok: false, error: '任务已失效' };
    const patch = msg.patch || {};
    if (!['waiting', 'done', 'error'].includes(patch.status)) return { ok: false, error: '无效状态' };
    if (patch.status === 'done' && (!chatKey(patch.url) || !(await bindingMatches(tabId, patch.url)))) return { ok: false, error: '回复的聊天未绑定' };
    const transformed = patch.status === 'error' && /可能已发送|无法确认|等待回复超时/.test(patch.error || '') ? { ...patch, status: 'uncertain' } : patch;
    if (!await update(tabId, msg.id, transformed)) return { ok: false, error: '任务已结束' };
    if (patch.status === 'done' && chatKey(patch.url)) {
      await serial(async () => {
        const { recent = [] } = await chrome.storage.local.get('recent');
        const item = { url: patch.url, title: patch.title || patch.url, source: '本插件' };
        await chrome.storage.local.set({ recent: [item, ...recent.filter(x => x.url !== item.url)].slice(0, 50) });
      });
    }
    await log(tabId, `任务状态：${transformed.status}${patch.error ? '；' + patch.error : ''}`);
    return { ok: true };
  }
  async function verify(tabId, id) {
    return serial(async () => {
      const d = await read(), task = d.bridgeTasks[tabId];
      if (!task || task.id !== id || !BUSY.has(task.status)) return false;
      if (Date.now() - (task.lastHeartbeat || 0) > 10000) {
        task.lastHeartbeat = Date.now();
        await chrome.storage.session.set({ bridgeTasks: d.bridgeTasks });
      }
      return true;
    });
  }
  async function watchdog() {
    const d = await read(), now = Date.now();
    for (const task of Object.values(d.bridgeTasks)) {
      if (!BUSY.has(task.status)) continue;
      const limit = task.status === 'loading' ? 120000 : 90000;
      if (now - (task.lastHeartbeat || task.startedAt || now) <= limit) continue;
      const uncertain = task.status !== 'loading';
      await update(task.tabId, task.id, { status: uncertain ? 'uncertain' : 'error', error: uncertain ? '页面或后台长时间无响应；消息可能已发送，请检查聊天，勿重发。' : '页面准备超时，未确认发送。' });
      await log(task.tabId, '任务长时间无响应，已停止等待；不会自动重发');
    }
  }
  async function bindingMatches(tabId, url) { const d = await read(); const key = chatKey(url); return !!key && d.chatBindings[key]?.tabId === tabId; }
  async function context(tabId) {
    const d = await read(), task = d.bridgeTasks[tabId] || null, pair = tabBinding(d.chatBindings, tabId);
    let bindingMismatch = false;
    if (pair) { try { const tab = await chrome.tabs.get(tabId); bindingMismatch = chatKey(tab.url) !== pair[0]; } catch { bindingMismatch = true; } }
    return { ok: true, tabId, task, binding: pair ? { key: pair[0], ...pair[1] } : null, bindingMismatch, log: d.debugLogs[tabId] || [], snapshots: task ? d.debugSnapshotsByTask[task.id] || [] : [] };
  }
  async function unbind(tabId) {
    return serial(async () => {
      const d = await read(), task = d.bridgeTasks[tabId];
      if (task && BUSY.has(task.status)) throw error('TAB_BUSY', '任务进行中，请先停止等待并检查聊天');
      const pair = tabBinding(d.chatBindings, tabId); if (pair) { delete d.chatBindings[pair[0]]; await chrome.storage.session.set({ chatBindings: d.chatBindings }); }
      return { ok: true };
    });
  }
  async function reset(tabId) {
    const d = await read(), task = d.bridgeTasks[tabId];
    if (task && BUSY.has(task.status)) await update(tabId, task.id, { status: 'uncertain', error: '已停止等待；消息可能已发送或仍在生成，请检查聊天。' });
    return { ok: true };
  }
  async function navigated(tabId, url) {
    const d = await read(), pair = tabBinding(d.chatBindings, tabId), task = d.bridgeTasks[tabId];
    if (!pair || chatKey(url) === pair[0]) return;
    if (task && BUSY.has(task.status) && task.targetUrl && chatKey(task.targetUrl) === pair[0] && chatKey(url) === pair[0]) return;
    await log(tabId, '页面已离开绑定聊天；请返回或解绑，不会自动转移绑定');
    if (task && BUSY.has(task.status)) await update(tabId, task.id, { status: task.status === 'loading' ? 'error' : 'uncertain', error: '页面已离开绑定聊天，任务中断；消息可能已发送，请检查。' });
  }
  async function removed(tabId) {
    await reset(tabId);
    await serial(async () => { const d = await read(), pair = tabBinding(d.chatBindings, tabId); if (pair) { delete d.chatBindings[pair[0]]; await chrome.storage.session.set({ chatBindings: d.chatBindings }); } });
  }
  async function snapshot(tabId, msg) {
    return serial(async () => {
      const d = await read(), t = d.bridgeTasks[tabId];
      if (!t || t.id !== msg.id || !t.autoSnapshot) return { ok: false };
      const items = (d.debugSnapshotsByTask[msg.id] || []).filter(x => x.stage !== msg.stage);
      items.push({ stage: msg.stage, time: new Date().toLocaleTimeString(), data: msg.data });
      d.debugSnapshotsByTask[msg.id] = items.slice(-3);
      await chrome.storage.session.set({ debugSnapshotsByTask: d.debugSnapshotsByTask }); return { ok: true };
    });
  }
  async function clearDebug(tabId) {
    return serial(async () => { const d = await read(), t = d.bridgeTasks[tabId]; delete d.debugLogs[tabId]; if (t) delete d.debugSnapshotsByTask[t.id]; await chrome.storage.session.set({ debugLogs: d.debugLogs, debugSnapshotsByTask: d.debugSnapshotsByTask }); return { ok: true }; });
  }
  globalThis.BridgeCore = { begin, sendMessage, listChats, progress, verify, watchdog, bind, bindingMatches, context, unbind, reset, removed, navigated, snapshot, clearDebug, ping, log, chatKey, subscribeProgress(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
})();
