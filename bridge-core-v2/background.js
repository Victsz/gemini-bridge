importScripts('bridge-core.js');
const core = globalThis.BridgeCore;
const ORIGIN = 'https://gemini.google.com';
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
chrome.alarms.get('bridge-watchdog').then(alarm => { if (!alarm) chrome.alarms.create('bridge-watchdog', { periodInMinutes: 1 }); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'bridge-watchdog') void core.watchdog(); });
async function currentTab(expectedTabId) {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !tab.url || new URL(tab.url).origin !== ORIGIN) throw new Error('请先切换到已登录的 Gemini 标签页');
  if (expectedTabId !== undefined && tab.id !== expectedTabId) throw new Error('当前标签页已变化，请重新操作');
  return tab;
}
function replyAsync(respond, operation) { Promise.resolve().then(operation).then(respond, e => respond({ ok: false, code: e.code || 'ERROR', error: e.message || String(e) })); }
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg.type === 'START') {
    replyAsync(respond, async () => {
      const tab = await currentTab(msg.tabId);
      const kind = msg.mode === 'existing' ? 'url' : msg.mode;
      const started = await core.begin({ tabId: tab.id, target: { kind, url: msg.url }, text: msg.text, autoSnapshot: msg.autoSnapshot === true });
      return { ok: true, taskId: started.taskId, tabId: tab.id };
    }); return true;
  }
  if (msg.type === 'CONTEXT') { replyAsync(respond, async () => core.context((await currentTab()).id)); return true; }
  if (msg.type === 'BIND_CURRENT') { replyAsync(respond, async () => { const tab = await currentTab(msg.tabId); await core.bind(tab.id, tab.url); return { ok: true }; }); return true; }
  if (msg.type === 'UNBIND') { replyAsync(respond, async () => core.unbind((await currentTab(msg.tabId)).id)); return true; }
  if (msg.type === 'RESET') { replyAsync(respond, async () => core.reset((await currentTab(msg.tabId)).id)); return true; }
  if (msg.type === 'TRACE') {
    if (!sender.tab?.id || !sender.tab.url?.startsWith(ORIGIN + '/') || typeof msg.message !== 'string') { respond({ ok: false }); return; }
    replyAsync(respond, async () => { await core.log(sender.tab.id, `页面：${msg.message.slice(0, 400)}`); return { ok: true }; }); return true;
  }
  if (msg.type === 'VERIFY') {
    replyAsync(respond, async () => { if (!sender.tab?.id) return { ok: false }; return { ok: await core.verify(sender.tab.id, msg.id) }; }); return true;
  }
  if (msg.type === 'BIND_CHAT') {
    replyAsync(respond, async () => {
      if (!sender.tab?.id || !core.chatKey(msg.url)) throw new Error('页面聊天身份无法确认');
      const tab = await chrome.tabs.get(sender.tab.id);
      if (!tab.url || core.chatKey(tab.url) !== core.chatKey(msg.url)) throw new Error('页面聊天身份无法确认');
      await core.bind(sender.tab.id, msg.url, msg.id); return { ok: true };
    }); return true;
  }
  if (msg.type === 'PROGRESS') { replyAsync(respond, () => sender.tab?.id ? core.progress(sender.tab.id, msg) : { ok: false }); return true; }
  if (msg.type === 'SNAPSHOT') { replyAsync(respond, () => sender.tab?.id ? core.snapshot(sender.tab.id, msg) : { ok: false }); return true; }
  if (msg.type === 'VERSION_STATUS') {
    replyAsync(respond, async () => { const tab = await currentTab(); const state = await core.ping(tab.id, 5000); return { ok: true, contentVersion: state.contentVersion }; }); return true;
  }
  if (msg.type === 'CLEAR_DEBUG') { replyAsync(respond, async () => core.clearDebug((await currentTab(msg.tabId)).id)); return true; }
  if (msg.type === 'DEBUG') {
    replyAsync(respond, async () => { const tab = await currentTab(msg.tabId); await core.ping(tab.id, 5000); return chrome.tabs.sendMessage(tab.id, { type: 'DEBUG' }); }); return true;
  }
  if (msg.type === 'LIST') {
    replyAsync(respond, async () => core.listChats((await currentTab(msg.tabId)).id)); return true;
  }
});
chrome.tabs.onRemoved.addListener(tabId => { void core.removed(tabId); });
chrome.tabs.onUpdated.addListener((tabId, change) => { if (change.url) void core.navigated(tabId, change.url); });
