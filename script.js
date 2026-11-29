// ==UserScript==
// @name         Coursera Auto-Advance (v6.0 - Smart Submit + Smart Gemini Page Agent)
// @namespace    https://tampermonkey.net/
// @version      6.0
// @description  Systematic Coursera automation: videos, readings, ungraded plugins, numbered lecture downloads, progress ledger, catch-up, watchdog recovery, CSV report, topmost-verified + Gemini-powered Smart Quiz Submission, and Smart Gemini Page Agent for Coach Dialogues & unknown pages.
// @author       AutoNavigator
// @match        https://www.coursera.org/learn/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=coursera.org
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @connect      generativelanguage.googleapis.com
// @connect      aiplatform.googleapis.com
// @connect      *
// @noframes
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  if (window.__courseraAutoV5) return; // never run two loops at once
  window.__courseraAutoV5 = true;

  // ====================================================================
  // 1. CONFIG
  // ====================================================================
  const CONFIG = {
    initialLoadGap: 3000,     // gap after content has loaded, before touching it
    postActionGap: 3000,      // gap after seek/scroll, before verifying + moving on
    navSettleMs: 1500,        // wait after any SPA URL change so old DOM unmounts cleanly
    maxMediaWait: 20000,      // max wait for a FRESH player / content
    maxStaleWait: 6000,       // max wait for a reading page's heading to change
    maxAttempts: 3,           // retries per item if completion is not confirmed
    seekFromEnd: 1.5,         // seconds before the end to jump to
    videoEndTimeout: 20000,   // max wait for the video to really reach its end
    strictCompletion: true,   // true = pause when an item can't be confirmed complete (never skips)
    fastForwardDone: true,    // completed videos/readings in ledger are passed quickly (quizzes always verified live)
    catchUp: true,            // on start, go back to earlier unfinished items in the sidebar
    watchdogMs: 150000,       // no progress for this long -> reload page (max 2x per item)
    download: {
      enabled: true,          // download each lecture (can also be toggled in the panel)
      urlWait: 8000,          // max wait for the direct video URL
      afterTriggerDelay: 4000,// pause after starting a download (lets the IDM dialog be handled)
      numbering: true         // prefix file names with a running number: "012 - Title.mp4"
    },
    quiz: {
      enabled: true,          // auto-solve MCQ/text quizzes, Coach dialogues, and unknown pages via Gemini
      autoStart: true,        // automatically click Start / Resume / Open assignment
      autoSubmit: true,       // automatically check Honor Code -> Submit -> Confirm modal -> wait for grade -> blue Next item
      loadWait: 18000,        // max wait for Start button or MCQ questions to render
      resultWait: 60000,      // max wait after confirming submit for "Your grade" result page + blue Next item button
      resultPauseMs: 1500,    // brief pause once result page appears before clicking blue Next item
      smartSubmitSteps: 6,    // max Gemini AI recovery steps if submission hits an unexpected UI/error
      models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'],
      apiKey: ''
    },
    smart: {
      maxSteps: 16,           // max AI reasoning/interaction steps on Coach dialogues or unknown pages
      replyStableMs: 2200,    // how long Coach/page text must stay unchanged before AI replies
      replyTimeoutMs: 25000   // max wait for Coach/AI to finish streaming a reply
    },
    debug: true
  };

  // ====================================================================
  // 2. BASIC HELPERS
  // ====================================================================
  const log = (...a) => { if (CONFIG.debug) console.log('[Coursera Auto]', ...a); };
  const here = () => location.pathname;
  const rawSleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  };
  const sstore = {
    get(k, d) { try { const v = sessionStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch (e) {} },
    del(k) { try { sessionStorage.removeItem(k); } catch (e) {} }
  };

  let userPaused = store.get('cta_paused', '0') === '1';
  let downloadsOn = store.get('cta_dl', CONFIG.download.enabled ? '1' : '0') === '1';
  let quizAutoOn = store.get('cta_quiz', CONFIG.quiz.enabled ? '1' : '0') === '1';
  const getGeminiKey = () => (store.get('cta_gemini_key', '') || CONFIG.quiz.apiKey || '').trim();

  const state = {
    stale: [],
    lastHeading: '',
    lastPath: '',
    catchUpDone: false,
    session: { done: 0, failed: 0, downloaded: 0 }
  };

  const watch = { armed: true, last: Date.now() };
  const beat = () => { watch.last = Date.now(); };

  async function sleep(ms) {
    await rawSleep(ms);
    while (userPaused) await rawSleep(300);
  }

  async function waitFor(fn, timeout, interval = 250) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      let r = null;
      try { r = fn(); } catch (e) { r = null; }
      if (r) return r;
      await sleep(interval);
    }
    return null;
  }

  async function waitForPathChange(path) {
    while (here() === path) await sleep(500);
  }

  async function park(path, text, bg) {
    setStatus(text, bg);
    watch.armed = false;
    await waitForPathChange(path);
    watch.armed = true;
    beat();
  }

  function isInViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
  }

  // Returns true if an in-viewport element is covered by a modal backdrop / foreground layer
  function isElementObscured(el) {
    if (!isVisible(el)) return true;
    if (!isInViewport(el)) return false;
    const r = el.getBoundingClientRect();
    const cx = Math.min(window.innerWidth - 2, Math.max(2, r.left + r.width / 2));
    const cy = Math.min(window.innerHeight - 2, Math.max(2, r.top + r.height / 2));
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || hit.closest('#cta-panel')) return false;
    return !(el === hit || el.contains(hit) || hit.contains(el));
  }

  async function robustClick(el) {
    if (!el || !el.isConnected) return false;
    try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
    await rawSleep(220);
    try { el.focus({ preventScroll: true }); } catch (e) {}
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const evtInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...evtInit, pointerId: 1, isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mousedown', evtInit));
      el.dispatchEvent(new PointerEvent('pointerup', { ...evtInit, pointerId: 1, isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mouseup', evtInit));
    } catch (e) {}
    el.click();
    return true;
  }

  function dispatchEnterKey(el) {
    if (!el || !el.isConnected) return;
    try { el.focus({ preventScroll: true }); } catch (e) {}
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  function setSmartInputValue(el, value) {
    if (!el || !el.isConnected) return false;
    try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
    try { el.focus(); } catch (e) {}

    if (el.isContentEditable) {
      try {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        if (!document.execCommand('insertText', false, value)) {
          el.textContent = value;
        }
      } catch (e) {
        el.textContent = value;
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }

    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  // ====================================================================
  // 3. PROGRESS LEDGER (per course, survives reloads)
  // ====================================================================
  const courseSlug = () => (location.pathname.match(/^\/learn\/([^/]+)/) || [])[1] || 'unknown';
  const ledgerKey = () => 'cta_ledger:' + courseSlug();

  function ledgerLoad() {
    try { return JSON.parse(store.get(ledgerKey(), '{}')); } catch (e) { return {}; }
  }
  function ledgerRecord(path, patch) {
    const l = ledgerLoad();
    l[path] = Object.assign({}, l[path], patch, { ts: Date.now() });
    store.set(ledgerKey(), JSON.stringify(l));
    updateStats();
    return l[path];
  }
  function nextSeq() {
    const k = 'cta_seq:' + courseSlug();
    const n = (parseInt(store.get(k, '0'), 10) || 0) + 1;
    store.set(k, String(n));
    return n;
  }
  function legacyDownloaded(path) {
    try { return JSON.parse(store.get('cta_idm_done', '[]')).includes(path); } catch (e) { return false; }
  }

  function exportReport() {
    const l = ledgerLoad();
    const rows = Object.entries(l).map(([path, v]) => [
      path, v.title || '', v.type || '', v.status || '', v.downloaded ? 'yes' : 'no',
      v.seq || '', v.file || '', v.downloadError || '', v.ts ? new Date(v.ts).toISOString() : ''
    ]);
    const esc = (x) => '"' + String(x).replace(/"/g, '""') + '"';
    const csv = ['path,title,type,status,downloaded,seq,file,downloadError,time']
      .concat(rows.map((r) => r.map(esc).join(','))).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `coursera-report-${courseSlug()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    log('Report exported', rows.length, 'rows');
  }

  // ====================================================================
  // 4. CONTROL PANEL
  // ====================================================================
  const ui = {};
  const el = (tag, styles, text) => {
    const e = document.createElement(tag);
    Object.assign(e.style, styles || {});
    if (text) e.textContent = text;
    return e;
  };

  function buildPanel() {
    ui.root = el('div', {
      position: 'fixed', top: '12px', right: '80px', zIndex: '999999', width: '340px',
      background: '#111827', color: '#f9fafb', borderRadius: '12px', overflow: 'hidden',
      fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif', fontSize: '12px',
      boxShadow: '0 6px 18px rgba(0,0,0,.35)'
    });
    ui.root.id = 'cta-panel';

    const head = el('div', {
      display: 'flex', justifyContent: 'space-between', alignItems: 'center',
      padding: '6px 10px', background: '#1f2937', cursor: 'pointer', fontWeight: '700'
    });
    head.appendChild(el('span', {}, 'Coursera Auto v6.0'));
    ui.toggle = el('span', {}, '–');
    head.appendChild(ui.toggle);

    ui.body = el('div', { padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: '6px' });
    ui.status = el('div', {
      padding: '6px 8px', borderRadius: '8px', background: '#1f2937',
      fontWeight: '700', lineHeight: '1.3', wordBreak: 'break-word'
    }, 'Ready');
    ui.item = el('div', { opacity: '.85', wordBreak: 'break-word' }, '');
    ui.stats = el('div', { opacity: '.85' }, '');
    const row = el('div', { display: 'flex', flexWrap: 'wrap', gap: '6px' });
    const quizRow = el('div', {
      display: 'flex', flexWrap: 'wrap', gap: '6px',
      paddingTop: '6px', borderTop: '1px solid #374151'
    });

    const mkBtn = (parent, label, onClick, bg = '#374151') => {
      const b = el('button', {
        padding: '4px 8px', border: 'none', borderRadius: '6px', background: bg,
        color: '#f9fafb', cursor: 'pointer', fontSize: '12px'
      }, label);
      b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
      parent.appendChild(b);
      return b;
    };

    ui.btnPause = mkBtn(row, '', () => {
      userPaused = !userPaused;
      store.set('cta_paused', userPaused ? '1' : '0');
      beat();
      renderPanelState();
    });
    mkBtn(row, '⏭ Skip', () => {
      const b = getNextButton();
      if (b && !isDisabled(b)) { markVideosStale(); rememberHeading(); b.click(); log('Manual skip'); }
    });
    ui.btnDl = mkBtn(row, '', () => {
      downloadsOn = !downloadsOn;
      store.set('cta_dl', downloadsOn ? '1' : '0');
      renderPanelState();
    });
    mkBtn(row, '↩ Catch-up', () => { catchUp(true).catch((e) => log('catch-up error', e)); });
    mkBtn(row, '📋 Report', exportReport);

    ui.btnQuiz = mkBtn(quizRow, '', () => {
      quizAutoOn = !quizAutoOn;
      store.set('cta_quiz', quizAutoOn ? '1' : '0');
      renderPanelState();
    });
    mkBtn(quizRow, '🤖 Solve Now', () => {
      solveCurrentPageNow().catch((e) => setStatus('⚠️ AI error: ' + e.message, '#dc2626'));
    }, '#2563eb');
    mkBtn(quizRow, '🧪 Test Key', () => {
      testGeminiKey().catch((e) => setStatus('❌ Key test failed: ' + e.message, '#dc2626'));
    }, '#0f766e');
    mkBtn(quizRow, '🔑 Key', () => {
      const cur = getGeminiKey();
      const val = prompt('Enter Gemini / Vertex Express API Key (leave empty to revert to CONFIG key):', cur);
      if (val !== null) {
        store.set('cta_gemini_key', val.trim());
        store.set('cta_gemini_route', '');
        renderPanelState();
        setStatus(val.trim() ? '🔑 API key saved — click Test Key' : '🔑 Reverted to CONFIG key', '#059669');
      }
    });

    ui.body.append(ui.status, ui.item, ui.stats, row, quizRow);
    head.addEventListener('click', () => {
      const hidden = ui.body.style.display === 'none';
      ui.body.style.display = hidden ? 'flex' : 'none';
      ui.toggle.textContent = hidden ? '–' : '+';
    });
    ui.root.append(head, ui.body);
    document.body.appendChild(ui.root);
    renderPanelState();
  }

  let lastStatus = { text: 'Ready', bg: '#1f2937' };
  function renderPanelState() {
    ui.btnPause.textContent = userPaused ? '▶ Resume' : '⏸ Pause';
    ui.btnDl.textContent = downloadsOn ? '⬇ DL: ON' : '⬇ DL: OFF';
    if (ui.btnQuiz) {
      const hasKey = !!getGeminiKey();
      ui.btnQuiz.textContent = quizAutoOn ? (hasKey ? '🤖 AI: ON' : '🤖 AI: No Key') : '🤖 AI: OFF';
    }
    ui.status.textContent = userPaused ? '⏸ Paused - click Resume' : lastStatus.text;
    ui.status.style.background = userPaused ? '#6b7280' : lastStatus.bg;
  }
  function setStatus(text, bg = '#1f2937') {
    lastStatus = { text, bg };
    renderPanelState();
    beat();
    log(text);
  }
  function updateStats() {
    if (!ui.stats) return;
    let done = 0, failed = 0, stopped = 0, dl = 0;
    for (const v of Object.values(ledgerLoad())) {
      if (v.status === 'done') done++;
      else if (v.status === 'failed') failed++;
      else if (v.status === 'stopped') stopped++;
      if (v.downloaded) dl++;
    }
    ui.stats.textContent = `✅ ${done}   ⚠️ ${failed}   🛑 ${stopped}   ⬇ ${dl}   · this session: ${state.session.done}`;
  }
  function showItemInfo(item) {
    const items = getSidebarItems();
    const i = items.findIndex((x) => x.path === item.path);
    const pos = i >= 0 ? `Item ${i + 1}/${items.length} · ` : '';
    ui.item.textContent = `${pos}${item.type} · ${item.title || '...'}`;
  }

  // ====================================================================
  // 5. COLOUR + SIDEBAR + BUTTON HELPERS
  // ====================================================================
  function parseColor(str) {
    if (!str) return null;
    const n = str.match(/-?\d*\.?\d+/g);
    if (!n || n.length < 3) return null;
    return { r: +n[0], g: +n[1], b: +n[2], a: n.length > 3 ? +n[3] : 1 };
  }
  const isGreen = (c) => !!c && c.a > 0.5 && c.g > c.r + 30 && c.g > c.b + 30;
  const isBlue = (c) => !!c && c.a > 0.5 && c.b > c.r + 40 && c.b > 120;

  function hasBlueBackground(node) {
    if (!node) return false;
    for (const n of [node, node.firstElementChild, node.parentElement]) {
      if (n && isBlue(parseColor(getComputedStyle(n).backgroundColor))) return true;
    }
    return false;
  }

  const ITEM_LINK_SELECTOR = [
    'lecture', 'supplement', 'quiz', 'exam', 'discussionPrompt', 'ungradedLti',
    'gradedLti', 'assignment-submission', 'peer', 'programming', 'lab', 'ungradedLab',
    'ungradedWidget', 'widget', 'coach', 'dialogue', 'roleplay'
  ].map((s) => `a[href*="/${s}/" i]`).join(',');

  function cardOf(link) {
    let card = link;
    for (let i = 0; i < 4; i++) {
      const p = card.parentElement;
      if (!p || p.querySelectorAll(ITEM_LINK_SELECTOR).length > 1) break;
      card = p;
    }
    return card;
  }

  function getSidebarItems() {
    const seen = new Set();
    const out = [];
    for (const a of document.querySelectorAll(ITEM_LINK_SELECTOR)) {
      let p;
      try { p = new URL(a.href, location.origin).pathname; } catch (e) { continue; }
      if (seen.has(p)) continue;
      seen.add(p);
      out.push({ path: p, link: a, card: cardOf(a), type: typeOfPath(p) });
    }
    return out;
  }

  function getActiveSidebarCard() {
    const path = here();
    const basePath = path.replace(/\/(attempt|view-submission)\/?$/, '');
    const link = Array.from(document.querySelectorAll(ITEM_LINK_SELECTOR)).find((a) => {
      try {
        const p = new URL(a.href, location.origin).pathname;
        return p === path || p === basePath;
      } catch (e) { return false; }
    });
    return link ? cardOf(link) : null;
  }

  function cardIsDone(card) {
    if (!card) return false;
    for (const n of [card, ...card.querySelectorAll('*')]) {
      const label = ((n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || '').toLowerCase();
      if (/\bcompleted?\b/.test(label) && !/not completed|incomplete/.test(label)) return true;
      if (n.children.length === 0 && (n.textContent || '').trim().toLowerCase() === 'completed') return true;
      const cs = getComputedStyle(n);
      if (isGreen(parseColor(cs.backgroundColor)) || isGreen(parseColor(cs.fill)) || isGreen(parseColor(cs.stroke))) return true;
    }
    return false;
  }

  function cardTitle(card) {
    if (!card) return '';
    const lines = textOf(card).split('\n').map((s) => s.trim()).filter(Boolean)
      .filter((l) => !/^(completed|not started|in progress)$/i.test(l));
    return (lines[0] || '').replace(/\s*(video|reading|quiz|practice quiz|practice assignment|graded assignment|ungraded assignment|discussion prompt|dialogue|lab|peer-graded assignment|ungraded plugin)\s*•.*$/i, '').trim();
  }

  function slugTitle(path) {
    const parts = path.split('/').filter(Boolean);
    const tail = parts[parts.length - 1];
    let last = /^(attempt|view-submission)$/i.test(tail) ? (parts[parts.length - 2] || '') : (tail || '');
    try { last = decodeURIComponent(last); } catch (e) {}
    return last.replace(/[-_]+/g, ' ').trim();
  }

  function itemTitle(path) {
    const h = document.querySelector('h1');
    return cardTitle(getActiveSidebarCard()) || textOf(h) || slugTitle(path);
  }

  const textOf = (e) => ((e && (e.innerText || e.textContent)) || '').trim();
  const isDisabled = (e) => !!e && (e.disabled || e.getAttribute('aria-disabled') === 'true');
  const isVisible = (e) => {
    if (!e || !e.isConnected) return false;
    const cs = getComputedStyle(e);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  function getNextButton() {
    const matches = Array.from(document.querySelectorAll('button, a')).filter((e) => {
      if (!isVisible(e) || e.closest('#cta-panel')) return false;
      const t = ((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '')).replace(/\s+/g, ' ').toLowerCase();
      return t.includes('next item') || t.includes('next lesson');
    });
    return matches.find(hasBlueBackground) || matches[0] || null;
  }

  function getMarkCompleteButton() {
    return Array.from(document.querySelectorAll('button')).find((b) => {
      if (!isVisible(b) || b.closest('#cta-panel')) return false;
      const t = (b.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return t.includes('mark as completed') || t.includes('mark as complete');
    }) || null;
  }

  function hasCompletedToggleInMain() {
    return Array.from(document.querySelectorAll('main button, [role="main"] button')).some((b) => {
      if (!isVisible(b) || b.closest('#cta-panel, nav, aside')) return false;
      return /^completed$/i.test(textOf(b));
    });
  }

  function isCurrentItemComplete() {
    const btn = getNextButton();
    let byButton = false;
    if (btn) {
      for (const node of [btn, btn.firstElementChild]) {
        if (node && isBlue(parseColor(getComputedStyle(node).backgroundColor))) { byButton = true; break; }
      }
    }
    return byButton || cardIsDone(getActiveSidebarCard()) || hasCompletedToggleInMain();
  }

  // ====================================================================
  // 6. ITEM TYPE
  // ====================================================================
  function typeOfPath(path) {
    const parts = path.split('/').filter(Boolean);
    const seg = ((parts[0] === 'learn' ? parts[2] : '') || '').toLowerCase();
    if (seg === 'lecture') return 'video';
    if (['supplement', 'discussionprompt', 'ungradedwidget', 'widget', 'ungradedlti', 'ungradedlab'].includes(seg)) return 'reading';
    if (['quiz', 'exam', 'assignment-submission', 'assignment', 'assessment'].includes(seg)) return 'quiz';
    if (/\/(attempt|view-submission)(\/|$)/i.test(path)) return 'quiz';
    if (['coach', 'dialogue', 'roleplay'].includes(seg)) return 'smart';
    if (['gradedlti', 'peer', 'programming', 'lab'].includes(seg)) return 'stop';
    if (seg === '' || seg === 'home') return 'idle';
    return 'unknown';
  }

  async function resolveUnknown() {
    setStatus('🧠 Unknown page — inspecting...', '#4b5563');
    await sleep(CONFIG.initialLoadGap);
    if (getMarkCompleteButton()) return 'reading';
    if (getVisibleVideos().length) return 'video';
    if (extractQuizData().questions.length || findStartQuizButton(false) || isResultPageVisible() || isReadyToSubmitModalOpen(null)) return 'quiz';
    if (quizAutoOn && getGeminiKey()) return 'smart';
    const txt = textOf(getActiveSidebarCard()).toLowerCase();
    if (/\b(ungraded plugin|ungraded|reading|discussion)\b/.test(txt)) return 'reading';
    if (/\b(quiz|exam|assignment|assessment)\b/.test(txt)) return 'quiz';
    if (/\b(lab|peer|graded)\b/.test(txt)) return 'stop';
    return 'reading';
  }

  // ====================================================================
  // 7. VIDEO: freshness, download, completion
  // ====================================================================
  function getVisibleVideos() {
    return Array.from(document.querySelectorAll('video')).filter(isVisible);
  }

  function markVideosStale() {
    for (const v of document.querySelectorAll('video')) state.stale.push({ el: v, src: v.currentSrc });
    if (state.stale.length > 30) state.stale.splice(0, state.stale.length - 30);
  }
  const isStaleVideo = (v) => state.stale.some((s) => s.el === v && s.src === v.currentSrc);

  function isFreshVideo(v) {
    if (!v || !v.isConnected) return false;
    if (v.readyState < 1) return false;
    if (!isFinite(v.duration) || v.duration <= 0) return false;
    if (v.ended) return false;
    return !isStaleVideo(v);
  }

  async function acquireVideo(path) {
    const deadline = Date.now() + CONFIG.maxMediaWait;
    while (Date.now() < deadline) {
      if (here() !== path) return null;
      const v = getVisibleVideos().find(isFreshVideo);
      if (v) {
        setStatus('⏳ Video loaded. Waiting before action...', '#4b5563');
        await sleep(CONFIG.initialLoadGap);
        if (here() !== path) return null;
        if (isFreshVideo(v) && getVisibleVideos().includes(v)) return v;
        continue;
      }
      await sleep(300);
    }
    return null;
  }

  function reloadOnce(path) {
    const key = 'cta_reload:' + path;
    if (sstore.get(key, '')) return false;
    sstore.set(key, '1');
    setStatus('🔄 Player never loaded - reloading page...', '#d97706');
    setTimeout(() => location.reload(), 800);
    return true;
  }

  function rememberHeading() {
    const h = document.querySelector('h1');
    if (textOf(h)) state.lastHeading = textOf(h);
  }

  function pickMediaUrl(video) {
    const isHttp = (u) => /^https?:\/\//i.test(u || '');
    const isMp4 = (u) => /\.mp4(\?|#|$)/i.test(u);
    if (isHttp(video.currentSrc) && !/\.(m3u8|mpd)(\?|#|$)/i.test(video.currentSrc)) return video.currentSrc;

    const urls = [];
    const add = (u) => { try { const a = new URL(u, location.href); if (isHttp(a.href)) urls.push(a.href); } catch (e) {} };
    add(video.src);
    video.querySelectorAll('source').forEach((s) => add(s.src));
    document.querySelectorAll('a[href]').forEach((a) => { if (isMp4(a.href)) add(a.href); });
    try { performance.getEntriesByType('resource').forEach((e) => { if (isMp4(e.name)) add(e.name); }); } catch (e) {}
    const mp4s = urls.filter((u) => isMp4(u) && !/thumb|poster|preview/i.test(u));
    return mp4s.length ? mp4s[mp4s.length - 1] : null;
  }

  function lectureFileName(title, seq) {
    let t = (title || 'coursera-lecture').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
    const prefix = CONFIG.download.numbering && seq ? String(seq).padStart(3, '0') + ' - ' : '';
    return prefix + t + '.mp4';
  }

  function gmDownload(url, name) {
    if (typeof GM_download !== 'function') {
      log('GM_download is not available (needs Tampermonkey + "@grant GM_download").');
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
      try {
        GM_download({
          url, name, saveAs: false,
          onload: () => done(true),
          onerror: (e) => {
            const code = e && e.error;
            log('GM_download reported', code, e && e.details);
            if (['not_enabled', 'not_whitelisted', 'not_permitted', 'not_supported'].includes(code)) {
              done(false);
            } else done(true);
          },
          ontimeout: () => done(false)
        });
      } catch (e) { log('GM_download threw', e); done(false); }
      setTimeout(() => done(true), 4000);
    });
  }

  async function downloadLecture(video, path, item) {
    if (!downloadsOn) return;
    const entry = ledgerLoad()[path] || {};
    if (entry.downloaded || legacyDownloaded(path)) { log('Download: already have this lecture'); return; }

    setStatus('⬇️ Waiting for playback + video URL...', '#7c3aed');
    try { await video.play(); } catch (e) {}
    await waitFor(() => here() !== path || (video.currentTime > 0.5 && video.readyState >= 3), 8000, 250);
    if (here() !== path) return;

    const url = await waitFor(() => here() !== path || pickMediaUrl(video), CONFIG.download.urlWait, 500);
    if (here() !== path) return;
    if (typeof url !== 'string') {
      ledgerRecord(path, { downloadError: 'no-url' });
      setStatus('⚠️ No direct video URL found - continuing', '#d97706');
      await sleep(1200);
      return;
    }

    let seq = entry.seq;
    if (!seq) { seq = nextSeq(); ledgerRecord(path, { seq }); }
    const name = lectureFileName(item.title, seq);
    setStatus('⬇️ Downloading: ' + name, '#7c3aed');

    if (await gmDownload(url, name)) {
      ledgerRecord(path, { downloaded: true, file: name, downloadError: '' });
      state.session.downloaded++;
      await sleep(CONFIG.download.afterTriggerDelay);
    } else {
      ledgerRecord(path, { downloadError: 'refused' });
      setStatus('⚠️ Download was refused - continuing', '#d97706');
      await sleep(1500);
    }
  }

  async function handleVideo(path, item) {
    setStatus('🎬 VIDEO: waiting for player to load...', '#2563eb');
    const video = await acquireVideo(path);
    if (here() !== path) return 'advanced';

    if (!video) {
      if (reloadOnce(path)) await sleep(30000);
      return 'failed';
    }

    markVideosStale();
    rememberHeading();
    item.title = itemTitle(path);
    showItemInfo(item);
    video.muted = true;

    await downloadLecture(video, path, item);
    if (here() !== path) return 'advanced';

    for (let attempt = 1; attempt <= CONFIG.maxAttempts; attempt++) {
      if (attempt > 1) {
        setStatus(`🔁 Retry ${attempt}/${CONFIG.maxAttempts}...`, '#d97706');
        try { video.currentTime = 0; } catch (e) {}
      }

      try { await video.play(); } catch (e) {}
      await sleep(1500);
      if (here() !== path) return 'advanced';

      const dur = video.duration;
      setStatus('⏩ Jumping to the end of the video...', '#2563eb');
      video.currentTime = Math.max(0, dur - CONFIG.seekFromEnd);
      try { await video.play(); } catch (e) {}

      await waitFor(() => {
        if (here() !== path) return true;
        if (video.paused && !video.ended) video.play().catch(() => {});
        return video.ended || video.currentTime >= dur - 0.3;
      }, CONFIG.videoEndTimeout);
      if (here() !== path) return 'advanced';

      setStatus('⏳ Video finished. Waiting before verifying...', '#4b5563');
      await sleep(CONFIG.postActionGap);
      if (here() !== path) return 'advanced';

      if (await waitFor(isCurrentItemComplete, 6000, 500)) {
        sstore.del('cta_reload:' + path);
        setStatus('✅ Video completed', '#059669');
        return 'done';
      }
      log(`Attempt ${attempt}: completion not confirmed`);
    }
    return 'failed';
  }

  // ====================================================================
  // 8. READING & UNGRADED PLUGINS / WIDGETS
  // ====================================================================
  async function waitForReadingContent(path) {
    const start = Date.now();
    while (Date.now() - start < CONFIG.maxMediaWait) {
      if (here() !== path) return false;
      const h = document.querySelector('h1');
      const t = textOf(h);
      const changed = (t && (t !== state.lastHeading || Date.now() - start > CONFIG.maxStaleWait));
      if (changed && document.readyState === 'complete') {
        state.lastHeading = t;
        return true;
      }
      if (Date.now() - start > 1500 && getMarkCompleteButton() && document.readyState === 'complete') {
        if (t) state.lastHeading = t;
        return true;
      }
      await sleep(300);
    }
    return false;
  }

  function getScrollContainers() {
    const out = [document.scrollingElement || document.documentElement];
    for (const e of document.querySelectorAll('main, [role="main"], div, section')) {
      if (e.closest('nav, aside, [role="navigation"], #cta-panel')) continue;
      if (e.clientHeight < 150 || e.scrollHeight <= e.clientHeight + 40) continue;
      if (e.querySelector(ITEM_LINK_SELECTOR)) continue;
      const oy = getComputedStyle(e).overflowY;
      if (oy === 'auto' || oy === 'scroll') out.push(e);
    }
    return out;
  }

  async function scrollToBottom() {
    const targets = getScrollContainers();
    for (let step = 1; step <= 5; step++) {
      for (const e of targets) e.scrollTop = ((e.scrollHeight - e.clientHeight) * step) / 5;
      await sleep(300);
    }
  }

  async function handleReading(path, item) {
    setStatus('📖 READING / PLUGIN: waiting for content to load...', '#d97706');
    await waitForReadingContent(path);
    if (here() !== path) return 'advanced';
    item.title = itemTitle(path);
    showItemInfo(item);

    setStatus('⏳ Content loaded. Waiting before action...', '#4b5563');
    await sleep(CONFIG.initialLoadGap);

    for (let attempt = 1; attempt <= CONFIG.maxAttempts; attempt++) {
      if (here() !== path) return 'advanced';
      if (attempt > 1) setStatus(`🔁 Retry ${attempt}/${CONFIG.maxAttempts}...`, '#d97706');

      setStatus('📜 Scrolling to bottom...', '#d97706');
      await scrollToBottom();

      const markBtn = await waitFor(() => {
        const b = getMarkCompleteButton();
        return b && !isDisabled(b) ? b : null;
      }, 4500, 300);

      if (markBtn) {
        setStatus('✅ Clicking "Mark as completed"...', '#059669');
        await robustClick(markBtn);
        await sleep(1200);
      }

      setStatus('⏳ Waiting before verifying completion...', '#4b5563');
      await sleep(CONFIG.postActionGap);
      if (here() !== path) return 'advanced';

      if (await waitFor(isCurrentItemComplete, 6000, 500)) {
        setStatus('✅ Item completed', '#059669');
        return 'done';
      }
      log(`Attempt ${attempt}: completion not confirmed`);
    }
    return 'failed';
  }

  // ====================================================================
  // 8B. GEMINI API CLIENT (Auto-Routed AI Studio + Vertex Express)
  // ====================================================================
  const GEMINI_ENDPOINTS = [
    {
      id: 'aistudio',
      label: 'AI Studio',
      buildUrl: (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
    },
    {
      id: 'vertex',
      label: 'Vertex Express',
      buildUrl: (model) => `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`
    }
  ];

  function postGeminiOnce(endpoint, model, apiKey, promptText, expectJson = true) {
    const url = endpoint.buildUrl(model);
    const body = {
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      generationConfig: { temperature: 0.2 }
    };
    if (expectJson) body.generationConfig.responseMimeType = 'application/json';

    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        data: JSON.stringify(body),
        timeout: 60000,
        onload: (res) => {
          let data = null;
          try { data = JSON.parse(res.responseText); } catch (e) {}
          if (res.status >= 400 || (data && data.error)) {
            const msg = data?.error?.message || `HTTP ${res.status}`;
            const err = new Error(`${endpoint.label}/${model}: HTTP ${res.status} - ${msg}`);
            err.httpStatus = res.status;
            return reject(err);
          }
          const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
          if (!text) return reject(new Error(`${endpoint.label}/${model}: Empty response`));
          resolve({ text, endpoint: endpoint.label, endpointId: endpoint.id, model });
        },
        onerror: () => reject(new Error(`${endpoint.label}/${model}: Network error`)),
        ontimeout: () => reject(new Error(`${endpoint.label}/${model}: Timed out`))
      });
    });
  }

  async function callGeminiApi(promptText, { expectJson = true, forceProbe = false } = {}) {
    const apiKey = getGeminiKey();
    if (!apiKey) throw new Error('No Gemini API key set');
    if (typeof GM_xmlhttpRequest !== 'function') throw new Error('GM_xmlhttpRequest not granted');

    const keySig = apiKey.slice(0, 8) + ':' + apiKey.slice(-6);
    const attempts = [];

    if (!forceProbe) {
      try {
        const cached = JSON.parse(store.get('cta_gemini_route', 'null'));
        if (cached && cached.keySig === keySig) {
          const ep = GEMINI_ENDPOINTS.find((e) => e.id === cached.endpointId);
          if (ep && cached.model) attempts.push({ ep, model: cached.model });
        }
      } catch (e) {}
    }

    for (const ep of GEMINI_ENDPOINTS) {
      for (const model of CONFIG.quiz.models) {
        if (!attempts.some((a) => a.ep.id === ep.id && a.model === model)) {
          attempts.push({ ep, model });
        }
      }
    }

    const errors = [];
    const deadEndpoints = new Set();

    for (const { ep, model } of attempts) {
      if (deadEndpoints.has(ep.id)) continue;
      try {
        log(`Gemini request -> ${ep.label} / ${model}`);
        const res = await postGeminiOnce(ep, model, apiKey, promptText, expectJson);
        store.set('cta_gemini_route', JSON.stringify({ keySig, endpointId: ep.id, model }));
        return res;
      } catch (err) {
        log('Gemini attempt failed:', err.message);
        if (err.httpStatus === 400 && expectJson && /mime|json/i.test(err.message)) {
          try {
            const res = await postGeminiOnce(ep, model, apiKey, promptText, false);
            store.set('cta_gemini_route', JSON.stringify({ keySig, endpointId: ep.id, model }));
            return res;
          } catch (err2) {
            errors.push(err2.message);
            continue;
          }
        }
        errors.push(err.message);
        if (err.httpStatus === 401 || err.httpStatus === 403) deadEndpoints.add(ep.id);
        else if (err.httpStatus === 429) await rawSleep(2500);
      }
    }

    throw new Error(errors[0] || 'All Gemini endpoints/models failed');
  }

  async function testGeminiKey() {
    setStatus('🧪 Testing API key (AI Studio & Vertex Express)...', '#0f766e');
    const t0 = Date.now();
    const res = await callGeminiApi('Reply with JSON: {"ok":true}', { expectJson: true, forceProbe: true });
    const ms = Date.now() - t0;
    log('Key test response:', res);
    setStatus(`✅ Key OK (${res.endpoint} · ${res.model} · ${ms}ms)`, '#059669');
  }

  // ====================================================================
  // 8C. QUIZ / ASSIGNMENT SOLVER + SMART SUBMISSION ENGINE
  // ====================================================================
  const HONOR_TEXT_RE = /honor code|understand and agree|understand that submitting|academic integrity|work that isn.?t my own|my own work|agree to the|select the checkbox in order to submit|coursera account|deactivation/;
  const START_BTN_RE = /^(start|resume|continue|begin|open|go to|launch)(\s+(your\s+)?(practice\s+|graded\s+|ungraded\s+)?(assignment|quiz|exam|test|assessment|attempt))?$/;
  const RETRY_BTN_RE = /^(try again|retake)(\s+(assignment|quiz|exam|test))?$/;
  const SUBMIT_BTN_RE = /^(yes,?\s*)?(submit|confirm|turn in)(\s+(my|your)?\s*(practice\s+|graded\s+|final\s+)?(assignment|quiz|exam|test|answers|work))?$/;

  const cleanBtnText = (b) => textOf(b).replace(/[→←›»]+/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

  function getOptionContainer(input) {
    const lbl = input.closest('label');
    if (lbl && lbl.querySelectorAll('input[type="radio"], input[type="checkbox"]').length <= 1) return lbl;
    let box = input;
    for (let i = 0; i < 4 && box.parentElement; i++) {
      const p = box.parentElement;
      if (p === document.body || p.tagName === 'MAIN' || p.tagName === 'FORM') break;
      if (p.querySelectorAll('input[type="radio"], input[type="checkbox"]').length > 1) break;
      box = p;
      if (box.matches('label, li, [class*="option" i], [data-testid*="option" i]')) break;
    }
    return box;
  }

  function isHonorCheckbox(input) {
    if (input.type !== 'checkbox') return false;
    let box = input;
    for (let i = 0; i < 5 && box.parentElement; i++) {
      const p = box.parentElement;
      if (p === document.body || p.tagName === 'MAIN' || p.tagName === 'FORM') break;
      if (p.querySelectorAll('input[type="radio"], input[type="checkbox"]').length > 1) break;
      box = p;
      if (HONOR_TEXT_RE.test(textOf(box).toLowerCase())) return true;
    }
    return HONOR_TEXT_RE.test(textOf(box).toLowerCase());
  }

  function findHonorNameInput() {
    const inputs = Array.from(document.querySelectorAll('input[type="text"], input:not([type])'))
      .filter((inp) => isVisible(inp) && !inp.disabled && !inp.closest('#cta-panel, nav, aside, header, footer'));

    for (const inp of inputs) {
      const area = inp.closest('section, form, fieldset, [data-testid*="honor" i]') || inp.parentElement?.parentElement || inp.parentElement;
      const ctx = textOf(area) + ' ' + (inp.placeholder || '') + ' ' + (inp.getAttribute('aria-label') || '');
      if (/enter your (legal |full )?name|type your (legal |full )?name|legal name|honor code|understand and agree|understand that submitting/i.test(ctx)) {
        const m = textOf(document.body).match(/\bI,\s+([A-Za-z][A-Za-z .'-]{1,60}),\s+understand\b/i)
          || ctx.match(/enter\s+["“]([^"”]{2,60})["”]/i);
        return { input: inp, expectedName: m ? m[1].trim() : '' };
      }
    }
    return null;
  }

  function extractPromptText(container, optionContainers) {
    const parts = [];
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const p = node.parentElement;
      if (!p || p.closest('script, style, button, #cta-panel')) continue;
      if (optionContainers.some((c) => c && c.contains(p))) continue;
      const t = node.nodeValue.replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
    }
    return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function extractQuizData() {
    const allInputs = Array.from(document.querySelectorAll('input[type="radio"], input[type="checkbox"]'))
      .filter((inp) => !inp.disabled && inp.getAttribute('aria-disabled') !== 'true')
      .filter((inp) => !inp.closest('#cta-panel, nav, aside, header, footer, [role="navigation"]'))
      .filter((inp) => isVisible(inp) || isVisible(getOptionContainer(inp)));

    let honorCheckbox = null;
    const quizInputs = [];
    for (const inp of allInputs) {
      if (isHonorCheckbox(inp)) honorCheckbox = inp;
      else quizInputs.push(inp);
    }

    const honorNameInput = findHonorNameInput();
    const textFields = Array.from(document.querySelectorAll('textarea, input[type="text"], input[type="number"]'))
      .filter((inp) => !inp.disabled && !inp.readOnly && isVisible(inp))
      .filter((inp) => !inp.closest('#cta-panel, nav, aside, header, footer, [role="navigation"]'))
      .filter((inp) => inp !== honorNameInput?.input);

    if (!quizInputs.length && !textFields.length) {
      return { questions: [], honorCheckbox, honorNameInput };
    }

    const buckets = [];
    const used = new Set();

    const explicitParts = Array.from(document.querySelectorAll(
      '[data-testid^="part-Submission_"], .rc-FormPartsQuestion, [class*="FormPartsQuestion"]'
    ));
    for (const part of explicitParts) {
      const inps = quizInputs.filter((i) => !used.has(i) && part.contains(i));
      const txts = textFields.filter((i) => !used.has(i) && part.contains(i));
      if (inps.length) {
        inps.forEach((i) => used.add(i));
        buckets.push({ kind: 'mcq', container: part, inputs: inps });
      } else if (txts.length) {
        txts.forEach((i) => used.add(i));
        buckets.push({ kind: 'text', container: part, textInput: txts[0] });
      }
    }

    const remaining = quizInputs.filter((i) => !used.has(i));
    if (remaining.length) {
      const map = new Map();
      for (const inp of remaining) {
        const key = (inp.type === 'radio' && inp.name)
          ? 'radio:' + inp.name
          : (inp.closest('[role="radiogroup"], [role="group"], fieldset') || inp.parentElement?.parentElement);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(inp);
      }

      for (const inps of map.values()) {
        let container = inps[0].closest('[role="radiogroup"], [role="group"], fieldset') || inps[0].parentElement;
        const otherInputs = quizInputs.filter((x) => !inps.includes(x));
        for (let up = 0; up < 6 && container?.parentElement; up++) {
          const parent = container.parentElement;
          if (parent === document.body || parent.tagName === 'MAIN') break;
          if (otherInputs.some((x) => parent.contains(x))) break;
          container = parent;
        }
        buckets.push({ kind: 'mcq', container, inputs: inps });
      }
    }

    const remainingText = textFields.filter((i) => !used.has(i));
    if (remainingText.length && (buckets.length > 0 || findPageSubmitButton(true))) {
      for (const inp of remainingText) {
        let container = inp.parentElement;
        for (let up = 0; up < 5 && container?.parentElement; up++) {
          const p = container.parentElement;
          if (p === document.body || p.tagName === 'MAIN' || p.tagName === 'FORM') break;
          if (quizInputs.some((x) => p.contains(x))) break;
          container = p;
        }
        buckets.push({ kind: 'text', container, textInput: inp });
      }
    }

    const questions = buckets.map((b, idx) => {
      if (b.kind === 'text') {
        return {
          q: idx + 1,
          kind: 'text',
          numeric: b.textInput.type === 'number',
          textInput: b.textInput,
          prompt: extractPromptText(b.container, [b.textInput])
        };
      }
      const optContainers = b.inputs.map(getOptionContainer);
      const options = b.inputs.map((inp, j) => ({
        index: j + 1,
        input: inp,
        clickTarget: optContainers[j] || inp,
        text: textOf(optContainers[j] || inp).replace(/\s+/g, ' ').trim()
      }));
      return {
        q: idx + 1,
        kind: 'mcq',
        multi: b.inputs[0].type === 'checkbox',
        prompt: extractPromptText(b.container, optContainers),
        options
      };
    });

    return { questions, honorCheckbox, honorNameInput };
  }

  function buildQuizPrompt(questions) {
    const header = [
      'You are an expert solving a Coursera quiz/assignment. Analyze every question carefully.',
      'Return ONLY valid JSON with this exact schema:',
      '{"answers":[{"q":1,"choices":[3]},{"q":2,"choices":[1,4]},{"q":3,"text":"concise accurate answer"}]}',
      'Rules:',
      '- "q" is the 1-based question number.',
      '- For SINGLE-CHOICE questions, return "choices" with exactly 1 (1-based) option number.',
      '- For MULTI-SELECT questions, return "choices" with all correct (1-based) option numbers.',
      '- For SHORT-ANSWER / TEXT questions, return "text" with the concise, accurate answer.'
    ].join('\n');

    const body = questions.map((item) => {
      if (item.kind === 'text') {
        const kind = item.numeric ? 'NUMERIC INPUT' : 'SHORT-ANSWER / TEXT INPUT';
        return `Question ${item.q} [${kind}]:\n${item.prompt}`;
      }
      const kind = item.multi ? 'MULTI-SELECT (checkboxes)' : 'SINGLE-CHOICE (radio)';
      const opts = item.options.map((o) => `  ${o.index}. ${o.text}`).join('\n');
      return `Question ${item.q} [${kind}]:\n${item.prompt}\nOptions:\n${opts}`;
    }).join('\n\n---\n\n');

    return `${header}\n\n${body}`;
  }

  function parseAnswersText(raw) {
    const result = new Map();
    if (!raw || typeof raw !== 'string') return result;

    const toNums = (val) => {
      const arr = Array.isArray(val) ? val : [val];
      return arr.map((x) => {
        if (typeof x === 'number' && Number.isInteger(x)) return x;
        const s = String(x).trim().toUpperCase();
        if (/^\d+$/.test(s)) return parseInt(s, 10);
        if (/^[A-F]$/.test(s)) return s.charCodeAt(0) - 64;
        return NaN;
      }).filter((n) => Number.isInteger(n) && n > 0);
    };

    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const jsonCandidates = [cleaned];
    const matchObj = raw.match(/\{[\s\S]*\}/);
    if (matchObj) jsonCandidates.push(matchObj[0]);

    for (const cand of jsonCandidates) {
      try {
        const parsed = JSON.parse(cand);
        if (parsed && Array.isArray(parsed.answers)) {
          for (const a of parsed.answers) {
            const qn = parseInt(a.q, 10);
            if (!(qn > 0)) continue;
            if (typeof a.text === 'string' && a.text.trim()) {
              result.set(qn, { text: a.text.trim() });
            } else {
              const ch = toNums(a.choices ?? a.choice ?? a.answer);
              if (ch.length) result.set(qn, { choices: ch });
            }
          }
          if (result.size) return result;
        } else if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            const qn = parseInt(k.replace(/\D/g, ''), 10);
            if (!(qn > 0)) continue;
            if (typeof v === 'string' && v.length > 3 && !/^[A-F1-9,\s]+$/i.test(v)) {
              result.set(qn, { text: v.trim() });
            } else {
              const ch = toNums(v);
              if (ch.length) result.set(qn, { choices: ch });
            }
          }
          if (result.size) return result;
        }
      } catch (e) {}
    }

    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:\*{0,2})?(?:Q(?:uestion)?\s*)?(\d+)\s*[:.)\-]\s*(?:\*{0,2})?\s*([A-Fa-f1-9](?:\s*[,&/]\s*[A-Fa-f1-9])*)\s*(?:\*{0,2})?$/);
      if (m) {
        const qn = parseInt(m[1], 10);
        const ch = toNums(m[2].split(/\s*[,&/]\s*/));
        if (qn > 0 && ch.length) result.set(qn, { choices: ch });
      }
    }
    return result;
  }

  async function setOptionChecked(opt, want) {
    if (!!opt.input.checked === want) return true;
    try { opt.clickTarget.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
    await rawSleep(160);
    opt.clickTarget.click();
    await rawSleep(180);
    if (!!opt.input.checked !== want) {
      opt.input.click();
      await rawSleep(180);
    }
    if (!!opt.input.checked !== want) {
      await robustClick(opt.clickTarget);
      await rawSleep(180);
    }
    return !!opt.input.checked === want;
  }

  async function ensureHonorCodeCompleted(knownHonorCb) {
    if (isReadyToSubmitModalOpen(null)) return true; // modal already open -> honor code already satisfied

    const se = document.scrollingElement || document.documentElement;
    try { se.scrollTop = se.scrollHeight; } catch (e) {}
    await rawSleep(350);

    let honorCb = (knownHonorCb && knownHonorCb.isConnected) ? knownHonorCb : null;
    if (!honorCb) {
      honorCb = Array.from(document.querySelectorAll('input[type="checkbox"]'))
        .filter((inp) => !inp.disabled && !inp.closest('#cta-panel, nav, aside, header'))
        .find((inp) => isHonorCheckbox(inp)) || null;
    }

    if (honorCb && !honorCb.checked) {
      for (let attempt = 1; attempt <= 4; attempt++) {
        if (honorCb.checked) break;
        const lbl = honorCb.closest('label') || (honorCb.id ? document.querySelector(`label[for="${CSS.escape(honorCb.id)}"]`) : null);
        const target = (attempt % 2 === 1) ? (lbl || honorCb) : honorCb;
        try { target.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
        await rawSleep(220);
        target.click();
        await rawSleep(320);
      }
      log('Honor Code checkbox checked:', honorCb.checked);
    }

    const honorName = findHonorNameInput();
    if (honorName?.input && !honorName.input.value.trim() && honorName.expectedName) {
      log('Filling Honor Code legal name:', honorName.expectedName);
      setSmartInputValue(honorName.input, honorName.expectedName);
      await rawSleep(300);
    }

    const cbOk = !honorCb || !!honorCb.checked;
    const nameOk = !honorName?.input || honorName.input.value.trim().length > 0;
    return cbOk && nameOk;
  }

  function countAnsweredQuestions(quizData) {
    let answered = 0;
    for (const q of quizData.questions) {
      if (q.kind === 'text') {
        if (q.textInput && q.textInput.value.trim().length > 0) answered++;
      } else {
        if (q.options.some((o) => o.input && o.input.checked)) answered++;
      }
    }
    return answered;
  }

  async function applyQuizAnswers(quizData, answerMap) {
    let filled = 0;
    for (const q of quizData.questions) {
      const ans = answerMap.get(q.q);
      if (!ans) {
        log(`Quiz Q${q.q}: no answer returned`);
        continue;
      }
      if (q.kind === 'text') {
        const txt = ans.text || (ans.choices ? String(ans.choices[0]) : '');
        if (txt) {
          setSmartInputValue(q.textInput, txt);
          await rawSleep(200);
          filled++;
          log(`Quiz Q${q.q} (text) -> filled`);
        }
        continue;
      }
      const chosen = ans.choices;
      if (!chosen || !chosen.length) continue;
      const chosenSet = new Set(chosen);
      let ok = false;
      if (q.multi) {
        for (const opt of q.options) {
          await setOptionChecked(opt, chosenSet.has(opt.index));
        }
        ok = q.options.some((o) => chosenSet.has(o.index) && o.input.checked);
      } else {
        const target = q.options.find((o) => o.index === chosen[0]);
        if (target) ok = await setOptionChecked(target, true);
      }
      if (ok) filled++;
      log(`Quiz Q${q.q} -> picked [${chosen.join(', ')}] (${ok ? 'ok' : 'failed'})`);
    }

    await ensureHonorCodeCompleted(quizData.honorCheckbox);
    return Math.max(filled, countAnsweredQuestions(quizData));
  }

  function findQuizButton(regex, root = document) {
    return Array.from(root.querySelectorAll('button, a')).find((b) => {
      if (!isVisible(b) || isDisabled(b) || b.closest('#cta-panel, nav, aside, header')) return false;
      return regex.test(cleanBtnText(b));
    }) || null;
  }

  function findStartQuizButton(includeRetry = false) {
    const byAttr = document.querySelector(
      '[data-testid="CoverPageActionButton"], [data-e2e="CoverPageActionButton"], [data-testid*="start-attempt" i], [data-testid*="resume-attempt" i]'
    );
    if (byAttr && isVisible(byAttr) && !isDisabled(byAttr)) {
      const t = cleanBtnText(byAttr);
      if (START_BTN_RE.test(t) || /^(start|resume|continue|begin|open)/.test(t)) return byAttr;
      if (includeRetry && RETRY_BTN_RE.test(t)) return byAttr;
    }

    const candidates = Array.from(document.querySelectorAll('button, a')).filter((b) => {
      if (!isVisible(b) || isDisabled(b) || b.closest('#cta-panel, nav, aside, header, [role="navigation"]')) return false;
      const t = cleanBtnText(b);
      return START_BTN_RE.test(t) || (includeRetry && RETRY_BTN_RE.test(t));
    });
    return candidates.find(hasBlueBackground) || candidates[0] || null;
  }

  // Identifies buttons belonging specifically to the small "Ready to submit?" confirmation popup
  function isInsideConfirmSubmitModal(btn) {
    let box = btn.parentElement;
    for (let up = 0; up < 5 && box && box !== document.body; up++) {
      if (box.querySelector('input[type="radio"], input[type="checkbox"]')) break;
      const btns = Array.from(box.querySelectorAll('button')).filter(isVisible);
      if (btns.some((b) => /save draft/i.test(textOf(b)))) return false;

      const hasCancel = btns.some((b) => b !== btn && /^cancel$/i.test(cleanBtnText(b)));
      const hasConfirmText = /ready to submit|are you sure you want to submit|submit your assignment/i.test(textOf(box));
      if (hasCancel || hasConfirmText) return true;
      box = box.parentElement;
    }
    return false;
  }

  // Finds the main quiz Submit button (next to "Save draft"), even inside a full-screen [role="dialog"]
  function findPageSubmitButton(includeDisabled = false) {
    const isMatch = (b) => {
      if (!b || !isVisible(b) || b.closest('#cta-panel, nav, aside, header')) return false;
      if (!includeDisabled && isDisabled(b)) return false;
      if (isInsideConfirmSubmitModal(b)) return false;
      return SUBMIT_BTN_RE.test(cleanBtnText(b));
    };

    const byTestId = document.querySelector('[data-testid="submit-button"], [data-test="submit-button"], [data-testid*="submit-attempt" i]');
    if (isMatch(byTestId)) return byTestId;

    const candidates = Array.from(document.querySelectorAll('button, a')).filter(isMatch);
    if (!candidates.length) return null;

    const nearSaveDraft = candidates.find((b) => {
      let p = b.parentElement;
      for (let up = 0; up < 3 && p; up++) {
        if (Array.from(p.querySelectorAll('button')).some((x) => /save draft/i.test(textOf(x)))) return true;
        p = p.parentElement;
      }
      return false;
    });
    return nearSaveDraft || candidates.find(hasBlueBackground) || candidates[0];
  }

  // Finds the TOPMOST, NON-OBSCURED "Submit" button inside the "Ready to submit?" confirmation popup
  function findConfirmModalSubmit(excludeBtn) {
    const isSubmit = (b) => SUBMIT_BTN_RE.test(cleanBtnText(b));
    const allSubmits = Array.from(document.querySelectorAll('button')).filter(
      (b) => b !== excludeBtn && isVisible(b) && !isDisabled(b) && !b.closest('#cta-panel') && isSubmit(b)
    );

    // 1. Topmost non-obscured Submit button inside the "Ready to submit?" / Cancel card
    const topmostConfirm = allSubmits.find((b) => isInsideConfirmSubmitModal(b) && !isElementObscured(b));
    if (topmostConfirm) return topmostConfirm;

    // 2. Smallest visible dialog/modal (by area) so an inner popup ALWAYS beats a full-screen outer [role="dialog"]
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], .rc-Modal, [class*="Modal" i], [class*="Dialog" i]'))
      .filter(isVisible)
      .sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return (ra.width * ra.height) - (rb.width * rb.height);
      });
    for (const dlg of dialogs) {
      const r = dlg.getBoundingClientRect();
      if (r.width > window.innerWidth * 0.85 && r.height > window.innerHeight * 0.85) continue; // skip full-screen page wrapper
      const btn = Array.from(dlg.querySelectorAll('button')).find(
        (b) => b !== excludeBtn && isVisible(b) && !isDisabled(b) && !b.closest('#cta-panel') && isSubmit(b) && !isElementObscured(b)
      );
      if (btn) return btn;
    }

    // 3. Direct "Ready to submit?" heading lookup
    const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, p, div')).filter(
      (n) => n.children.length <= 2 && isVisible(n) && /^ready to submit\??$/i.test(textOf(n))
    );
    for (const h of headings) {
      let box = h.parentElement;
      for (let up = 0; up < 4 && box; up++) {
        const btn = Array.from(box.querySelectorAll('button')).find(
          (b) => b !== excludeBtn && isVisible(b) && !isDisabled(b) && !b.closest('#cta-panel') && isSubmit(b) && !isElementObscured(b)
        );
        if (btn) return btn;
        box = box.parentElement;
      }
    }

    // 4. Any non-obscured second Submit button when a known page Submit button was already clicked
    if (excludeBtn) {
      const nonObscured = allSubmits.filter((b) => !isElementObscured(b));
      if (nonObscured.length) return nonObscured[nonObscured.length - 1];
    }
    return null;
  }

  function isReadyToSubmitModalOpen(excludeBtn) {
    if (findConfirmModalSubmit(excludeBtn)) return true;
    return Array.from(document.querySelectorAll('h1, h2, h3, h4, p, div')).some(
      (n) => n.children.length <= 2 && isVisible(n) && /^ready to submit\??$/i.test(textOf(n))
    );
  }

  function getResultGradeText() {
    if (isReadyToSubmitModalOpen(null)) return null;
    const pageSubmit = findPageSubmitButton(false);
    if (pageSubmit && !isElementObscured(pageSubmit)) return null;

    const bodyText = textOf(document.body);
    const gradeMatch = bodyText.match(/your grade:\s*[\d.]+%/i);
    if (gradeMatch) return gradeMatch[0];
    if (/your latest:\s*[\d.]+%/i.test(bodyText) && /your highest:\s*[\d.]+%/i.test(bodyText)) {
      return (bodyText.match(/your latest:\s*[\d.]+%/i) || ['Graded'])[0];
    }
    return null;
  }

  function isResultPageVisible() {
    return !!getResultGradeText();
  }

  function isQuizAlreadyPassed() {
    if (/\/attempt(\/|$)/i.test(here())) return false;
    if (extractQuizData().questions.length > 0) return false;
    if (isReadyToSubmitModalOpen(null)) return false;
    if (findStartQuizButton(false)) return false;

    const card = getActiveSidebarCard();
    if (card && cardIsDone(card)) return true;

    const t = textOf(document.body).toLowerCase();
    if (/\byou passed\b|\bcongratulations\b/.test(t) && /\btry again\b|\bretake\b|\bview feedback\b/.test(t)) return true;
    return false;
  }

  function findBlueNextItemButton() {
    return Array.from(document.querySelectorAll('button, a')).find((e) => {
      if (!isVisible(e) || isDisabled(e) || e.closest('#cta-panel, nav, aside')) return false;
      const t = ((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '')).replace(/\s+/g, ' ').trim().toLowerCase();
      if (!t.includes('next item') && !t.includes('next lesson')) return false;
      return hasBlueBackground(e);
    }) || null;
  }

  // ---- Smart Gemini Submit Recovery (if deterministic submit encounters any snag/modal/error) ----
  function buildSubmitSnapshot() {
    const map = new Map();
    const buttons = [];
    const checkboxes = [];
    const inputs = [];

    let bIdx = 0;
    for (const b of document.querySelectorAll('button, [role="button"]')) {
      if (!isVisible(b) || b.closest('#cta-panel, nav, aside, header')) continue;
      const lbl = (textOf(b) || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (!lbl || /^(like|dislike|report an issue)$/i.test(lbl)) continue;
      const obscured = isElementObscured(b);
      if (obscured && !isInsideConfirmSubmitModal(b)) continue; // skip buttons hidden behind modal backdrop
      if (bIdx >= 20) break;
      const id = 'B' + bIdx++;
      map.set(id, b);
      const tags = [
        isInsideConfirmSubmitModal(b) ? 'MODAL-TOP' : '',
        hasBlueBackground(b) ? 'BLUE' : '',
        isDisabled(b) ? 'DISABLED' : 'ENABLED'
      ].filter(Boolean).join(',');
      buttons.push(`${id}: "${lbl.slice(0, 60)}" [${tags}]`);
    }

    let cIdx = 0;
    for (const cb of document.querySelectorAll('input[type="checkbox"]')) {
      if (cb.disabled || cb.closest('#cta-panel, nav, aside, header')) continue;
      const box = getOptionContainer(cb);
      if (!isVisible(cb) && !isVisible(box)) continue;
      if (!isHonorCheckbox(cb) && cb.checked) continue;
      if (cIdx >= 8) break;
      const id = 'C' + cIdx++;
      map.set(id, { input: cb, box });
      checkboxes.push(`${id} (checked=${!!cb.checked}): "${textOf(box).replace(/\s+/g, ' ').slice(0, 120)}"`);
    }

    let iIdx = 0;
    for (const inp of document.querySelectorAll('input[type="text"], textarea')) {
      if (!isVisible(inp) || inp.disabled || inp.readOnly || inp.closest('#cta-panel, nav, aside, header')) continue;
      if (inp.value.trim()) continue;
      if (iIdx >= 6) break;
      const id = 'I' + iIdx++;
      map.set(id, inp);
      inputs.push(`${id}: placeholder="${inp.placeholder || ''}" label="${inp.getAttribute('aria-label') || ''}"`);
    }

    // Grab visible modal text + bottom of page text (validation errors, honor code, etc.)
    const modalText = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]'))
      .filter((d) => isVisible(d) && d.getBoundingClientRect().width < window.innerWidth * 0.85)
      .map((d) => textOf(d))
      .join('\n');

    const alerts = Array.from(document.querySelectorAll('[role="alert"], [class*="error" i], [class*="warning" i]'))
      .filter((a) => isVisible(a) && !a.closest('#cta-panel'))
      .map((a) => textOf(a))
      .filter(Boolean)
      .slice(0, 5)
      .join(' | ');

    const tailText = textOf(document.body).slice(-1600);
    return { map, buttons, checkboxes, inputs, modalText, alerts, tailText };
  }

  async function smartSubmitWithGemini(path) {
    if (!quizAutoOn || !getGeminiKey()) return false;
    setStatus('🧠 Smart Submit: asking Gemini to finish submission...', '#7c3aed');
    const history = [];

    for (let step = 1; step <= CONFIG.quiz.smartSubmitSteps; step++) {
      beat();
      if (here() !== path || isResultPageVisible()) return true;

      // Quick check: if a topmost confirm modal button is right there, click it immediately
      const directConfirm = findConfirmModalSubmit(null);
      if (directConfirm) {
        setStatus(`🧠 Smart Submit: clicking modal "${textOf(directConfirm)}"...`, '#7c3aed');
        await robustClick(directConfirm);
        await sleep(1500);
        if (isResultPageVisible()) return true;
      }

      const snap = buildSubmitSnapshot();
      const prompt = [
        'You are a browser automation agent whose ONLY goal right now is to SUBMIT this completed Coursera quiz/assignment so the "Your grade" result page loads.',
        'Inspect the topmost clickable buttons, any open confirmation modal, unchecked Honor Code boxes, empty required text boxes, and any error messages.',
        'Return ONLY valid JSON:',
        '{"thought":"brief diagnosis","status":"short status","action":"click"|"check"|"type"|"wait"|"done","targetId":"B0/C0/I0","text":"text if typing"}',
        '',
        'Rules:',
        '- If a "Ready to submit?" popup is open, ALWAYS click its [MODAL-TOP] Submit/Confirm button.',
        '- If an Honor Code checkbox is unchecked, use "check" on it first.',
        '- If a legal name box is empty, extract the name from "I, <Name>, understand" in the page text and "type" it.',
        '- Never click "Cancel" or "Save draft".',
        '- If "Your grade:" is already visible, return "done".',
        '',
        `History: ${history.join(' -> ') || '(none)'}`,
        `Open Popup Modal Text:\n${snap.modalText || '(none)'}`,
        `Alerts/Warnings: ${snap.alerts || '(none)'}`,
        `Clickable Buttons:\n${snap.buttons.join('\n') || '(none)'}`,
        `Checkboxes:\n${snap.checkboxes.join('\n') || '(none)'}`,
        `Empty Text Inputs:\n${snap.inputs.join('\n') || '(none)'}`,
        `Page Tail Text:\n${snap.tailText}`
      ].join('\n');

      let plan;
      try {
        const res = await callGeminiApi(prompt, { expectJson: true });
        beat();
        plan = parseJsonObject(res.text);
        log(`Smart Submit step ${step}:`, plan);
      } catch (e) {
        log('Smart Submit Gemini error:', e.message);
        return false;
      }
      if (!plan || !plan.action) return false;
      if (plan.status) setStatus(`🧠 ${plan.status}`, '#7c3aed');

      const action = String(plan.action).toLowerCase();
      if (action === 'done') return isResultPageVisible();
      if (action === 'wait') {
        history.push('wait');
        await sleep(2500);
        continue;
      }
      if (action === 'check') {
        const cbObj = snap.map.get(plan.targetId);
        if (cbObj?.input) {
          await setOptionChecked({ input: cbObj.input, clickTarget: cbObj.box || cbObj.input }, true);
          history.push(`checked ${plan.targetId}`);
        }
        await sleep(800);
        continue;
      }
      if (action === 'type') {
        const inp = snap.map.get(plan.targetId);
        if (inp && plan.text) {
          setSmartInputValue(inp, String(plan.text).trim());
          history.push(`typed into ${plan.targetId}`);
        }
        await sleep(800);
        continue;
      }
      if (action === 'click') {
        const btn = snap.map.get(plan.targetId);
        if (btn && !isDisabled(btn)) {
          await robustClick(btn);
          await sleep(800);
          // If still visible and inside a confirmation modal, also try Enter key
          if (btn.isConnected && isVisible(btn) && isInsideConfirmSubmitModal(btn)) {
            dispatchEnterKey(btn);
          }
          history.push(`clicked "${textOf(btn)}" (${plan.targetId})`);
          await sleep(1800);
          if (isResultPageVisible()) return true;
        }
        continue;
      }
    }
    return isResultPageVisible();
  }

  async function waitForResultAndClickNext(itemTitleStr) {
    const baseQuizPath = here().replace(/\/(attempt|view-submission)\/?$/, '');
    setStatus('⏳ Waiting for "Your grade" result page...', '#2563eb');

    const deadline = Date.now() + CONFIG.quiz.resultWait;
    let gradeText = null;
    let resultSeenAt = 0;
    let modalStuckCount = 0;

    while (Date.now() < deadline) {
      beat();

      if (typeOfPath(here()) !== 'quiz') {
        ledgerRecord(baseQuizPath, { type: 'quiz', title: itemTitleStr, status: 'done' });
        state.session.done++;
        updateStats();
        return 'advanced';
      }

      // If the "Ready to submit?" modal is open while waiting, click its TOPMOST Submit button immediately!
      const modalSubmit = findConfirmModalSubmit(null);
      if (modalSubmit) {
        modalStuckCount++;
        setStatus(`📤 Clicking modal "${textOf(modalSubmit)}" (${modalStuckCount})...`, '#2563eb');
        await robustClick(modalSubmit);
        await sleep(800);
        if (modalSubmit.isConnected && isVisible(modalSubmit) && modalStuckCount >= 2) {
          dispatchEnterKey(modalSubmit);
          const innerSpan = modalSubmit.querySelector('span');
          if (innerSpan) innerSpan.click();
        }
        await sleep(1500);
        continue;
      }

      if (!gradeText) {
        gradeText = getResultGradeText();
        if (!gradeText) {
          await sleep(400);
          continue;
        }
        resultSeenAt = Date.now();
        setStatus(`📊 Result ready (${gradeText}) — waiting for blue "Next item"...`, '#059669');
        await sleep(CONFIG.quiz.resultPauseMs);
      }

      let nextBtn = findBlueNextItemButton();
      if (!nextBtn && Date.now() - resultSeenAt > 6000) {
        nextBtn = getNextButton();
      }

      if (nextBtn && !isDisabled(nextBtn)) {
        ledgerRecord(baseQuizPath, { type: 'quiz', title: itemTitleStr, status: 'done' });
        state.session.done++;
        updateStats();

        setStatus(`➡️ ${gradeText} — clicking "${textOf(nextBtn)}"...`, '#059669');
        const before = here();
        for (let tries = 1; tries <= 3; tries++) {
          rememberHeading();
          await robustClick(nextBtn);
          if (await waitFor(() => here() !== before, 8000, 300)) {
            return 'advanced';
          }
          nextBtn = findBlueNextItemButton() || getNextButton();
          if (!nextBtn) break;
        }
      }

      await sleep(400);
    }

    return gradeText ? 'no_next_btn' : 'timeout';
  }

  async function submitWaitAndAdvance(path, itemTitleStr, knownHonorCb) {
    let pageSubmitBtn = null;
    let modalOpened = isReadyToSubmitModalOpen(null);

    // Phase 1: Ensure Honor Code & click page Submit (skip if confirmation modal is already open!)
    if (!modalOpened && !isResultPageVisible()) {
      setStatus('☑️ Checking Honor Code & preparing Submit...', '#2563eb');
      await ensureHonorCodeCompleted(knownHonorCb);
      await sleep(1000);

      for (let attempt = 1; attempt <= 3; attempt++) {
        if (isResultPageVisible()) break;
        if (isReadyToSubmitModalOpen(null)) { modalOpened = true; break; }

        await ensureHonorCodeCompleted(knownHonorCb);
        pageSubmitBtn = await waitFor(() => findPageSubmitButton(false), 5000, 250);
        if (!pageSubmitBtn) {
          const disabledBtn = findPageSubmitButton(true);
          log(`Page Submit button ${disabledBtn ? 'still disabled' : 'not found'} (attempt ${attempt}/3)`);
          await sleep(1000);
          continue;
        }

        setStatus(`📤 Clicking Submit (attempt ${attempt}/3)...`, '#2563eb');
        await robustClick(pageSubmitBtn);

        const outcome = await waitFor(() => {
          if (findConfirmModalSubmit(pageSubmitBtn)) return 'modal';
          if (isResultPageVisible()) return 'result';
          if (!pageSubmitBtn.isConnected || !isVisible(pageSubmitBtn)) return 'gone';
          return null;
        }, 4000, 200);

        if (outcome === 'modal') { modalOpened = true; break; }
        if (outcome === 'result' || outcome === 'gone') break;
        log('Page Submit click did not open modal — retrying...');
        await sleep(700);
      }
    }

    // Phase 2: Click the TOPMOST "Ready to submit?" confirmation button and verify modal closes
    if (modalOpened || isReadyToSubmitModalOpen(pageSubmitBtn)) {
      await sleep(450);
      for (let attempt = 1; attempt <= 4; attempt++) {
        const confirmBtn = findConfirmModalSubmit(pageSubmitBtn);
        if (!confirmBtn) break;

        setStatus(`📤 Confirming "Ready to submit?" (${attempt}/4)...`, '#2563eb');
        await robustClick(confirmBtn);
        if (attempt >= 2 && confirmBtn.isConnected && isVisible(confirmBtn)) {
          dispatchEnterKey(confirmBtn);
          const innerSpan = confirmBtn.querySelector('span');
          if (innerSpan) innerSpan.click();
        }

        const closed = await waitFor(() => {
          if (isResultPageVisible()) return true;
          if (!confirmBtn.isConnected || !isVisible(confirmBtn)) return true;
          if (!isReadyToSubmitModalOpen(pageSubmitBtn)) return true;
          return false;
        }, 3500, 200);

        if (closed) break;
        log('Confirm modal still open — retrying...');
        await sleep(600);
      }
    }

    // Phase 3: Smart Gemini Submit Escalation if page Submit OR confirmation modal is STILL stuck on screen
    if (!isResultPageVisible() && (isReadyToSubmitModalOpen(null) || (findPageSubmitButton(true) && !isElementObscured(findPageSubmitButton(true))))) {
      log('Deterministic submit stalled — escalating to Smart Gemini Submit');
      await smartSubmitWithGemini(path);
    }

    // Phase 4: Strictly wait for "Your grade: XX%" and click the blue "Next item →" button
    return await waitForResultAndClickNext(itemTitleStr);
  }

  async function clickStartAssignment(path, includeRetry = false) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (here() !== path) return 'navigated';
      if (extractQuizData().questions.length > 0) return 'questions';

      const startBtn = findStartQuizButton(includeRetry);
      if (!startBtn) return 'no_btn';

      setStatus(`📝 Opening assignment ("${textOf(startBtn)}")...`, '#2563eb');
      await robustClick(startBtn);
      await sleep(1200);

      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter(isVisible);
      const smallDlg = dialogs.find((d) => d.getBoundingClientRect().width < window.innerWidth * 0.85);
      if (smallDlg) {
        const goBtn = findQuizButton(/^(start|continue|begin|resume|i understand|agree|confirm)/, smallDlg);
        if (goBtn) {
          setStatus(`📝 Confirming "${textOf(goBtn)}"...`, '#2563eb');
          await robustClick(goBtn);
        }
      }

      const progressed = await waitFor(() => {
        if (here() !== path) return 'navigated';
        if (extractQuizData().questions.length > 0) return 'questions';
        return null;
      }, 8000, 350);

      if (progressed) return progressed;
      log(`Start button click attempt ${attempt} did not open quiz — retrying...`);
    }
    return 'failed';
  }

  async function handleQuiz(path, item) {
    setStatus('📝 QUIZ: waiting for assignment page to load...', '#2563eb');
    const startTs = Date.now();
    const baseQuizPath = path.replace(/\/(attempt|view-submission)\/?$/, '');
    const triesKey = 'cta_quiz_tries:' + baseQuizPath;
    const tries = parseInt(sstore.get(triesKey, '0'), 10) || 0;

    const ready = await waitFor(() => {
      if (here() !== path) return 'navigated';
      if (isReadyToSubmitModalOpen(null)) return 'confirm_modal';
      if (isResultPageVisible()) return 'result';
      if (extractQuizData().questions.length > 0) return 'questions';
      if (findStartQuizButton(false)) return 'start';
      if (Date.now() - startTs >= 2500) {
        if (isQuizAlreadyPassed()) return 'already_done';
        if (tries < 2 && findStartQuizButton(true)) return 'retry';
      }
      return null;
    }, CONFIG.quiz.loadWait, 400);

    if (here() !== path || ready === 'navigated') return 'advanced';

    // Already sitting on the "Ready to submit?" confirmation popup -> confirm & wait for grade immediately
    if (ready === 'confirm_modal') {
      const subRes = await submitWaitAndAdvance(path, item.title, null);
      if (subRes === 'advanced') return 'advanced';
      if (subRes === 'no_next_btn') return { status: 'result_no_next', grade: getResultGradeText() || 'Graded' };
      return 'failed';
    }

    if (ready === 'result') {
      const r = await waitForResultAndClickNext(item.title);
      return r === 'advanced' ? 'advanced' : 'manual';
    }

    if (ready === 'already_done') {
      setStatus('✅ Quiz already passed — moving on', '#059669');
      return 'done';
    }

    if (ready === 'start' || ready === 'retry') {
      if (!quizAutoOn || !getGeminiKey()) return 'manual';
      if (CONFIG.quiz.autoStart) {
        const startRes = await clickStartAssignment(path, ready === 'retry');
        if (here() !== path || startRes === 'navigated') return 'advanced';
        await waitFor(() => here() !== path || extractQuizData().questions.length > 0, CONFIG.quiz.loadWait, 400);
        if (here() !== path) return 'advanced';
      }
    }

    let prevCount = -1;
    for (let i = 0; i < 6; i++) {
      await sleep(500);
      if (here() !== path) return 'advanced';
      const curCount = extractQuizData().questions.length;
      if (curCount > 0 && curCount === prevCount) break;
      prevCount = curCount;
    }

    const quizData = extractQuizData();
    if (!quizData.questions.length) {
      if (isResultPageVisible()) {
        const r = await waitForResultAndClickNext(item.title);
        return r === 'advanced' ? 'advanced' : 'manual';
      }
      if (isQuizAlreadyPassed()) return 'done';
      return 'manual';
    }
    if (!quizAutoOn || !getGeminiKey()) return 'manual';

    item.title = itemTitle(path);
    showItemInfo(item);
    setStatus(`🤖 Solving ${quizData.questions.length} Qs with Gemini...`, '#2563eb');

    try {
      const res = await callGeminiApi(buildQuizPrompt(quizData.questions));
      beat();
      if (here() !== path) return 'advanced';
      const answerMap = parseAnswersText(res.text);
      if (!answerMap.size) {
        log('Unparseable Gemini reply:', res.text);
        return 'failed';
      }

      setStatus(`✍️ Filling ${quizData.questions.length} answers...`, '#2563eb');
      const filled = await applyQuizAnswers(quizData, answerMap);
      const answeredCount = countAnsweredQuestions(quizData);
      log(`Filled ${filled}/${quizData.questions.length} (answered=${answeredCount}) via ${res.endpoint}/${res.model}`);

      if (!CONFIG.quiz.autoSubmit || answeredCount === 0) {
        return { status: 'filled', filled: answeredCount, total: quizData.questions.length, route: `${res.endpoint} · ${res.model}` };
      }

      if (answeredCount < quizData.questions.length) {
        await sleep(500);
        await applyQuizAnswers(quizData, answerMap);
      }

      sstore.set(triesKey, String(tries + 1));
      const subRes = await submitWaitAndAdvance(path, item.title, quizData.honorCheckbox);
      if (subRes === 'advanced') return 'advanced';
      if (subRes === 'no_next_btn') {
        return { status: 'result_no_next', grade: getResultGradeText() || 'Graded' };
      }

      return { status: 'filled', filled: countAnsweredQuestions(quizData), total: quizData.questions.length, route: `${res.endpoint} · ${res.model}` };
    } catch (err) {
      log('Quiz solver error:', err);
      setStatus('⚠️ Gemini error: ' + err.message, '#dc2626');
      return 'failed';
    }
  }

  // ====================================================================
  // 8D. SMART GEMINI PAGE AGENT (Coach Dialogues & Any Unknown / Interactive Page)
  // ====================================================================
  const SMART_SKIP_BTN_RE = /^(like|dislike|report an issue|report|share|save|help|i'?m stuck|back|previous|previous item|go to next item|next item|expand|collapse|minimize|close|sign out|log out|menu|settings|privacy|terms|feedback|thumbs up|thumbs down)$/;
  const SEND_EXCLUDE_RE = /attach|upload|mic|voice|audio|emoji|hint|stuck|close|cancel|clear|like|dislike|report|copy|regenerate|thumbs/i;

  function getMainContentRoot() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter(isVisible);
    const fullDialog = dialogs.find((d) => d.getBoundingClientRect().width > window.innerWidth * 0.6);
    if (fullDialog) return fullDialog;
    return document.querySelector('main, [role="main"]') || document.body;
  }

  function getMainVisibleText() {
    const root = getMainContentRoot();
    const parts = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const p = node.parentElement;
      if (!p || p.closest('#cta-panel, nav, aside, header, footer, script, style, [role="navigation"]')) continue;
      if (!isVisible(p)) continue;
      const t = node.nodeValue.replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
    }
    const full = parts.join('\n').replace(/\n{3,}/g, '\n\n');
    if (full.length <= 4500) return full;
    return full.slice(0, 1200) + '\n\n[...earlier content omitted...]\n\n' + full.slice(-3200);
  }

  async function waitForMainStable(path, maxMs = CONFIG.smart.replyTimeoutMs) {
    const deadline = Date.now() + maxMs;
    let lastSig = '';
    let stableSince = Date.now();

    while (Date.now() < deadline) {
      beat();
      if (here() !== path) return false;
      const root = getMainContentRoot();
      const busy = !!root.querySelector('[aria-busy="true"], [class*="typing" i], [class*="loading" i] svg');
      const sig = getMainVisibleText().slice(-500);
      if (sig !== lastSig || busy) {
        lastSig = sig;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= CONFIG.smart.replyStableMs) {
        return true;
      }
      await sleep(450);
    }
    return true;
  }

  function buildSmartSnapshot() {
    const root = getMainContentRoot();
    const map = new Map();
    const buttons = [];
    const inputs = [];
    const choices = [];

    let bIdx = 0;
    for (const el of root.querySelectorAll('button, [role="button"], a[role="button"]')) {
      if (el.closest('#cta-panel, nav, aside, header, footer, [role="navigation"]')) continue;
      if (!isVisible(el) || isDisabled(el)) continue;
      const label = (textOf(el) || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
      const norm = label.replace(/[→←›»]+/g, '').trim().toLowerCase();
      if (!norm || SMART_SKIP_BTN_RE.test(norm)) continue;
      if (bIdx >= 25) break;
      const id = 'B' + bIdx++;
      map.set(id, el);
      const primary = hasBlueBackground(el) ? ' [PRIMARY-BLUE]' : '';
      buttons.push(`${id}: "${label.slice(0, 80)}"${primary}`);
    }

    let iIdx = 0;
    for (const el of root.querySelectorAll('textarea, input[type="text"], input:not([type]), [contenteditable="true"]')) {
      if (el.closest('#cta-panel, nav, aside, header, footer, [role="navigation"]')) continue;
      if (!isVisible(el) || el.disabled || el.readOnly) continue;
      if (iIdx >= 10) break;
      const id = 'I' + iIdx++;
      map.set(id, el);
      const ph = (el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').trim();
      const val = (el.isContentEditable ? textOf(el) : (el.value || '')).trim().slice(0, 100);
      inputs.push(`${id} (${el.tagName.toLowerCase()}): placeholder="${ph}" current="${val}"`);
    }

    let cIdx = 0;
    for (const el of root.querySelectorAll('input[type="radio"], input[type="checkbox"]')) {
      if (el.closest('#cta-panel, nav, aside, header, footer, [role="navigation"]')) continue;
      if (el.disabled) continue;
      const box = getOptionContainer(el);
      if (!isVisible(el) && !isVisible(box)) continue;
      if (cIdx >= 20) break;
      const id = 'C' + cIdx++;
      map.set(id, { input: el, box });
      choices.push(`${id} (${el.type}, checked=${!!el.checked}): "${textOf(box).replace(/\s+/g, ' ').slice(0, 120)}"`);
    }

    return {
      url: here(),
      title: itemTitle(here()),
      completed: isCurrentItemComplete(),
      text: getMainVisibleText(),
      buttons,
      inputs,
      choices,
      map
    };
  }

  function findNearbySendButton(inputEl) {
    let box = inputEl.parentElement;
    for (let up = 0; up < 5 && box && box !== document.body; up++) {
      const btns = Array.from(box.querySelectorAll('button')).filter(
        (b) => isVisible(b) && !isDisabled(b) && !b.closest('#cta-panel')
      );
      const explicit = btns.find((b) => {
        const meta = (textOf(b) + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
        if (SEND_EXCLUDE_RE.test(meta)) return false;
        return b.type === 'submit' || /\b(send|submit|reply|post|continue|enter|arrow)\b/i.test(meta);
      });
      if (explicit) return explicit;

      const iconBtn = btns.find((b) => {
        const meta = (textOf(b) + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
        if (SEND_EXCLUDE_RE.test(meta)) return false;
        return (textOf(b) === '' && !!b.querySelector('svg')) || hasBlueBackground(b);
      });
      if (iconBtn) return iconBtn;

      box = box.parentElement;
    }
    return null;
  }

  function buildSmartAgentPrompt(snap, history) {
    return [
      'You are an intelligent browser automation agent completing a Coursera lesson item (such as a Coach Dialogue, interactive practice, discussion, or unfamiliar activity).',
      'Inspect the current page snapshot and choose the SINGLE best next action to complete this lesson accurately and efficiently.',
      '',
      'Return ONLY valid JSON with this exact schema:',
      '{',
      '  "thought": "brief reasoning",',
      '  "status": "short 4-7 word UI status message",',
      '  "action": "click" | "type_and_submit" | "type" | "select" | "scroll" | "wait" | "done" | "manual",',
      '  "targetId": "B0 or I0 or C0 (when applicable)",',
      '  "targetIds": ["C0", "C2"] (optional for select),',
      '  "submitId": "B1 (optional button to click right after typing)",',
      '  "text": "clear, accurate, concise answer to type (for type/type_and_submit)"',
      '}',
      '',
      'Guidelines:',
      '- On a Coach Dialogue intro page, click "Start Dialogue" (or similar Start/Continue button).',
      '- Inside an active Coach Dialogue chat, read the Coach\'s latest question carefully, write a thoughtful 2-4 sentence accurate answer using "type_and_submit" on the chat input, and include the send button in "submitId" if visible.',
      '- If the page asks you to check boxes or select options, use "select" then click Submit/Continue on the next turn.',
      '- If the dialogue/activity clearly says it is complete / finished / ready to move on (or a Finish/Complete button exists, click that first; otherwise return "done").',
      '- Use "wait" ONLY if the Coach/page is still loading or generating a reply.',
      '- Use "manual" ONLY if the page strictly requires uploading a local file, recording video/audio, or external account login.',
      '',
      `URL: ${snap.url}`,
      `Title: ${snap.title}`,
      `Already Marked Complete: ${snap.completed}`,
      `Previous Actions:\n${history.length ? history.map((h, i) => `  ${i + 1}. ${h}`).join('\n') : '  (none yet)'}`,
      '',
      `Available Buttons:\n${snap.buttons.length ? snap.buttons.join('\n') : '  (none)'}`,
      '',
      `Available Text Inputs:\n${snap.inputs.length ? snap.inputs.join('\n') : '  (none)'}`,
      '',
      `Available Checkboxes/Radios:\n${snap.choices.length ? snap.choices.join('\n') : '  (none)'}`,
      '',
      `Visible Page Text:\n${snap.text}`
    ].join('\n');
  }

  function parseJsonObject(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const candidates = [cleaned];
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) candidates.push(m[0]);
    for (const c of candidates) {
      try { return JSON.parse(c); } catch (e) {}
    }
    return null;
  }

  async function handleSmartPage(path, item) {
    if (!quizAutoOn || !getGeminiKey()) return 'manual';

    setStatus('🧠 Smart AI: analyzing page...', '#7c3aed');
    await sleep(1500);
    if (here() !== path) return 'advanced';

    if (isCurrentItemComplete()) {
      setStatus('✅ Item already completed', '#059669');
      return 'done';
    }

    const history = [];
    let lastActionSig = '';
    let repeatCount = 0;

    for (let step = 1; step <= CONFIG.smart.maxSteps; step++) {
      beat();
      if (here() !== path) return 'advanced';

      if (isCurrentItemComplete()) {
        setStatus('✅ Smart AI completed item!', '#059669');
        return 'done';
      }

      const markBtn = getMarkCompleteButton();
      if (markBtn && !isDisabled(markBtn)) {
        setStatus('✅ Smart AI: clicking "Mark as completed"...', '#059669');
        await robustClick(markBtn);
        await sleep(2500);
        if (isCurrentItemComplete()) return 'done';
      }

      const qData = extractQuizData();
      if (qData.questions.length >= 2 && findPageSubmitButton(true)) {
        log('Smart AI detected standard quiz form — handing off to quiz solver');
        return await handleQuiz(path, item);
      }

      const snap = buildSmartSnapshot();
      setStatus(`🧠 Smart AI thinking (step ${step}/${CONFIG.smart.maxSteps})...`, '#7c3aed');

      let plan;
      try {
        const res = await callGeminiApi(buildSmartAgentPrompt(snap, history), { expectJson: true });
        beat();
        plan = parseJsonObject(res.text);
        if (!plan || !plan.action) {
          log('Smart AI invalid JSON:', res.text);
          return 'failed';
        }
      } catch (err) {
        log('Smart AI Gemini error:', err);
        setStatus('❌ AI error: ' + err.message, '#dc2626');
        return 'failed';
      }

      if (here() !== path) return 'advanced';
      log(`Smart AI step ${step}:`, plan);

      const action = String(plan.action || '').toLowerCase();
      const sig = `${action}|${plan.targetId || ''}|${(plan.text || '').slice(0, 40)}|${snap.text.length}`;
      if (sig === lastActionSig) {
        repeatCount++;
        if (repeatCount >= 3) {
          log('Smart AI repeated same action 3x with no change — stopping loop');
          break;
        }
      } else {
        lastActionSig = sig;
        repeatCount = 0;
      }

      if (plan.status) setStatus(`🧠 ${plan.status}`, '#7c3aed');

      if (action === 'done') {
        await sleep(1500);
        if (isCurrentItemComplete()) {
          setStatus('✅ Smart AI: activity completed!', '#059669');
          return 'done';
        }
        if (/coach|dialogue|roleplay/i.test(path) && getNextButton()) {
          setStatus('✅ Dialogue finished — moving to next item', '#059669');
          return 'done';
        }
        history.push('Declared done, but completion not yet confirmed — checking for Finish/Complete button');
        continue;
      }

      if (action === 'manual') return 'manual';

      if (action === 'wait') {
        history.push('Waited for page/Coach to load');
        await waitForMainStable(path, 8000);
        continue;
      }

      if (action === 'scroll') {
        await scrollToBottom();
        history.push('Scrolled to bottom');
        await sleep(1200);
        continue;
      }

      if (action === 'select') {
        const ids = Array.isArray(plan.targetIds) && plan.targetIds.length ? plan.targetIds : [plan.targetId];
        let picked = 0;
        for (const id of ids) {
          const itemObj = snap.map.get(id);
          if (itemObj && itemObj.input) {
            await setOptionChecked({ input: itemObj.input, clickTarget: itemObj.box || itemObj.input }, true);
            picked++;
          }
        }
        history.push(`Selected ${picked} option(s): ${ids.join(', ')}`);
        await sleep(1000);
        continue;
      }

      if (action === 'click') {
        const target = snap.map.get(plan.targetId);
        const clickEl = target?.box || target;
        if (!clickEl) {
          history.push(`Tried to click missing ${plan.targetId}`);
          await sleep(1000);
          continue;
        }
        const label = textOf(clickEl).slice(0, 40) || plan.targetId;
        await robustClick(clickEl);
        history.push(`Clicked "${label}" (${plan.targetId})`);
        await sleep(2200);
        await waitForMainStable(path, 12000);
        continue;
      }

      if (action === 'type' || action === 'type_and_submit') {
        const inputEl = snap.map.get(plan.targetId);
        const answerText = String(plan.text || '').trim();
        if (!inputEl || !answerText) {
          history.push(`Failed typing into ${plan.targetId}`);
          await sleep(1000);
          continue;
        }

        setSmartInputValue(inputEl, answerText);
        await sleep(600);

        if (action === 'type_and_submit') {
          let sendBtn = plan.submitId ? snap.map.get(plan.submitId) : null;
          if (!sendBtn || !sendBtn.isConnected || isDisabled(sendBtn)) {
            sendBtn = findNearbySendButton(inputEl);
          }
          if (sendBtn && !isDisabled(sendBtn)) {
            await robustClick(sendBtn);
            history.push(`Typed reply & clicked Send ("${answerText.slice(0, 50)}...")`);
          } else {
            dispatchEnterKey(inputEl);
            history.push(`Typed reply & pressed Enter ("${answerText.slice(0, 50)}...")`);
          }
          setStatus('⏳ Waiting for Coach / page response...', '#2563eb');
          await sleep(3000);
          await waitForMainStable(path, CONFIG.smart.replyTimeoutMs);
        } else {
          history.push(`Typed into ${plan.targetId}`);
          await sleep(800);
        }
        continue;
      }

      history.push(`Unknown action "${action}"`);
      await sleep(1000);
    }

    if (isCurrentItemComplete()) return 'done';
    return 'failed';
  }

  async function solveCurrentPageNow() {
    if (isReadyToSubmitModalOpen(null)) {
      await submitWaitAndAdvance(here(), itemTitle(here()), null);
      return;
    }
    if (isResultPageVisible()) {
      await waitForResultAndClickNext(itemTitle(here()));
      return;
    }
    if (!getGeminiKey()) {
      setStatus('🔑 Click "Key" to add an API key', '#d97706');
      return;
    }

    const type = typeOfPath(here());
    const item = { path: here(), type, title: itemTitle(here()) };

    let quizData = extractQuizData();
    if (type === 'smart' || (type !== 'quiz' && !quizData.questions.length && !findStartQuizButton(true))) {
      const res = await handleSmartPage(here(), item);
      if (res === 'done') {
        ledgerRecord(here(), { type: 'smart', title: item.title, status: 'done' });
        state.session.done++;
        updateStats();
        await goNext(here());
      }
      return;
    }

    if (!quizData.questions.length && findStartQuizButton(true)) {
      await clickStartAssignment(here(), true);
      await sleep(1500);
      quizData = extractQuizData();
    }
    if (!quizData.questions.length) {
      await handleSmartPage(here(), item);
      return;
    }

    if (countAnsweredQuestions(quizData) === quizData.questions.length && CONFIG.quiz.autoSubmit) {
      await submitWaitAndAdvance(here(), itemTitle(here()), quizData.honorCheckbox);
      return;
    }

    setStatus(`🤖 Asking Gemini (${quizData.questions.length} Qs)...`, '#2563eb');
    const res = await callGeminiApi(buildQuizPrompt(quizData.questions));
    beat();
    const answerMap = parseAnswersText(res.text);
    if (!answerMap.size) throw new Error('Could not parse answers');
    setStatus(`✍️ Filling ${quizData.questions.length} answers...`, '#2563eb');
    const filled = await applyQuizAnswers(quizData, answerMap);
    if (CONFIG.quiz.autoSubmit && countAnsweredQuestions(quizData) > 0) {
      await submitWaitAndAdvance(here(), itemTitle(here()), quizData.honorCheckbox);
    } else {
      setStatus(`✅ Filled ${filled}/${quizData.questions.length} via ${res.endpoint} (${res.model})`, '#059669');
    }
  }

  // ====================================================================
  // 9. NAVIGATION + CATCH-UP
  // ====================================================================
  async function goNext(path) {
    markVideosStale();
    rememberHeading();
    setStatus('🔎 Looking for "Go to next item"...', '#059669');
    const found = await waitFor(() => {
      if (here() !== path) return true;
      const b = getNextButton();
      return b && !isDisabled(b) ? b : null;
    }, 12000, 400);
    if (here() !== path) return;

    if (!found) {
      await park(path, '🏁 No "next item" button - end of section/course.', '#059669');
      return;
    }

    for (let i = 1; i <= 3; i++) {
      if (here() !== path) return;
      const btn = getNextButton();
      if (!btn) break;
      setStatus('➡️ Moving to next item...', '#059669');
      btn.click();
      if (await waitFor(() => here() !== path, 10000, 300)) return;
      log('Click did not navigate, retrying...');
    }
    await park(path, '⚠️ Could not move on - click "Next" manually.', '#dc2626');
  }

  async function catchUp(force) {
    state.catchUpDone = true;
    const before = here();
    setStatus('🔍 Checking the sidebar for unfinished items...', '#4b5563');
    await waitFor(() => getSidebarItems().length > 1, 12000, 500);
    await sleep(1500);

    const items = getSidebarItems();
    if (!items.length) return false;

    const doneCount = items.filter((i) => cardIsDone(i.card)).length;
    if (!force && doneCount === 0) { log('Catch-up: no completed items detected - skipping auto catch-up'); return false; }

    const idx = items.findIndex((i) => i.path === before);
    const upTo = idx < 0 ? 0 : idx;
    const ledger = ledgerLoad();
    const target = items.slice(0, upTo).find((i) => {
      if (i.type !== 'video' && i.type !== 'reading' && !((i.type === 'quiz' || i.type === 'smart') && quizAutoOn)) return false;
      const st = ledger[i.path] && ledger[i.path].status;
      if (i.type === 'quiz' || i.type === 'smart') return !cardIsDone(i.card) && st !== 'failed' && st !== 'stopped';
      return !cardIsDone(i.card) && st !== 'done' && st !== 'failed';
    });
    if (!target) { log('Catch-up: nothing to catch up'); return false; }

    setStatus(`↩️ Catch-up: returning to "${cardTitle(target.card) || slugTitle(target.path)}"`, '#7c3aed');
    await sleep(1000);
    target.link.click();
    return !!(await waitFor(() => here() !== before, 8000, 300));
  }

  // ====================================================================
  // 10. MAIN LOOP
  // ====================================================================
  async function mainLoop() {
    await sleep(1500);
    while (true) {
      try {
        beat();
        const path = here();

        if (path !== state.lastPath) {
          state.lastPath = path;
          await sleep(CONFIG.navSettleMs);
          if (here() !== path) continue;
        }

        let type = typeOfPath(path);

        if (type === 'idle') { await park(path, '💤 Open a lesson item to begin', '#374151'); continue; }

        if (CONFIG.catchUp && !state.catchUpDone && type !== 'quiz' && type !== 'smart') {
          if (await catchUp(false)) continue;
          if (here() !== path) continue;
        }

        if (type === 'unknown') type = await resolveUnknown();
        if (here() !== path) continue;

        if (type === 'stop') {
          await sleep(2000);
          if (here() !== path) continue;
          if (getMarkCompleteButton()) {
            type = 'reading';
          } else {
            const prev = ledgerLoad()[path];
            if (!(prev && prev.status === 'done')) {
              ledgerRecord(path, { type: 'graded', title: itemTitle(path), status: 'stopped' });
            }
            await park(path, '🛑 Lab / peer / LTI item - paused. Resumes on the next item.', '#dc2626');
            continue;
          }
        }

        const item = { path, type, title: itemTitle(path) };
        showItemInfo(item);
        const prev = ledgerLoad()[path];

        if (CONFIG.fastForwardDone && type !== 'quiz' && type !== 'smart' && prev && prev.status === 'done' &&
            (type !== 'video' || prev.downloaded || legacyDownloaded(path) || !downloadsOn)) {
          setStatus('⏩ Already completed earlier - moving on', '#059669');
          await sleep(1500);
          if (here() !== path) continue;
          await goNext(path);
          continue;
        }

        if (type === 'smart') {
          const sRes = await handleSmartPage(path, item);
          if (here() !== path || sRes === 'advanced') continue;

          if (sRes === 'done') {
            ledgerRecord(path, { type: 'smart', title: item.title, status: 'done' });
            state.session.done++;
            updateStats();
            await goNext(path);
            continue;
          }
          if (sRes === 'manual') {
            ledgerRecord(path, { type: 'smart', title: item.title, status: 'stopped' });
            await park(path, '🛑 Needs manual action — complete or click Skip.', '#d97706');
            continue;
          }
          ledgerRecord(path, { type: 'smart', title: item.title, status: 'failed' });
          state.session.failed++;
          await park(path, '⚠️ Smart AI could not finish this page — click "🤖 Solve Now" or Skip.', '#dc2626');
          continue;
        }

        if (type === 'quiz') {
          const qRes = await handleQuiz(path, item);
          if (here() !== path || qRes === 'advanced') continue;

          if (qRes === 'done') {
            ledgerRecord(path.replace(/\/(attempt|view-submission)\/?$/, ''), { type: 'quiz', title: item.title, status: 'done' });
            state.session.done++;
            updateStats();
            await goNext(path);
            continue;
          }
          if (qRes && qRes.status === 'result_no_next') {
            await park(path, `📊 ${qRes.grade} — no "Next item" button found. Move on manually.`, '#d97706');
            continue;
          }
          if (qRes && qRes.status === 'filled') {
            await park(path, `✅ Filled ${qRes.filled}/${qRes.total} (${qRes.route}) — review & Submit.`, '#059669');
            continue;
          }
          if (qRes === 'manual') {
            if (!(prev && prev.status === 'done')) {
              ledgerRecord(path, { type: 'quiz', title: item.title, status: 'stopped' });
            }
            await park(path, '🛑 Non-MCQ or AI OFF — solve manually or click "🤖 Solve Now".', '#d97706');
            continue;
          }
          ledgerRecord(path, { type: 'quiz', title: item.title, status: 'failed' });
          state.session.failed++;
          await park(path, '⚠️ Quiz auto-solve failed — click "🧪 Test Key" or "🤖 Solve Now".', '#dc2626');
          continue;
        }

        let result = type === 'video' ? await handleVideo(path, item) : await handleReading(path, item);

        if (result === 'failed' && type === 'reading' && here() === path && quizAutoOn && getGeminiKey()) {
          setStatus('🧠 Reading did not auto-complete — escalating to Smart AI...', '#7c3aed');
          const escalated = await handleSmartPage(path, item);
          if (here() !== path || escalated === 'advanced') continue;
          if (escalated === 'done') result = 'done';
        }

        if (result === 'done') {
          ledgerRecord(path, { type, title: item.title, status: 'done' });
          state.session.done++;
          updateStats();
        }
        if (here() !== path) { log('Page changed on its own - handling the new page.'); continue; }

        if (result === 'failed') {
          ledgerRecord(path, { type, title: item.title, status: 'failed' });
          state.session.failed++;
          if (CONFIG.strictCompletion) {
            await park(path, '⚠️ Could not confirm completion - paused. Continues when you open the next item.', '#dc2626');
            continue;
          }
          log('Completion not confirmed - moving on anyway (strictCompletion=false).');
        }

        await goNext(path);
      } catch (err) {
        console.error('[Coursera Auto] error:', err);
        await rawSleep(2000);
      }
    }
  }

  // ====================================================================
  // 11. WATCHDOG
  // ====================================================================
  setInterval(() => {
    if (!watch.armed || userPaused) return;
    if (Date.now() - watch.last < CONFIG.watchdogMs) return;
    const key = 'cta_wd:' + here();
    const n = parseInt(sstore.get(key, '0'), 10) || 0;
    if (n < 2) {
      sstore.set(key, String(n + 1));
      setStatus('🐕 Watchdog: no progress - reloading the page...', '#d97706');
      watch.last = Date.now();
      setTimeout(() => location.reload(), 800);
    } else {
      setStatus('🐕 Watchdog: still stuck - needs manual attention', '#dc2626');
      watch.armed = false;
    }
  }, 5000);

  // ====================================================================
  // START
  // ====================================================================
  buildPanel();
  updateStats();
  setStatus('Ready', '#1f2937');
  mainLoop();
})();
