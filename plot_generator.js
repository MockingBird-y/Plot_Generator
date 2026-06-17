// 剧情大纲生成器 (Plot Outline Generator)
// SillyTavern UserScript loaded via 酒馆助手 (Tavern Helper)
// Sample version — CSS kept minimal.

(function () {
  'use strict';

  // ===== §0 Cross-frame aliases =====
  // Tavern Helper runs this script inside an iframe. To put UI on the main Tavern
  // page (not the invisible iframe), we must use parent.document, parent.window
  // and parent.store. Fallbacks keep the code runnable outside an iframe.
  const doc = (typeof parent !== 'undefined' && parent.document) ? parent.document : document;
  const win = (typeof parent !== 'undefined' && parent.window) ? parent.window : window;
  const store = (win && win.localStorage) ? win.localStorage : localStorage;

  // ===== §1 Constants =====
  const SCRIPT_ID = 'plotgen';
  const PANEL_ID = `${SCRIPT_ID}-panel`;
  const TOGGLE_BTN_ID = `${SCRIPT_ID}-toggle`;
  const STYLE_ID = `${SCRIPT_ID}-style`;
  const WI_ENTRY_TAG = '[剧情大纲生成器] 当前剧情节点';
  const STORAGE_KEY_SETTINGS = 'plotgen_v1_settings';
  const STORAGE_KEY_CHAT_PREFIX = 'plotgen_v1_chat_';

  const DEFAULT_SETTINGS = {
    triggerInterval: 6,
    contextWindow: 10,
    beatCount: 8,
    generatePromptTpl:
      '请根据以下要求创作一个完整的故事剧情大纲。主角名为「{character_name}」。要求情节连贯，至少包含 {count} 个主要剧情节点。\n\n' +
      '用户需求：{prompt}\n\n' +
      '请直接输出大纲内容，不要任何解释。每个剧情节点用一个段落，节点之间用空行分隔。',
    splitPromptTpl:
      '请将以下剧情大纲切分为恰好 {count} 个剧情节点。每个节点用一段独立的文字描述，节点之间用空行（两个换行）分隔。请保持原始大纲的核心情节，不要遗漏关键信息。\n\n' +
      '大纲内容：\n{outline}\n\n' +
      '请直接输出切分后的节点内容，不要任何解释或编号。',
    judgePromptTpl:
      '你是一个故事节奏分析助手。主角名为「{character_name}」。请阅读以下剧情节点列表和最近的对话记录，判断当前对话所处的剧情节点位置（从 0 开始的索引）。\n\n' +
      '剧情节点列表：\n{beats}\n\n' +
      '最近对话记录：\n{messages}\n\n' +
      '请只输出一个数字，表示当前所处的剧情节点索引（0 到 {maxIndex} 之间）。不要输出任何其他内容。',
    advancePromptTpl:
      '[剧情推进指令]\n主角：{character_name}\n当前剧情节点：\n{currentBeat}\n\n请在接下来的对话中自然地推进剧情至以上节点，注意保持人物性格和故事氛围的一致性。',
  };

  // ===== §2 ST bridge =====
  // All SillyTavern / Tavern Helper coupling lives here.
  // Two symbols (generate, onMessageReceived) are TODOs — confirm on first run.
  const ST = {
    getContext() {
      const STg = (typeof parent !== 'undefined' && parent.SillyTavern)
        || (typeof SillyTavern !== 'undefined' ? SillyTavern : null);
      return (STg && typeof STg.getContext === 'function') ? STg.getContext() : null;
    },

    getChatId() {
      try {
        const ctx = ST.getContext();
        return (ctx && ctx.chatId) || 'default';
      } catch (e) {}
      return 'default';
    },

    getChatLength() {
      try {
        const ctx = ST.getContext();
        return (ctx && ctx.chat && ctx.chat.length) || 0;
      } catch (e) {}
      return 0;
    },

    async getMessages(count) {
      const len = ST.getChatLength();
      if (len === 0) return [];
      const start = Math.max(0, len - count);
      const range = `${start}-${len - 1}`;
      const msgs = await getChatMessages(range, {
        role: 'all',
        hide_state: 'unhidden',
        include_swipes: false,
      });
      return msgs || [];
    },

    getChatWorldbook() {
      return getChatWorldbookName('current');
    },

    async createEntry(book, entry) {
      const result = await createWorldbookEntries(book, [entry], { render: 'debounced' });
      const created = result && result.new_entries && result.new_entries[0];
      return created ? created.uid : null;
    },

    async updateEntryByTag(book, tag, patch) {
      await updateWorldbookWith(
        book,
        (entries) => entries.map((e) => (e.comment === tag ? { ...e, ...patch } : e)),
        { render: 'debounced' }
      );
    },

    async findEntryByTag(book, tag) {
      let found = null;
      await updateWorldbookWith(
        book,
        (entries) => {
          found = entries.find((e) => e.comment === tag) || null;
          return entries;
        },
        { render: 'none' }
      );
      return found;
    },

    // Tavern Helper raw LLM call. Truly isolated:
    //   ordered_prompts: ['user_input']  -> only our prompt is sent (no char card,
    //                                       no persona, no chat history)
    //   should_stream: false              -> wait for full reply
    //   should_silence: true              -> doesn't hijack the chat stop button
    async generate(prompt) {
      if (typeof generateRaw !== 'function') {
        throw new Error('未找到 generateRaw 函数。请确认酒馆助手已加载。');
      }
      const result = await generateRaw({
        user_input: prompt,
        ordered_prompts: ['user_input'],
        should_stream: false,
        should_silence: true,
      });
      // generateRaw normally returns a string; only returns an object when tools are used.
      return typeof result === 'string' ? result : (result && result.content) || '';
    },

    // Subscribe to AI-reply events. We only listen on MESSAGE_RECEIVED (not MESSAGE_SENT)
    // so the beat judgment runs against the just-completed chat state including the AI's
    // reply, not partway through a turn. The trigger threshold uses chat.length growth,
    // so user messages are still counted toward N — just deferred to the next AI reply.
    onMessage(handler) {
      if (typeof eventOn !== 'function' || typeof tavern_events === 'undefined') {
        console.warn(`[${SCRIPT_ID}] eventOn / tavern_events 不可用，自动触发已禁用`);
        return;
      }
      eventOn(tavern_events.MESSAGE_RECEIVED, handler);
    },

    // Subscribe to chat-switch events. Handler receives the new chat file name.
    onChatChanged(handler) {
      if (typeof eventOn !== 'function' || typeof tavern_events === 'undefined') return;
      eventOn(tavern_events.CHAT_CHANGED, handler);
    },
  };

  // ===== §3 Storage =====
  function loadSettings() {
    try {
      const raw = store.getItem(STORAGE_KEY_SETTINGS);
      if (!raw) return { ...DEFAULT_SETTINGS };
      return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch (e) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings(s) {
    store.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(s));
  }

  function defaultChatState() {
    return {
      outline: '',
      beats: [],
      currentBeatIndex: -1,
      wiEntryUid: null,
      lastTriggerMessageCount: 0,
      characterName: '',
    };
  }

  function loadChatState(chatId) {
    try {
      const raw = store.getItem(STORAGE_KEY_CHAT_PREFIX + chatId);
      if (!raw) return defaultChatState();
      return { ...defaultChatState(), ...JSON.parse(raw) };
    } catch (e) {
      return defaultChatState();
    }
  }

  function saveChatState(chatId, state) {
    store.setItem(STORAGE_KEY_CHAT_PREFIX + chatId, JSON.stringify(state));
  }

  // ===== §4 Core logic =====
  function splitOutlineByDelimiter(text) {
    return text.split(/\n\s*\n/).map((s) => s.trim()).filter((s) => s.length > 0);
  }

  async function splitOutlineByAI(text, count, settings) {
    const prompt = settings.splitPromptTpl
      .replace('{outline}', text)
      .replace(/{count}/g, String(count));
    const response = await ST.generate(prompt);
    const beats = splitOutlineByDelimiter(response);
    if (beats.length === 0) throw new Error('AI 切分失败：返回内容为空');
    return beats;
  }

  async function generateOutlineByAI(userPrompt, settings, characterName) {
    const prompt = settings.generatePromptTpl
      .replace('{prompt}', userPrompt)
      .replace(/{count}/g, String(settings.beatCount))
      .replace(/{character_name}/g, characterName || '主角');
    const response = await ST.generate(prompt);
    return String(response).trim();
  }

  async function judgeCurrentBeat(beats, messages, settings, characterName) {
    const beatsList = beats.map((b, i) => `[${i}] ${b}`).join('\n');
    const msgText = messages.map((m) => `${m.name || m.role}: ${m.message}`).join('\n');
    const prompt = settings.judgePromptTpl
      .replace('{beats}', beatsList)
      .replace('{messages}', msgText)
      .replace('{maxIndex}', String(beats.length - 1))
      .replace(/{character_name}/g, characterName || '主角');
    const response = await ST.generate(prompt);
    const match = String(response).match(/\d+/);
    if (!match) return 0;
    const x = parseInt(match[0], 10);
    return Math.max(0, Math.min(beats.length - 1, x));
  }

  function buildAdvanceContent(beat, settings, characterName) {
    return settings.advancePromptTpl
      .replace('{currentBeat}', beat)
      .replace(/{character_name}/g, characterName || '主角');
  }

  function clampBeatIndex(state) {
    if (state.beats.length === 0) state.currentBeatIndex = -1;
    else if (state.currentBeatIndex >= state.beats.length) {
      state.currentBeatIndex = state.beats.length - 1;
    }
  }

  // ===== §5 WI write =====
  // Default entry config. Position 4 + depth 0 = in-chat insertion at depth 0 (D@0).
  // addMemo:true makes the `comment` show up as the entry's title in the UI.
  function entryPayload(content) {
    return {
      comment: WI_ENTRY_TAG,
      content,
      constant: true,
      position: 4,
      depth: 0,
      role: 0,
      order: 100,
      probability: 100,
      selectiveLogic: 0,
      disable: false,
      addMemo: true,
      key: [],
      keysecondary: [],
    };
  }

  // Single atomic upsert via updateWorldbookWith: find by comment tag, patch if
  // present, otherwise push a new entry. This replaces the prior find-then-create
  // pattern which kept creating duplicates whenever the find failed.
  async function writeRollingEntry(state, settings) {
    const book = ST.getChatWorldbook();
    if (!book) throw new Error('当前聊天没有绑定世界书');
    if (state.currentBeatIndex < 0 || state.currentBeatIndex >= state.beats.length) {
      throw new Error('当前节点索引无效');
    }
    const beat = state.beats[state.currentBeatIndex];
    const content = buildAdvanceContent(beat, settings, state.characterName);
    let foundUid = null;
    await updateWorldbookWith(book, (entries) => {
      const idx = entries.findIndex((e) => e && e.comment === WI_ENTRY_TAG);
      const payload = entryPayload(content);
      if (idx >= 0) {
        foundUid = entries[idx].uid;
        entries[idx] = { ...entries[idx], ...payload };
      } else {
        entries.push(payload);
      }
      return entries;
    }, { render: 'debounced' });
    state.wiEntryUid = foundUid;
  }

  // ===== §6 Auto-trigger =====
  let triggerLock = false;

  async function onMessageReceived() {
    if (triggerLock) return;
    triggerLock = true;
    try {
      const settings = loadSettings();
      const chatId = ST.getChatId();
      const state = loadChatState(chatId);
      const chatLen = ST.getChatLength();

      if (chatLen - state.lastTriggerMessageCount < settings.triggerInterval) return;
      if (state.beats.length === 0) return;

      const messages = await ST.getMessages(settings.contextWindow);
      const x = await judgeCurrentBeat(state.beats, messages, settings, state.characterName);

      if (x + 1 > state.beats.length - 1) {
        const choice = await showEndOfOutlineDialog();
        if (choice === 'extend') {
          showPanel();
          switchTab('outline');
        }
      } else {
        const nextBeat = state.beats[x + 1];
        const confirmed = await showAdvanceDialog(x + 1, nextBeat);
        if (confirmed) {
          state.currentBeatIndex = x + 1;
          await writeRollingEntry(state, settings);
          setStatus(`已推进至第 ${x + 2} 幕`, 'success');
        }
      }

      state.lastTriggerMessageCount = chatLen;
      saveChatState(chatId, state);
      if (panelOpen) renderActiveTab();
    } catch (e) {
      console.error(`[${SCRIPT_ID}]`, e);
      setStatus(`错误：${e.message}`, 'error');
    } finally {
      triggerLock = false;
    }
  }

  // ===== §7 UI =====
  let panelRoot = null;
  let panelOpen = false;
  let activeTab = 'outline';

  function injectCSS() {
    if (doc.getElementById(STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${TOGGLE_BTN_ID} {
        position: fixed; bottom: 20px; right: 20px;
        width: 44px; height: 44px; border-radius: 50%;
        background: #4a5568; color: white; border: none;
        cursor: pointer; font-size: 18px; z-index: 9999;
        box-shadow: 0 2px 6px rgba(0,0,0,0.3);
      }
      #${PANEL_ID} {
        position: fixed; bottom: 80px; right: 20px;
        width: 400px; height: 550px;
        background: #2d3748; color: #e2e8f0;
        border: 1px solid #4a5568; border-radius: 6px;
        z-index: 9998; display: flex; flex-direction: column;
        font-family: sans-serif; font-size: 13px;
      }
      #${PANEL_ID} .pg-header {
        padding: 6px 10px; background: #1a202c;
        display: flex; justify-content: space-between; align-items: center;
        cursor: move; border-radius: 6px 6px 0 0;
      }
      #${PANEL_ID} .pg-tabs { display: flex; }
      #${PANEL_ID} .pg-tabs button {
        flex: 1; padding: 6px; background: #2d3748;
        color: #e2e8f0; border: none; cursor: pointer;
      }
      #${PANEL_ID} .pg-tabs button.active { background: #4a5568; }
      #${PANEL_ID} .pg-body { flex: 1; padding: 10px; overflow-y: auto; }
      #${PANEL_ID} textarea, #${PANEL_ID} input {
        width: 100%; box-sizing: border-box;
        background: #1a202c; color: #e2e8f0;
        border: 1px solid #4a5568; padding: 4px;
        font-family: inherit; font-size: 12px;
      }
      #${PANEL_ID} textarea { resize: vertical; min-height: 50px; }
      #${PANEL_ID} button {
        background: #4a5568; color: white; border: none;
        padding: 4px 10px; cursor: pointer; margin: 2px 2px 2px 0;
        border-radius: 3px; font-size: 12px;
      }
      #${PANEL_ID} button:hover { background: #5a6578; }
      #${PANEL_ID} .pg-beat {
        padding: 6px; margin: 4px 0;
        background: #1a202c; border-left: 3px solid #4a5568;
        cursor: pointer; border-radius: 0 3px 3px 0;
      }
      #${PANEL_ID} .pg-beat.active {
        border-left-color: #48bb78; background: #2a4a3a;
      }
      #${PANEL_ID} .pg-beat .pg-beat-text {
        margin: 4px 0; white-space: pre-wrap; word-break: break-word;
      }
      #${PANEL_ID} .pg-status {
        padding: 4px 10px; background: #1a202c;
        font-size: 11px; border-top: 1px solid #4a5568;
        border-radius: 0 0 6px 6px;
      }
      #${PANEL_ID} .pg-status.error { color: #fc8181; }
      #${PANEL_ID} .pg-status.success { color: #68d391; }
      #${PANEL_ID} .pg-row { margin: 8px 0; }
      #${PANEL_ID} .pg-row label {
        display: block; margin-bottom: 2px; color: #a0aec0; font-size: 11px;
      }
      .pg-dialog {
        position: fixed; top: 50%; left: 50%;
        transform: translate(-50%, -50%);
        background: #2d3748; color: #e2e8f0;
        border: 1px solid #4a5568; border-radius: 6px;
        padding: 16px; z-index: 10001;
        min-width: 320px; max-width: 500px;
        font-family: sans-serif; font-size: 13px;
      }
      .pg-dialog .pg-dialog-body {
        margin-bottom: 12px; max-height: 300px; overflow-y: auto;
      }
      .pg-dialog .pg-dialog-actions { text-align: right; }
      .pg-dialog button {
        background: #4a5568; color: white; border: none;
        padding: 6px 14px; margin-left: 6px; cursor: pointer; border-radius: 3px;
      }
      .pg-dialog .pg-preview {
        background: #1a202c; padding: 8px; border-radius: 3px;
        white-space: pre-wrap; margin: 8px 0; font-size: 12px;
      }
      .pg-backdrop {
        position: fixed; inset: 0;
        background: rgba(0,0,0,0.5); z-index: 10000;
      }
    `;
    doc.head.appendChild(style);
  }

  // Inject the toggle into SillyTavern's #extensionsMenu (the wand/cube panel).
  // Falls back to a floating button at the bottom-right if the menu isn't found
  // (e.g. extensions panel not yet built).
  function injectToggleButton() {
    if (doc.getElementById(TOGGLE_BTN_ID)) return;
    const menu = doc.getElementById('extensionsMenu');
    if (menu) {
      const item = doc.createElement('div');
      item.id = TOGGLE_BTN_ID;
      item.className = 'list-group-item flex-container flexGap5 interactable';
      item.tabIndex = 0;
      item.title = '剧情大纲生成器';
      item.innerHTML = '<div class="fa-solid fa-book extensionsMenuExtensionButton"></div><span>剧情大纲生成器</span>';
      item.addEventListener('click', togglePanel);
      menu.appendChild(item);
      return;
    }
    // Fallback: floating button
    const btn = doc.createElement('button');
    btn.id = TOGGLE_BTN_ID;
    btn.textContent = '📖';
    btn.title = '剧情大纲生成器（fallback：未找到 #extensionsMenu）';
    btn.addEventListener('click', togglePanel);
    doc.body.appendChild(btn);
  }

  function togglePanel() {
    if (panelOpen) hidePanel();
    else showPanel();
  }

  function showPanel() {
    if (!panelRoot) buildPanel();
    panelRoot.style.display = 'flex';
    panelOpen = true;
    renderActiveTab();
  }

  function hidePanel() {
    if (panelRoot) panelRoot.style.display = 'none';
    panelOpen = false;
  }

  function buildPanel() {
    panelRoot = doc.createElement('div');
    panelRoot.id = PANEL_ID;
    panelRoot.innerHTML = `
      <div class="pg-header">
        <span>剧情大纲生成器</span>
        <button data-action="close">×</button>
      </div>
      <div class="pg-tabs">
        <button data-tab="outline" class="active">大纲</button>
        <button data-tab="beats">节点</button>
        <button data-tab="settings">设置</button>
      </div>
      <div class="pg-body"></div>
      <div class="pg-status">就绪</div>
    `;
    doc.body.appendChild(panelRoot);

    panelRoot.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    panelRoot.querySelector('[data-action="close"]').addEventListener('click', hidePanel);

    makeDraggable(panelRoot.querySelector('.pg-header'), panelRoot);
  }

  function switchTab(tab) {
    activeTab = tab;
    panelRoot.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    renderActiveTab();
  }

  function renderActiveTab() {
    if (!panelRoot) return;
    const state = loadChatState(ST.getChatId());
    const settings = loadSettings();
    const body = panelRoot.querySelector('.pg-body');
    if (activeTab === 'outline') renderOutlineTab(body, state, settings);
    else if (activeTab === 'beats') renderBeatsTab(body, state, settings);
    else if (activeTab === 'settings') renderSettingsTab(body, settings);
  }

  function renderOutlineTab(body, state, settings) {
    body.innerHTML = `
      <div class="pg-row">
        <label>主角姓名（用于 AI 提示词替换 {character_name}）：</label>
        <input type="text" id="pg-char-name" placeholder="例如：李明" />
      </div>
      <div class="pg-row">
        <label>故事提示（用于 AI 生成）：</label>
        <textarea id="pg-gen-prompt" rows="2" placeholder="例如：一个发生在赛博朋克城市的侦探故事..."></textarea>
        <button id="pg-btn-generate">🤖 AI 生成大纲</button>
      </div>
      <div class="pg-row">
        <label>大纲内容（可手动编辑）：</label>
        <textarea id="pg-outline" rows="12"></textarea>
        <button id="pg-btn-save-outline">💾 保存大纲与主角</button>
      </div>
    `;
    body.querySelector('#pg-char-name').value = state.characterName || '';
    body.querySelector('#pg-outline').value = state.outline;
    body.querySelector('#pg-btn-generate').addEventListener('click', onGenerateOutline);
    body.querySelector('#pg-btn-save-outline').addEventListener('click', onSaveOutline);
  }

  function renderBeatsTab(body, state, settings) {
    const beatsHtml = state.beats.length === 0
      ? '<div style="color:#a0aec0;padding:10px 0">尚未切分。请先到「大纲」选项卡填写并保存大纲。</div>'
      : state.beats.map((b, i) => `
          <div class="pg-beat ${i === state.currentBeatIndex ? 'active' : ''}" data-index="${i}">
            <strong>第 ${i + 1} 幕</strong>
            <button data-edit="${i}" style="float:right">✏️</button>
            <button data-delete="${i}" style="float:right">🗑️</button>
            <div class="pg-beat-text">${escapeHtml(b)}</div>
          </div>
        `).join('');

    body.innerHTML = `
      <div class="pg-row">
        <label>切分数量（1-20）：</label>
        <input type="number" id="pg-split-count" min="1" max="20" value="${settings.beatCount}" style="width:60px">
        <button id="pg-btn-split-manual">手动切分</button>
        <button id="pg-btn-split-ai">🤖 AI 切分</button>
      </div>
      <div id="pg-beats-list">${beatsHtml}</div>
      <div class="pg-row">
        <button id="pg-btn-prev">◀ 上一幕</button>
        <button id="pg-btn-next">下一幕 ▶</button>
        <button id="pg-btn-write-wi">📚 写入世界书</button>
      </div>
    `;
    body.querySelector('#pg-btn-split-manual').addEventListener('click', onSplitManual);
    body.querySelector('#pg-btn-split-ai').addEventListener('click', onSplitAI);
    body.querySelector('#pg-btn-prev').addEventListener('click', () => onManualMove(-1));
    body.querySelector('#pg-btn-next').addEventListener('click', () => onManualMove(+1));
    body.querySelector('#pg-btn-write-wi').addEventListener('click', onManualWriteWI);
    body.querySelectorAll('[data-edit]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onEditBeat(parseInt(btn.dataset.edit, 10));
      });
    });
    body.querySelectorAll('[data-delete]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onDeleteBeat(parseInt(btn.dataset.delete, 10));
      });
    });
    body.querySelectorAll('.pg-beat').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.tagName === 'BUTTON') return;
        const idx = parseInt(el.dataset.index, 10);
        const cid = ST.getChatId();
        const cs = loadChatState(cid);
        cs.currentBeatIndex = idx;
        saveChatState(cid, cs);
        renderActiveTab();
        setStatus(`已选中第 ${idx + 1} 幕（未自动写入世界书）`, 'info');
      });
    });
  }

  function renderSettingsTab(body, settings) {
    body.innerHTML = `
      <div class="pg-row">
        <label>触发间隔 N（每 N 条新消息触发一次判断）：</label>
        <input type="number" id="pg-set-n" min="1" max="50" value="${settings.triggerInterval}">
      </div>
      <div class="pg-row">
        <label>上下文窗口 M（读取最近 M 条消息）：</label>
        <input type="number" id="pg-set-m" min="1" max="50" value="${settings.contextWindow}">
      </div>
      <div class="pg-row">
        <label>默认切分数量（1-20）：</label>
        <input type="number" id="pg-set-count" min="1" max="20" value="${settings.beatCount}">
      </div>
      <div class="pg-row">
        <label>大纲生成模板（占位符：{prompt}, {count}）：</label>
        <textarea id="pg-tpl-gen" rows="4">${escapeHtml(settings.generatePromptTpl)}</textarea>
      </div>
      <div class="pg-row">
        <label>切分模板（占位符：{outline}, {count}）：</label>
        <textarea id="pg-tpl-split" rows="4">${escapeHtml(settings.splitPromptTpl)}</textarea>
      </div>
      <div class="pg-row">
        <label>判断模板（占位符：{beats}, {messages}, {maxIndex}）：</label>
        <textarea id="pg-tpl-judge" rows="4">${escapeHtml(settings.judgePromptTpl)}</textarea>
      </div>
      <div class="pg-row">
        <label>推进模板（占位符：{currentBeat}）：</label>
        <textarea id="pg-tpl-adv" rows="3">${escapeHtml(settings.advancePromptTpl)}</textarea>
      </div>
      <div class="pg-row">
        <button id="pg-btn-save-settings">💾 保存设置</button>
        <button id="pg-btn-reset-settings">↺ 恢复默认</button>
      </div>
    `;
    body.querySelector('#pg-btn-save-settings').addEventListener('click', onSaveSettings);
    body.querySelector('#pg-btn-reset-settings').addEventListener('click', onResetSettings);
  }

  function setStatus(msg, kind = 'info') {
    if (!panelRoot) return;
    const el = panelRoot.querySelector('.pg-status');
    el.textContent = msg;
    el.className = `pg-status ${kind === 'info' ? '' : kind}`;
  }

  function showAdvanceDialog(beatIdx, beatText) {
    return new Promise((resolve) => {
      const backdrop = doc.createElement('div');
      backdrop.className = 'pg-backdrop';
      const dialog = doc.createElement('div');
      dialog.className = 'pg-dialog';
      dialog.innerHTML = `
        <div class="pg-dialog-body">
          <p>AI 判断：建议推进至第 <strong>${beatIdx + 1}</strong> 幕。</p>
          <div class="pg-preview">${escapeHtml(beatText)}</div>
          <p>是否推进？（会覆盖世界书中的剧情节点条目）</p>
        </div>
        <div class="pg-dialog-actions">
          <button data-act="no">取消</button>
          <button data-act="yes">推进</button>
        </div>
      `;
      doc.body.appendChild(backdrop);
      doc.body.appendChild(dialog);
      const close = (v) => { dialog.remove(); backdrop.remove(); resolve(v); };
      dialog.querySelector('[data-act="yes"]').addEventListener('click', () => close(true));
      dialog.querySelector('[data-act="no"]').addEventListener('click', () => close(false));
      backdrop.addEventListener('click', () => close(false));
    });
  }

  function showEndOfOutlineDialog() {
    return new Promise((resolve) => {
      const backdrop = doc.createElement('div');
      backdrop.className = 'pg-backdrop';
      const dialog = doc.createElement('div');
      dialog.className = 'pg-dialog';
      dialog.innerHTML = `
        <div class="pg-dialog-body">
          <p>剧情已推进至大纲末尾。</p>
          <p>是否扩展大纲、结束剧情，或暂时忽略？</p>
        </div>
        <div class="pg-dialog-actions">
          <button data-act="cancel">取消</button>
          <button data-act="end">结束</button>
          <button data-act="extend">扩展大纲</button>
        </div>
      `;
      doc.body.appendChild(backdrop);
      doc.body.appendChild(dialog);
      const close = (v) => { dialog.remove(); backdrop.remove(); resolve(v); };
      dialog.querySelectorAll('[data-act]').forEach((btn) => {
        btn.addEventListener('click', () => close(btn.dataset.act));
      });
      backdrop.addEventListener('click', () => close('cancel'));
    });
  }

  function makeDraggable(handle, target) {
    let dx = 0, dy = 0, dragging = false;
    handle.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      dragging = true;
      const rect = target.getBoundingClientRect();
      dx = e.clientX - rect.left;
      dy = e.clientY - rect.top;
      e.preventDefault();
    });
    doc.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      target.style.left = (e.clientX - dx) + 'px';
      target.style.top = (e.clientY - dy) + 'px';
      target.style.right = 'auto';
      target.style.bottom = 'auto';
    });
    doc.addEventListener('mouseup', () => { dragging = false; });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  // ===== §8 Event handlers =====
  async function onGenerateOutline() {
    try {
      const settings = loadSettings();
      const promptInput = panelRoot.querySelector('#pg-gen-prompt').value.trim();
      if (!promptInput) { setStatus('请先输入故事提示', 'error'); return; }
      const characterName = panelRoot.querySelector('#pg-char-name').value.trim();
      setStatus('正在生成大纲...', 'info');
      const outline = await generateOutlineByAI(promptInput, settings, characterName);
      panelRoot.querySelector('#pg-outline').value = outline;
      setStatus('大纲生成完成，请检查后点击保存', 'success');
    } catch (e) {
      setStatus(`生成失败：${e.message}`, 'error');
    }
  }

  function onSaveOutline() {
    const chatId = ST.getChatId();
    const state = loadChatState(chatId);
    state.outline = panelRoot.querySelector('#pg-outline').value;
    state.characterName = panelRoot.querySelector('#pg-char-name').value.trim();
    saveChatState(chatId, state);
    setStatus('大纲与主角姓名已保存', 'success');
  }

  function onSplitManual() {
    const chatId = ST.getChatId();
    const state = loadChatState(chatId);
    if (!state.outline.trim()) { setStatus('请先填写大纲', 'error'); return; }
    if (state.beats.length > 0 && !confirm('重新切分将重置当前节点进度。是否继续？')) return;
    state.beats = splitOutlineByDelimiter(state.outline);
    state.currentBeatIndex = state.beats.length > 0 ? 0 : -1;
    saveChatState(chatId, state);
    renderActiveTab();
    setStatus(`已切分为 ${state.beats.length} 个节点`, 'success');
  }

  async function onSplitAI() {
    try {
      const settings = loadSettings();
      const chatId = ST.getChatId();
      const state = loadChatState(chatId);
      if (!state.outline.trim()) { setStatus('请先填写大纲', 'error'); return; }
      const count = parseInt(panelRoot.querySelector('#pg-split-count').value, 10);
      if (state.beats.length > 0 && !confirm('重新切分将重置当前节点进度。是否继续？')) return;
      setStatus('正在 AI 切分...', 'info');
      const beats = await splitOutlineByAI(state.outline, count, settings);
      state.beats = beats;
      state.currentBeatIndex = 0;
      saveChatState(chatId, state);
      renderActiveTab();
      setStatus(`AI 切分完成，共 ${beats.length} 个节点`, 'success');
    } catch (e) {
      setStatus(`切分失败：${e.message}`, 'error');
    }
  }

  function onManualMove(delta) {
    const chatId = ST.getChatId();
    const state = loadChatState(chatId);
    if (state.beats.length === 0) { setStatus('尚未切分节点', 'error'); return; }
    const start = state.currentBeatIndex < 0 ? 0 : state.currentBeatIndex;
    const next = start + delta;
    if (next < 0 || next >= state.beats.length) {
      setStatus('已到达边界', 'info');
      return;
    }
    state.currentBeatIndex = next;
    saveChatState(chatId, state);
    renderActiveTab();
    setStatus(`已切换至第 ${next + 1} 幕（手动，未自动写入世界书）`, 'info');
  }

  async function onManualWriteWI() {
    try {
      const settings = loadSettings();
      const chatId = ST.getChatId();
      const state = loadChatState(chatId);
      if (state.currentBeatIndex < 0) { setStatus('未选中节点', 'error'); return; }
      await writeRollingEntry(state, settings);
      saveChatState(chatId, state);
      setStatus(`已写入世界书：第 ${state.currentBeatIndex + 1} 幕`, 'success');
    } catch (e) {
      setStatus(`写入失败：${e.message}`, 'error');
    }
  }

  function onEditBeat(idx) {
    const chatId = ST.getChatId();
    const state = loadChatState(chatId);
    const newText = win.prompt('编辑节点内容：', state.beats[idx]);
    if (newText === null) return;
    state.beats[idx] = newText.trim();
    saveChatState(chatId, state);
    renderActiveTab();
  }

  function onDeleteBeat(idx) {
    if (!win.confirm(`删除第 ${idx + 1} 幕？`)) return;
    const chatId = ST.getChatId();
    const state = loadChatState(chatId);
    state.beats.splice(idx, 1);
    clampBeatIndex(state);
    saveChatState(chatId, state);
    renderActiveTab();
  }

  function onSaveSettings() {
    const settings = loadSettings();
    settings.triggerInterval = parseInt(panelRoot.querySelector('#pg-set-n').value, 10) || DEFAULT_SETTINGS.triggerInterval;
    settings.contextWindow = parseInt(panelRoot.querySelector('#pg-set-m').value, 10) || DEFAULT_SETTINGS.contextWindow;
    settings.beatCount = parseInt(panelRoot.querySelector('#pg-set-count').value, 10) || DEFAULT_SETTINGS.beatCount;
    settings.generatePromptTpl = panelRoot.querySelector('#pg-tpl-gen').value;
    settings.splitPromptTpl = panelRoot.querySelector('#pg-tpl-split').value;
    settings.judgePromptTpl = panelRoot.querySelector('#pg-tpl-judge').value;
    settings.advancePromptTpl = panelRoot.querySelector('#pg-tpl-adv').value;
    saveSettings(settings);
    setStatus('设置已保存', 'success');
  }

  function onResetSettings() {
    if (!win.confirm('恢复默认设置？')) return;
    saveSettings({ ...DEFAULT_SETTINGS });
    renderActiveTab();
    setStatus('已恢复默认设置', 'success');
  }

  // ===== §9 Chat-switch handling =====
  // Re-render the panel when the user switches chats, so the new chat's outline /
  // beats / current index show immediately.
  function onChatChanged() {
    if (panelOpen) renderActiveTab();
  }

  // ===== §10 Init =====
  function cleanup() {
    try {
      const s = doc.getElementById(STYLE_ID);
      if (s) s.remove();
      const t = doc.getElementById(TOGGLE_BTN_ID);
      if (t) t.remove();
      if (panelRoot) { panelRoot.remove(); panelRoot = null; panelOpen = false; }
    } catch (e) { console.warn(`[${SCRIPT_ID}] cleanup error:`, e); }
  }

  function startUI() {
    injectCSS();
    injectToggleButton();
    buildPanel();
    hidePanel();
    ST.onMessage(onMessageReceived);
    ST.onChatChanged(onChatChanged);

    // When the iframe unloads (script disabled, page reload), remove what we injected.
    window.addEventListener('pagehide', cleanup);

    console.log(`[${SCRIPT_ID}] ready`);
  }

  function init() {
    try {
      if (doc.readyState === 'loading') {
        doc.addEventListener('DOMContentLoaded', startUI, { once: true });
      } else {
        startUI();
      }
    } catch (e) {
      console.error(`[${SCRIPT_ID}] init failed:`, e);
    }
  }

  init();
})();
