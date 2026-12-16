(() => {
  if (window.__geminiBridgeCoreV2) return;
  window.__geminiBridgeCoreV2 = true;
  const CONTENT_VERSION = '2.0.0';
  let active = false;
  const editorSelectors = ['rich-textarea [contenteditable="true"]', '.ql-editor[contenteditable="true"]', '[role="textbox"][contenteditable="true"]', '[contenteditable="true"][data-placeholder]', '[contenteditable="true"][aria-label]', 'textarea'];
  const buttonSelectors = ['button[aria-label*="Send" i]', 'button[aria-label*="发送"]', 'button[data-tooltip*="Send" i]', 'button[data-tooltip*="发送"]', 'button[data-send-button]', 'button.send-button', 'button:has(mat-icon[fonticon="send"])'];
  const trace = message => chrome.runtime.sendMessage({ type: 'TRACE', message }).catch(() => {});
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const visible = el => !!el && el.getClientRects().length > 0;
  const path = () => location.pathname.replace(/\/$/, '');
  const chatPattern = /^\/(?:u\/\d+\/)?(?:app\/[\w-]+|gem\/[\w-]+\/[\w-]+)\/?$/;
  async function progress(id, patch) { const r = await chrome.runtime.sendMessage({ type: 'PROGRESS', id, patch }); if (!r?.ok) throw new Error(r?.error || '任务状态上报失败'); }
  function listChats() {
    const items = new Map();
    for (const link of document.querySelectorAll('a[href*="/app/"], a[href*="/gem/"]')) {
      let url; try { url = new URL(link.href, location.origin); } catch { continue; }
      if (url.origin !== location.origin || !chatPattern.test(url.pathname)) continue;
      const c = link.closest('[data-test-id="conversation"], [data-test-id^="history-item"], .conversation-card');
      if (!c) continue;
      const title = (c.querySelector('.conversation-title-text, [data-test-id="conversation-title"], .gds-label-l, h3')?.textContent || link.getAttribute('aria-label') || link.textContent || '').trim().replace(/\s+/g, ' ');
      if (title) items.set(url.origin + url.pathname, { url: url.origin + url.pathname, title, source: '页面已加载' });
    }
    return [...items.values()];
  }
  function sidebarState() {
    const sparkle = document.querySelector('button[data-test-id="side-nav-sparkle-button"][aria-expanded]');
    if (sparkle && visible(sparkle)) {
      if (sparkle.getAttribute('aria-expanded') === 'false') return 'collapsed';
      if (sparkle.getAttribute('aria-expanded') === 'true') return 'expanded';
    }
    const content = document.querySelector('bard-sidenav side-navigation-content > div');
    if (content?.classList.contains('collapsed')) return 'collapsed';
    if (document.body?.classList.contains('mat-sidenav-opened')) return 'expanded';
    const root = document.querySelector('#app-root');
    if (root?.classList.contains('side-nav-open')) return 'expanded';
    const nav = document.querySelector('bard-sidenav');
    const width = nav?.getBoundingClientRect().width;
    if (width > 0 && width < 80) return 'collapsed';
    if (width >= 160) return 'expanded';
    return 'unknown';
  }
  async function listWithSidebar() {
    let state = sidebarState();
    await trace(`聊天列表：侧栏初始状态=${state}`);
    let note = '';
    if (state === 'collapsed') {
      const sparkle = document.querySelector('button[data-test-id="side-nav-sparkle-button"][aria-expanded="false"]');
      const toggle = (visible(sparkle) && sparkle) || document.querySelector('button[data-test-id="side-nav-menu-button"]') || document.querySelector('side-nav-menu-button button');
      if (!toggle || !visible(toggle) || toggle.disabled) {
        note = '侧栏已收起，但未找到可用的展开按钮，请手动展开后刷新。';
        await trace('聊天列表：未找到可用的侧栏展开按钮');
      } else {
        toggle.click();
        await trace('聊天列表：已点击展开侧栏');
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && sidebarState() === 'collapsed') await sleep(200);
        state = sidebarState();
        if (state !== 'expanded') note = '已尝试展开侧栏，但无法确认状态；如无列表请手动展开后刷新。';
        await trace(`聊天列表：展开后状态=${state}`);
      }
    } else if (state === 'unknown') {
      note = '无法确认侧栏状态；如无列表请手动展开 Gemini 左侧栏后刷新。';
    }
    // Sidebar content may load asynchronously; leave it expanded after collection.
    let chats = listChats();
    if (!chats.length && state !== 'collapsed') {
      const deadline = Date.now() + 4000;
      while (!chats.length && Date.now() < deadline) { await sleep(250); chats = listChats(); }
    }
    await trace(`聊天列表：读取到 ${chats.length} 项`);
    return { ok: true, chats, note: `${note ? note + ' ' : ''}仅显示当前页面侧边栏已加载的聊天，不保证完整。` };
  }
  function editor() {
    for (const s of editorSelectors) {
      const found = [...document.querySelectorAll(s)].find(visible); if (found) return found;
    }
    return null;
  }
  const inputText = el => (el?.value ?? el?.innerText ?? '').trim();
  function sendButton(input) {
    // Prefer the nearest input container; never use an unrelated global button.
    let scope = input;
    for (let i = 0; scope && i < 7; i++, scope = scope.parentElement) {
      for (const s of buttonSelectors) {
        const found = [...scope.querySelectorAll(s)].find(el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
        if (found) return found;
      }
    }
    return null;
  }
  function describe(el) {
    if (!el) return null;
    const attrs = {};
    for (const name of ['role', 'contenteditable', 'data-test-id', 'type', 'disabled', 'aria-disabled', 'aria-expanded']) if (el.hasAttribute(name)) attrs[name] = el.getAttribute(name)?.slice(0, 80);
    for (const name of ['aria-label', 'data-placeholder', 'placeholder', 'data-tooltip']) if (el.hasAttribute(name)) {
      const val = el.getAttribute(name) || '';
      attrs[name] = /^(send|submit|stop|发送|停止|问问|ask|message|输入|enter|gemini)[\w\s\u4e00-\u9fff.!?…-]{0,60}$/i.test(val) ? val : '[已隐藏]';
    }
    return { tag: el.tagName?.toLowerCase(), classes: typeof el.className === 'string' ? el.className.slice(0, 140) : '', attrs, visible: visible(el), children: [...el.children].slice(0, 12).map(x => x.tagName.toLowerCase()) };
  }
  function debugSnapshot() {
    const counts = selectors => selectors.map(selector => { try { const all = [...document.querySelectorAll(selector)]; return { selector, total: all.length, visible: all.filter(visible).length }; } catch { return { selector, error: 'selector not supported' }; } });
    const input = editor(); const ancestry = []; let parent = input;
    for (let i = 0; parent && i < 7; i++, parent = parent.parentElement) ancestry.push(describe(parent));
    const candidates = [...document.querySelectorAll('[contenteditable], [role="textbox"], textarea, rich-textarea, button')].filter(visible).slice(0, 60).map(describe);
    return { ok: true, summary: `输入框=${input ? '找到' : '未找到'}；候选控件=${candidates.length}；聊天链接=${listChats().length}`, data: { stopButtons: [...document.querySelectorAll('button')].filter(b => visible(b) && !!b.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]')).length, page: location.origin + location.pathname.replace(/\/(app|gem)\/.*$/, '/$1/[隐藏]'), readyState: document.readyState, editorSelectors: counts(editorSelectors), buttonSelectors: counts(buttonSelectors), selectedEditor: describe(input), selectedSendButton: describe(input ? sendButton(input) : null), editorAncestry: ancestry, visibleControls: candidates, responseContainers: document.querySelectorAll('model-response').length, loadedChatLinks: listChats().length } };
  }
  const answers = () => [...document.querySelectorAll('model-response')];
  function answerText(el) {
    const content = [...el.querySelectorAll('message-content, .markdown-main-panel, .markdown, .model-response-text')].find(x => !x.closest('model-thoughts, .thoughts-container, .thoughts-content'));
    return (content?.innerText || '').trim();
  }
  function generating() {
    return [...document.querySelectorAll('button')].some(b => visible(b) && (
      !!b.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]') ||
      /stop (generating|response)|停止生成|停止回答/i.test(`${b.getAttribute('aria-label') || ''} ${b.getAttribute('data-tooltip') || ''}`)
    ));
  }
  async function waitFor(fn, ms) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(300); } throw new Error('页面未就绪或找不到发送按钮'); }
  async function run(msg) {
    const { id, text, mode, target, autoSnapshot } = msg; const expected = new URL(target).pathname.replace(/\/$/, ''); let sent = false, capturedEnd = false;
    const snapshot = async stage => {
      if (!autoSnapshot) return;
      if (stage === '结束时') capturedEnd = true;
      try {
        const data = debugSnapshot().data;
        const result = await chrome.runtime.sendMessage({ type: 'SNAPSHOT', id, stage, data });
        if (!result?.ok) await trace(`自动快照 ${stage} 未保存：任务已变化或存储失败`);
      } catch (e) { await trace(`自动快照 ${stage} 失败：${e.message}`); }
    };
    try {
      if (path() !== expected) throw new Error('页面不是目标聊天，已停止');
      await trace('定位输入框：依次尝试编辑器选择器');
      const input = await waitFor(editor, 20000);
      await trace(`定位输入框：找到 ${input.tagName.toLowerCase()}；检查草稿和生成状态`);
      if (inputText(input)) throw new Error('输入框已有草稿，已停止');
      if (generating()) throw new Error('页面已有回复正在生成，已停止');
      const before = new Set(answers());
      input.focus();
      if (input instanceof HTMLTextAreaElement) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (!document.execCommand('insertText', false, text)) throw new Error('无法写入输入框，未发送');
      await trace('定位发送按钮：从输入框向上逐层查找');
      await waitFor(() => { const current = editor(); return current && sendButton(current); }, 10000);
      await trace('找到可用发送按钮，准备核对页面与输入');
      await snapshot('发送前');
      await trace('开始最终校验：页面地址、输入内容与发送按钮');
      const check = await chrome.runtime.sendMessage({ type: 'VERIFY', id });
      if (!check?.ok) throw new Error('任务已停止，未发送');
      if (path() !== expected) throw new Error('发送前页面地址已变化，未发送；请检查目标聊天');
      const currentInput = editor();
      if (!currentInput) throw new Error('发送前输入框已消失，未发送；请检查草稿');
      const actual = inputText(currentInput);
      if (actual !== text.trim()) {
        await trace(`发送前文本校验不一致：预期长度=${text.trim().length}，实际长度=${actual.length}；未记录内容`);
        throw new Error('发送前输入框内容与消息不一致，未发送；请检查草稿');
      }
      const currentButton = sendButton(currentInput);
      if (!currentButton) throw new Error('发送前未找到可用的发送按钮，未发送；请检查草稿');
      if (generating()) throw new Error('发送前页面进入生成状态，未发送；请检查聊天');
      sent = true; currentButton.click();
      await trace(currentInput !== input ? '输入框已重绘；内容核对一致，已点击当前发送按钮' : '校验通过，已点击发送按钮一次');
      await progress(id, { status: 'waiting' });
      let last = '', changedAt = Date.now(), observedGenerating = false, generatingEndedAt = null, boundPath = mode === 'new' ? null : expected;
      const end = Date.now() + 180000;
      while (Date.now() < end) {
        await sleep(700);
        const stillActive = await chrome.runtime.sendMessage({ type: 'VERIFY', id });
        if (!stillActive?.ok) return;
        const current = path();
        if (mode === 'new' && !boundPath && current !== expected) {
          if (!chatPattern.test(current) || !current.startsWith(expected + '/')) throw new Error('页面已离开新聊天，无法确认回复归属');
          const binding = await chrome.runtime.sendMessage({ type: 'BIND_CHAT', id, url: location.origin + current });
          if (!binding?.ok) throw new Error(`新聊天绑定失败：${binding?.error || '未知错误'}`);
          boundPath = current;
        } else if (boundPath && current !== boundPath) throw new Error('页面已切换聊天，无法确认回复归属');
        const node = answers().find(x => !before.has(x));
        const value = node ? answerText(node) : '';
        if (value !== last) { last = value; changedAt = Date.now(); }
        const isGenerating = generating();
        if (isGenerating) {
          if (!observedGenerating) { await snapshot('生成中'); await trace('已观察到停止生成按钮'); }
          observedGenerating = true;
          generatingEndedAt = null;
        } else if (observedGenerating && generatingEndedAt === null) {
          generatingEndedAt = Date.now();
          await trace('停止生成按钮已消失，等待内容稳定');
        }
        if (last && boundPath && observedGenerating && !isGenerating && generatingEndedAt !== null && Date.now() - generatingEndedAt > 2000 && Date.now() - changedAt > 2000) {
          await snapshot('结束时');
          await progress(id, { status: 'done', reply: last, url: location.origin + boundPath, title: document.title.replace(/\s*[-–|]\s*Gemini.*$/i, '').trim(), completion: '观察到停止按钮出现并消失，内容稳定 2 秒；仍请核对回复是否完整。' });
          return;
        }
        if (last && boundPath && !observedGenerating && Date.now() - changedAt > 8000) {
          await snapshot('结束时');
          await progress(id, { status: 'error', reply: last, url: location.origin + boundPath, error: '已读取回复，但未观察到停止生成按钮，无法确认是否完成；请检查 Gemini 页面，勿盲目重发。' });
          return;
        }
      }
      throw new Error('等待回复超时');
    } catch (e) {
      await trace(`页面任务失败：${e.message || e}`);
      await snapshot('结束时');
      try { await progress(id, { status: 'error', error: `${e.message || e}${sent ? '；消息可能已发送，请检查聊天，勿盲目重试' : ''}` }); } catch {}
    } finally { if (!capturedEnd) await snapshot('结束时'); active = false; }
  }
  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (msg.type === 'PING') { const input = editor(); respond({ ok: true, contentVersion: CONTENT_VERSION, url: location.href, editorReady: !!input, hasDraft: !!inputText(input), generating: generating() }); return; }
    if (msg.type === 'DEBUG') { respond(debugSnapshot()); return; }
    if (msg.type === 'LIST') { listWithSidebar().then(respond, e => respond({ ok: false, error: e.message })); return true; }
    if (msg.type === 'RUN') {
      if (active) { respond({ ok: false, error: '当前页面已有任务运行' }); return; }
      active = true; respond({ ok: true }); void run(msg); return;
    }
  });
})();
