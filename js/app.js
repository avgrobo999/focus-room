import { $, $$, h, fmtTimer, fmtDuration, debounce, uid, netLog, netLogText } from './util.js?v=20261206b';
import { icon } from './icons.js?v=20261206b';
import { load, save, loadSettings, PRESETS, DEFAULT_SETTINGS, addSession, statsSummary, getLog, setLog, mergeLogs, logAccount, WATER_GOAL_ML, BOTTLE_ML, waterEvents, waterToday, addWater, fmtLitres, loadTasks, saveTasks as storeTasks, taskEvents } from './store.js?v=20261206b';
import { syncNow, signInSync, signOutSync, syncEvents, syncStatus, lastSyncAt, hasUnsynced, syncAvailable, registerTimerSync, timerTouched, adoptAccount } from './sync.js?v=20261206b';
import { quoteOfTheDay } from './quotes.js?v=20261206b';
import { Timer } from './timer.js?v=20261206b';
import { sound, SOUND_LIST, SOUND_PRESETS, ALERTS, SFX } from './sounds.js?v=20261206b';
import { SceneRenderer, CANVAS_SCENES, VIDEO_SCENES, VIDEO_GROUPS, LEGACY_SCENES, GROUP_CREDITS, ytPoster, ytThumb } from './scenes.js?v=20261206b';
import { Room, newRoom, parseInvite, roomSupported, MAX_PEOPLE } from './room.js?v=20261206b';
import { Voice, voiceSupported, outputSupported } from './voice.js?v=20261206b';
import { Ringtone } from './ring.js?v=20261206b';
import { Popout, popoutSupported } from './popout.js?v=20261206b';
import { Buddy, glassMl } from './buddy.js?v=20261206b';
import { authConfigured, verifyIdToken, renderSignIn, promptSignIn, setSignInHint, signOut, decodeJwt, tokenTtl, profileFromToken, roomNonceInput } from './auth.js?v=20261206b';
import { sha256b64u } from './crypto.js?v=20261206b';

// Refuse to run inside someone else's frame (clickjacking)
if (window.top !== window.self) {
  document.body.innerHTML = '';
  const a = document.createElement('a');
  a.href = location.href; a.target = '_top'; a.textContent = 'Open focusroom';
  a.style.cssText = 'color:#fff;font:600 18px sans-serif;position:fixed;inset:0;display:grid;place-items:center';
  document.body.append(a);
  throw new Error('focusroom refuses to run in a frame');
}

/* ================= state ================= */
const S = loadSettings();
// the timer's settings follow your Google account to your other devices, along with the timer itself
const TIMER_LIMITS = { focusMin: [1, 180], shortMin: [1, 180], longMin: [1, 180], longEvery: [1, 12], countdownMin: [1, 600] };
const TIMER_KEYS = ['timerType', 'preset', ...Object.keys(TIMER_LIMITS), 'autoBreaks', 'autoFocus'];
const timerSettings = () => Object.fromEntries(TIMER_KEYS.map((k) => [k, S[k]]));
let timerSettingsSeen = JSON.stringify(timerSettings());
let applyingDevice = false; // taking the timer from another of your devices: that isn't a change of yours to pass on
const persist = debounce(() => {
  save('settings', S);
  const now = JSON.stringify(timerSettings());
  if (now !== timerSettingsSeen) { timerSettingsSeen = now; if (!applyingDevice) timerTouched(); }
}, 250);
let tasks = loadTasks(); // signed in to sync, they're the Google account's tasks
let tasksOwner = logAccount()?.email || '';
const saveTasks = () => storeTasks(tasks);
let customScenes = load('customScenes', []);

const timer = new Timer(() => S);
// the timer carries on from where it was when the page is refreshed
timer.restore(load('timer', null));
let timerSavedAt = 0;
const saveTimer = () => { timerSavedAt = Date.now(); save('timer', timer.persisted(timerSavedAt)); };
addEventListener('pagehide', saveTimer);
registerTimerSync({
  get: () => ({ settings: timerSettings(), state: timer.persisted() }),
  apply({ settings, state }) {
    applyingDevice = true;
    try {
      const s = settings && typeof settings === 'object' ? settings : {};
      if (['pomodoro', 'countdown', 'stopwatch'].includes(s.timerType)) S.timerType = s.timerType;
      if (Object.hasOwn(PRESETS, s.preset)) S.preset = s.preset;
      for (const [k, [lo, hi]] of Object.entries(TIMER_LIMITS)) if (Number.isFinite(s[k])) S[k] = Math.min(hi, Math.max(lo, Math.round(s[k])));
      for (const k of ['autoBreaks', 'autoFocus']) if (typeof s[k] === 'boolean') S[k] = s[k];
      timerSettingsSeen = JSON.stringify(timerSettings());
      save('settings', S);
      if (!timer.adopt(state)) {
        if (timer.state.type !== S.timerType) timer.setType(S.timerType);
        else timer.refreshDurations();
      }
      refreshDurationFields(); refreshSettingToggles();
      const ty = $('#panel-settings select[data-key="timerType"]');
      if (ty) ty.value = S.timerType;
      renderTimer();
    } finally { applyingDevice = false; }
  },
});
const scenes = new SceneRenderer($('#scene-canvas'), $('#scene-img'), $('#scene-vid'), $('#scene-fx'));
const room = new Room({ verifyPeer: () => Promise.reject(new Error('not ready')), getToken: () => null });

const PHASE_NAMES = { focus: 'Focus', short: 'Short break', long: 'Long break', countdown: 'Countdown', stopwatch: 'Stopwatch' };
const TALLY = { dot: '●', tomato: '🍅', star: '★', heart: '♥' };
const nameOf = (m) => (m?.givenName || m?.name || 'Your friend').trim().split(/\s+/)[0];
/** "Ana", "Ana and Ben", "Ana, Ben and Cy" */
const listNames = (names) => (names.length < 2 ? names[0] || '' : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const roomNames = () => (room.friends.length > 2 ? 'the room' : listNames(room.friends.map(nameOf)) || 'your friend');
const currentTask = () => tasks.find((t) => !t.done);

/* ================= small UI helpers ================= */
$$('[data-icon]').forEach((b) => b.insertAdjacentHTML('afterbegin', icon(b.dataset.icon)));
// a short name under each dock icon
$$('#dock [data-label]').forEach((b) => b.append(h('span', { class: 'lbl', text: b.dataset.label })));

/* ---------- the menu on the left: the hamburger opens and closes it ---------- */
const narrowScreen = () => matchMedia('(max-width: 760px)').matches;
const navOpen = () => document.body.classList.contains('nav-open');
function setNav(open, { remember = true } = {}) {
  document.body.classList.toggle('nav-open', open);
  const b = $('#menu-btn');
  b.setAttribute('aria-expanded', String(open));
  b.setAttribute('aria-label', open ? 'Hide menu' : 'Show menu');
  b.title = `${open ? 'Hide' : 'Show'} menu (\\)`;
  // a phone always starts with it closed, so only remember the choice on bigger screens
  if (remember && !narrowScreen()) { S.navOpen = open; persist(); }
}
setNav(S.navOpen !== false && !narrowScreen(), { remember: false });
$('#menu-btn').addEventListener('click', () => setNav(!navOpen()));
// on a phone the open menu floats over the page: a tap anywhere else closes it
document.addEventListener('pointerdown', (e) => {
  if (narrowScreen() && navOpen() && !e.target.closest('#side-nav')) setNav(false, { remember: false });
});
$('#t-reset').innerHTML = icon('rotate-ccw');
$('#t-skip').innerHTML = icon('skip-forward');
$('#mf-check').innerHTML = icon('check');

function toast(msg, { action, timeout = 4200 } = {}) {
  const el = h('div', { class: 'toast' }, h('span', { text: msg }));
  if (action) el.append(h('button', { class: 'btn', text: action.label, onclick: () => { action.fn(); dismiss(); } }));
  const dismiss = () => { el.classList.add('out'); setTimeout(() => el.remove(), 320); };
  $('#toasts').append(el);
  while ($('#toasts').children.length > 3) $('#toasts').firstChild.remove();
  setTimeout(dismiss, timeout);
  return el;
}

function floatEmoji(emoji, n = 6, { spread = false } = {}) {
  for (let i = 0; i < n; i++) {
    const f = h('div', { class: 'floater', text: emoji });
    // spread: all over the screen, a few starting part-way up so they fill it rather than trail in a line
    f.style.left = spread ? `${(i + Math.random()) * (92 / n) + 4}%` : `${15 + Math.random() * 70}%`;
    if (spread && i % 3) f.style.bottom = `${Math.random() * 30}vh`;
    f.style.setProperty('--dx', `${(Math.random() - 0.5) * (spread ? 16 : 30)}vw`);
    const delay = spread ? Math.random() * 1.6 : i * 0.14;
    f.style.animationDelay = `${delay}s`;
    f.style.fontSize = `${32 + Math.random() * (spread ? 34 : 26)}px`;
    $('#floaters').append(f);
    setTimeout(() => f.remove(), 3800 + delay * 1000);
  }
}
const REACT_BURST = () => 10 + Math.floor(Math.random() * 6); // 10–15 of the emoji you send or get

function rangeFill(input) { input.style.setProperty('--p', `${(input.value / (input.max || 1)) * 100}%`); }

function panelHead(title, id) {
  return h('div', { class: 'panel-head' },
    h('h2', { text: title }),
    h('button', { class: 'x', title: 'Close (Esc)', html: icon('x'), onclick: () => openPanel(null) }));
}

// the length fields in settings follow a length typed on the timer
function refreshDurationFields() {
  $$('#panel-settings input[type="number"][data-key]').forEach((n) => { n.value = S[n.dataset.key]; });
  const pre = $('#panel-settings select[data-key="preset"]');
  if (pre) pre.value = S.preset;
}

// settings switches show a setting changed somewhere else
function refreshSettingToggles() {
  $$('#panel-settings .toggle[data-key]').forEach((t) => { t.querySelector('input').checked = !!S[t.dataset.key]; });
}
function toggleEl(checked, onchange) {
  const input = h('input', { type: 'checkbox' });
  input.checked = !!checked;
  input.addEventListener('change', () => onchange(input.checked));
  return h('span', { class: 'toggle' }, input, h('i'));
}

/* ================= modes ================= */
function setMode(m) {
  S.mode = m; persist();
  document.body.classList.remove('mode-home', 'mode-focus', 'mode-ambient');
  document.body.classList.add(`mode-${m}`);
  $('#home-view').classList.toggle('show', m === 'home');
  $('#focus-view').classList.toggle('show', m === 'focus');
  $$('#mode-switch button').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
  updateMini();
  sendStatusSoon();
  poke();
}
$$('#mode-switch button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
$('#mini-timer').addEventListener('click', () => setMode('focus'));

/* ================= clock / greeting / quote ================= */
const clockEl = $('#clock');
function renderClock() {
  const d = new Date();
  let hh = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, '0');
  let ampm = '';
  if (!S.clock24) { ampm = hh >= 12 ? 'PM' : 'AM'; hh = hh % 12 || 12; }
  const sec = S.showSeconds ? `<span class="sec">${String(d.getSeconds()).padStart(2, '0')}</span>` : '';
  const html = `${S.clock24 ? String(hh).padStart(2, '0') : hh}:${mm}${sec}${ampm ? `<span class="ampm">${ampm}</span>` : ''}`;
  if (clockEl._h !== html) { clockEl.innerHTML = html; clockEl._h = html; }
  const H = d.getHours();
  $('#greet-word').textContent = H < 5 ? 'Hello, night owl' : H < 12 ? 'Good morning' : H < 17 ? 'Good afternoon' : H < 22 ? 'Good evening' : 'Good night';
}

// the greeting's name is an inline input; nameEl.textContent setter keeps other code simple
const nameInput = $('#greet-name');
const fitName = () => { if (!CSS.supports('field-sizing', 'content')) nameInput.size = Math.max(2, (nameInput.value || nameInput.placeholder).length); };
const nameEl = { set textContent(v) { if (nameInput !== document.activeElement) { nameInput.value = v; fitName(); } } };
nameEl.textContent = S.name;
const announceName = () => {}; // room names now come from the verified Google account
nameInput.addEventListener('input', () => {
  S.name = nameInput.value.replace(/\s+/g, ' ').trim().slice(0, 30);
  fitName(); persist(); announceName();
});
nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); nameInput.blur(); } });
nameInput.addEventListener('blur', () => { nameInput.value = S.name; fitName(); });

let quoteOffset = 0;
function renderQuote() {
  const q = quoteOfTheDay(quoteOffset);
  $('#quote-text').textContent = `“${q.text}”`;
  $('#quote-author').textContent = q.author;
  $('#quote').hidden = !S.showQuote;
  renderBigQuote(q);
}

/* click the quote: show it big, above the clock / timer (both stay on screen) */
function renderBigQuote(q = quoteOfTheDay(quoteOffset)) {
  const on = !!(S.bigQuote && S.showQuote);
  document.body.classList.toggle('qb-on', on);
  let box = $('#quote-big');
  if (!on) {
    if (box && !box.classList.contains('out')) { box.classList.add('out'); setTimeout(() => box.remove(), 300); }
    return;
  }
  if (box?.classList.contains('out')) { box.remove(); box = null; }
  if (!box) {
    box = h('figure', { id: 'quote-big', class: 'quote-big', 'aria-label': 'Quote' },
      h('div', { class: 'qb-text', title: 'Click for another quote', onclick: nextQuote }, h('p', {}), h('cite', {})),
      h('div', { class: 'qb-ctl' },
        h('button', { class: 'icon-btn', html: icon('refresh-cw'), title: 'Another quote', 'aria-label': 'Another quote', onclick: nextQuote }),
        h('button', { class: 'icon-btn', html: icon('minimize'), title: 'Make it small again (Q)', 'aria-label': 'Make the quote small', onclick: () => setBigQuote(false) })));
    $('#stage').prepend(box);
  }
  const len = q.text.length;
  box.dataset.len = len < 50 ? 's' : len < 110 ? 'm' : len < 180 ? 'l' : 'xl';
  $('p', box).textContent = `“${q.text}”`;
  $('cite', box).textContent = q.author;
}
function setBigQuote(on) {
  S.bigQuote = on; persist();
  renderBigQuote();
  if (!on) $('#quote').focus?.({ preventScroll: true });
}
function nextQuote() {
  const txt = $('#quote-big .qb-text');
  if (txt) txt.style.opacity = 0;
  $('#quote').style.opacity = 0;
  setTimeout(() => { quoteOffset++; renderQuote(); $('#quote').style.opacity = 1; if (txt) txt.style.opacity = 1; }, 300);
}
$('#quote').addEventListener('click', () => setBigQuote(true));
$('#quote').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setBigQuote(true); } });

/* ================= main focus (home) ================= */
function renderMainFocus() {
  const cur = currentTask();
  $('#mf-input').hidden = !!cur;
  $('#mf-current').hidden = !cur;
  $('#mf-label').textContent = cur ? 'Today’s focus' : 'What’s your main focus today?';
  if (cur) $('#mf-text').textContent = cur.text;
  $('#focus-task-text').textContent = cur ? cur.text : 'Pick a task to focus on';
  // with a focus already set, you can still jot down what's next
  const left = tasks.filter((t) => !t.done).length;
  $('#mf-next').hidden = !cur;
  $('#mf-all').hidden = left < 2;
  $('#mf-all').textContent = `+${left - 1} more`;
  renderTaskTimes();
}
$('#mf-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.value.trim()) {
    addTask(e.target.value.trim(), 1, true);
    e.target.value = '';
    e.target.blur();
  }
});
$('#mf-more').addEventListener('keydown', (e) => {
  const v = e.target.value.trim();
  if (e.key === 'Enter' && v) {
    addTask(v);
    toast(`Added “${v.slice(0, 40)}” to your tasks`);
    e.target.value = '';
  }
});
$('#mf-all').addEventListener('click', () => openPanel('tasks'));
$('#mf-check').addEventListener('click', () => { const c = currentTask(); if (c) toggleTask(c.id); });
$('#focus-task').addEventListener('click', () => openPanel('tasks'));

/* ================= tasks ================= */
function addTask(text, est = 1, top = false) {
  if (top) accrue(); // the task on top is about to change: settle the time so far first
  const t = { id: uid(8), text: text.slice(0, 200), done: false, est, spent: 0, ms: 0 };
  if (top) tasks.unshift(t); else tasks.push(t);
  saveTasks(); renderTasks();
}

function toggleTask(id) {
  const t = tasks.find((x) => x.id === id);
  if (!t) return;
  accrue();
  t.done = !t.done;
  if (t.done) {
    // move finished tasks below the active ones
    tasks = [...tasks.filter((x) => !x.done), ...tasks.filter((x) => x.done)];
    floatEmoji('✨', 4);
    toast(`Nice work — “${t.text.slice(0, 40)}” done${t.ms >= 60000 ? ` in ${fmtTaskTime(t.ms)}` : ''}`);
    if (room.connected) room.send({ t: 'event', kind: 'task', text: t.text });
  }
  saveTasks(); renderTasks();
}

// the list changed under us: synced from another device, or a different Google account
let tasksStale = false;
taskEvents.addEventListener('reload', () => {
  const owner = logAccount()?.email || '';
  // focus time counted here but not saved yet is kept (time on a task never goes down)
  const mine = owner === tasksOwner ? new Map(tasks.map((t) => [t.id, t.ms || 0])) : new Map();
  if (owner !== tasksOwner) sessionMs = {};
  tasksOwner = owner;
  tasks = loadTasks();
  let more = false;
  for (const t of tasks) { const ms = mine.get(t.id); if (ms > t.ms) { t.ms = ms; more = true; } }
  if (more) saveTasks();
  renderTasks();
});

let dragId = null;
function renderTasks() {
  renderMainFocus();
  const list = $('#task-list');
  if (!list) return;
  // don't pull the list out from under someone typing or dragging; catch up when they're done
  tasksStale = !!dragId || !!list.querySelector('[contenteditable="true"], [contenteditable="plaintext-only"]');
  if (tasksStale) return;
  list.innerHTML = '';
  const cur = currentTask();
  if (!tasks.length) list.append(h('li', { class: 'empty', text: 'No tasks yet. Add one above — the top task becomes your focus.' }));
  for (const t of tasks) {
    const textEl = h('span', { class: 't-text', text: t.text, title: 'Double-click to edit' });
    textEl.addEventListener('dblclick', () => {
      textEl.contentEditable = 'plaintext-only';
      textEl.focus();
      document.getSelection().selectAllChildren(textEl);
    });
    const commit = () => {
      textEl.contentEditable = 'false';
      const v = textEl.textContent.trim().slice(0, 200);
      const now = tasks.find((x) => x.id === t.id); // the list may have been synced meanwhile
      if (now && v && v !== now.text) { now.text = v; saveTasks(); renderMainFocus(); sendStatusSoon(); } else textEl.textContent = now?.text ?? t.text;
      if (tasksStale) renderTasks();
    };
    textEl.addEventListener('blur', commit);
    textEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); textEl.blur(); } });

    const li = h('li', { class: `task${t.done ? ' done' : ''}${t === cur ? ' current' : ''}`, draggable: 'true', 'data-id': t.id },
      h('span', { class: 'grip', html: icon('grip-vertical') }),
      h('button', { class: 'tick', html: icon('check'), title: t.done ? 'Mark not done' : 'Mark done', onclick: () => toggleTask(t.id) }),
      textEl,
      t === cur ? h('span', { class: 'now', text: 'Now' }) : null,
      !t.done && t !== cur ? h('button', { class: 'icon-btn focus-on', html: icon('target'), title: 'Focus on this now', onclick: () => focusOn(t.id) }) : null,
      h('span', { class: 't-meta' },
        h('span', { class: 't-time', 'data-time-id': t.id, title: 'Time focused on this task', html: `${icon('clock')}<span>${fmtTaskTime(t.ms)}</span>` }),
        h('span', { class: 't-sess', title: 'Focus sessions done / estimated', html: `${icon('timer')}${t.spent}/${t.est}` })),
      h('button', { class: 'icon-btn del', html: icon('trash-2'), title: 'Delete', onclick: () => { accrue(); tasks = tasks.filter((x) => x.id !== t.id); saveTasks(); renderTasks(); sendStatusSoon(); } }),
    );
    li.addEventListener('dragstart', (e) => { dragId = t.id; li.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
    li.addEventListener('dragend', () => { dragId = null; renderTasks(); });
    li.addEventListener('dragover', (e) => { e.preventDefault(); $$('.task', list).forEach((x) => x.classList.remove('drop-above')); li.classList.add('drop-above'); });
    li.addEventListener('drop', (e) => {
      e.preventDefault();
      if (!dragId || dragId === t.id) return;
      accrue();
      const moving = tasks.find((x) => x.id === dragId);
      if (!moving || !tasks.some((x) => x.id === t.id)) return;
      tasks = tasks.filter((x) => x.id !== dragId);
      tasks.splice(tasks.findIndex((x) => x.id === t.id), 0, moving);
      saveTasks(); sendStatusSoon();
    });
    list.append(li);
  }
  const done = tasks.filter((t) => t.done).length;
  const total = tasks.reduce((a, t) => a + (t.ms || 0), 0);
  $('#task-count').textContent = tasks.length ? `${done} of ${tasks.length} done${total >= 60000 ? ` · ${fmtTaskTime(total)} focused` : ''}` : '';
  $('#task-clear').hidden = !done;
  sendStatusSoon();
}

function buildTasksPanel() {
  const p = $('#panel-tasks');
  const input = h('input', { class: 'field', placeholder: 'Add a task…', maxlength: 200, id: 'task-input' });
  const est = h('select', { class: 'field', title: 'Estimated focus sessions' },
    ...[1, 2, 3, 4, 5, 6, 8].map((n) => h('option', { value: n, text: `${n}×` })));
  const add = () => { if (input.value.trim()) { addTask(input.value.trim(), Number(est.value)); input.value = ''; input.focus(); } };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  p.append(
    panelHead('Tasks'),
    h('div', { class: 'task-add' }, input, est, h('button', { class: 'btn solid', html: icon('plus'), title: 'Add', onclick: add })),
    h('ul', { class: 'task-list', id: 'task-list' }),
    h('div', { class: 'row between', style: { marginTop: '12px', fontSize: '13px', color: 'var(--muted)' } },
      h('span', { id: 'task-count' }),
      h('button', { class: 'btn small', id: 'task-clear', text: 'Clear completed', onclick: () => { tasks = tasks.filter((t) => !t.done); saveTasks(); renderTasks(); } })),
    h('p', { class: 'note', text: 'Add as many as you like. Your top unfinished task is your current focus: drag to reorder, or press the target to focus on a task now. Focus time counts towards whichever task is current while the timer runs.' }),
    h('div', { id: 'task-sync', class: 'stats-sync', style: { margin: '12px 0 0' } }),
  );
  renderSyncRow();
}

/** put a task on top so it becomes the current focus */
function focusOn(id) {
  const t = tasks.find((x) => x.id === id);
  if (!t || t.done) return;
  accrue();
  tasks = [t, ...tasks.filter((x) => x !== t)];
  saveTasks(); renderTasks();
  toast(`Now focusing on “${t.text.slice(0, 40)}”`);
}

/* ---------- time on each task: focus time goes to whichever task is current while it runs ---------- */
const fmtTaskTime = (ms = 0) => (ms > 0 && ms < 60000 ? '<1m' : fmtDuration(Math.floor((ms || 0) / 60000)));
const isFocusTime = (st) => st.type === 'stopwatch' || st.type === 'countdown' || st.phase === 'focus';
let acct = null;     // the timer as it was at the last tally: {running, focus, endsAt, at}
let sessionMs = {};  // task id → ms in this focus session, so the session is logged under the task it mostly went to
let tasksDirty = false;
function accrue(now = Date.now()) {
  if (acct?.running && acct.focus) {
    const end = acct.endsAt ? Math.min(now, acct.endsAt) : now; // a countdown stops counting when it runs out
    const d = Math.max(0, end - acct.at);
    const cur = currentTask();
    if (cur && d) { cur.ms = (cur.ms || 0) + d; sessionMs[cur.id] = (sessionMs[cur.id] || 0) + d; tasksDirty = true; }
  }
  const st = timer.state;
  acct = { running: st.running, focus: isFocusTime(st), endsAt: st.type === 'stopwatch' ? 0 : st.endsAt, at: now };
}
function flushTaskTime() { accrue(); if (tasksDirty) { tasksDirty = false; saveTasks(); } }
/** the task this focus session mostly went to (falls back to the current one) */
function sessionTask() {
  let best = null, most = 0;
  for (const [id, ms] of Object.entries(sessionMs)) {
    const t = tasks.find((x) => x.id === id);
    if (t && ms > most) { best = t; most = ms; }
  }
  return best || currentTask();
}
/** refresh the running totals in place (no re-render, so dragging and editing aren't interrupted) */
function renderTaskTimes() {
  const cur = currentTask();
  const live = !!cur && timer.state.running && isFocusTime(timer.state);
  $('#mf-time').textContent = cur && cur.ms >= 60000 ? fmtTaskTime(cur.ms) : '';
  $('#focus-task-time').textContent = cur && (cur.ms >= 60000 || live) ? fmtTaskTime(cur.ms) : '';
  $$('[data-time-id]').forEach((el) => {
    const t = tasks.find((x) => x.id === el.dataset.timeId);
    if (t) { el.lastElementChild.textContent = fmtTaskTime(t.ms); el.classList.toggle('live', live && t === cur); }
  });
}
addEventListener('pagehide', flushTaskTime);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushTaskTime(); });

/* ================= timer ================= */
const timerEl = $('#timer');
function fmtClockTime(d) {
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (S.clock24) return `${String(d.getHours()).padStart(2, '0')}:${mm}`;
  return `${d.getHours() % 12 || 12}:${mm} ${d.getHours() >= 12 ? 'PM' : 'AM'}`;
}
function renderTimer() {
  const st = timer.state;
  const v = timer.value();
  const txt = fmtTimer(v);
  if (timerEl.textContent !== txt) timerEl.textContent = txt;
  $('#phase-tabs').hidden = st.type !== 'pomodoro';
  $('#type-label').hidden = st.type === 'pomodoro';
  $('#type-label').textContent = PHASE_NAMES[st.type];
  $$('#phase-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.phase === st.phase));
  const started = st.type === 'stopwatch' ? v > 0 : st.remainingMs < st.totalMs;
  $('#t-toggle').textContent = st.running ? 'Pause' : started ? 'Resume' : 'Start';
  $('#t-skip').hidden = st.type !== 'pomodoro';
  $('#t-reset').title = st.type === 'stopwatch' ? 'Stop & save (R)' : 'Reset (R)';
  const tally = $('#tally');
  if (st.type === 'pomodoro') {
    const n = Math.max(1, S.longEvery);
    const key = `${n}:${st.cycle}:${S.tally}`;
    if (tally._k !== key) {
      tally._k = key;
      tally.innerHTML = '';
      for (let i = 0; i < n; i++) tally.append(h('span', { class: i < st.cycle ? 'on' : '', text: TALLY[S.tally] || '●' }));
    }
  } else { tally.innerHTML = ''; tally._k = ''; }
  // wall-clock time this session will finish, while a countdown is running
  const eta = st.running && st.type !== 'stopwatch' ? fmtClockTime(new Date(Date.now() + v)) : '';
  const etaEl = $('#timer-eta');
  etaEl.hidden = !eta;
  const etaTxt = eta && `Ends at ${eta}`;
  if (etaEl.textContent !== etaTxt) etaEl.textContent = etaTxt;
  $('#mini-eta').hidden = !eta;
  $('#mini-eta').textContent = eta && `→ ${eta}`;
  $('#mini-phase').textContent = PHASE_NAMES[st.phase];
  $('#mini-time').textContent = txt;
  document.title = st.running ? `${txt} · ${PHASE_NAMES[st.phase]} — focusroom` : 'focusroom';
  renderPopout();
}

/* ---------- the timer in its own little always-on-top window ---------- */
const popout = new Popout({
  toggle: () => { sound.ensure(); timer.toggle(); },
  reset: () => $('#t-reset').click(),
  skip: () => timer.state.type === 'pomodoro' && timer.skip(),
});
// the theme behind the pop-out: the clip's poster, the photo, or a still of the animated scene
let popBgKey = '';
let popBg = '';
function popoutBg() {
  if (popBgKey === S.scene) return popBg;
  const def = allScenes().find((s) => s.id === S.scene);
  let url = def?.poster || def?.url || '';
  if (!url) { try { url = $('#scene-canvas').toDataURL('image/jpeg', 0.6); } catch { url = ''; } }
  popBgKey = S.scene;
  popBg = url ? `url("${url}")` : '';
  return popBg;
}
// the little girl who cheers you on and brings you water (on the page and in the pop-out)
const buddy = new Buddy({
  S, persist,
  pipDoc: () => popout.doc,
  chime: () => { if (S.alert !== 'none') sound.alert('marimba', S.alertVolume * 0.5); },
  notify: (title, body) => notify(title, body),
});

/* ---------- water bar: six 500 ml bottles to a 3 L day, filled by however much you drink ---------- */
const WATER_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const waterEl = $('#water');
const waterSlots = [];
for (let i = 0; i < WATER_GOAL_ML / BOTTLE_ML; i++) {
  const b = h('button', { class: 'water-slot', html: WATER_CHECK, onclick: () => tickBottle(i) });
  waterSlots.push(b);
  $('#water-slots').append(b);
}
let waterShown = -1;
function renderWater() {
  const { ml } = waterToday();
  if (ml === waterShown) return;
  waterShown = ml;
  waterSlots.forEach((b, i) => {
    const f = Math.min(1, Math.max(0, (ml - i * BOTTLE_ML) / BOTTLE_ML)); // how full this bottle is
    const on = f >= 1;
    b.classList.toggle('on', on);
    b.classList.toggle('part', f > 0 && !on);
    b.style.setProperty('--f', `${Math.round(f * 100)}%`);
    b.setAttribute('aria-pressed', on);
    b.title = on ? 'Untick a bottle (−500 ml)' : f > 0 ? `${Math.round(f * BOTTLE_ML)} of ${BOTTLE_ML} ml · tick to add a ${BOTTLE_ML} ml bottle` : `Tick when you finish a ${BOTTLE_ML} ml bottle`;
    b.setAttribute('aria-label', `Bottle ${i + 1} of ${waterSlots.length}`);
  });
  waterEl.style.setProperty('--pct', `${Math.min(100, (ml / WATER_GOAL_ML) * 100)}%`);
  waterEl.classList.toggle('full', ml >= WATER_GOAL_ML);
  $('#water-amt').textContent = `${fmtLitres(ml)} / ${fmtLitres(WATER_GOAL_ML)} L`;
  waterEl.title = `Water today: ${fmtLitres(ml)} L of ${fmtLitres(WATER_GOAL_ML)} L`;
}
/** you drank `ml` (or took it back): the bar fills, and the buddy hears about it */
const waterUndo = [];
function drink(ml, { quiet = false } = {}) {
  if (!ml) return;
  const before = waterToday().ml;
  const after = addWater(ml).ml;
  if (after === before) return;
  if (ml > 0) {
    waterUndo.push(after - before);
    if (buddy.waterWaiting) buddy.reply('bottled'); // she was asking: that's her answer
    else if (S.waterRemind) buddy.setWater(true); // you just drank, so she waits a while before asking
    if (!quiet && !buddy.waterWaiting) { floatEmoji('💧', 3); if (after < WATER_GOAL_ML) toast(`+${after - before} ml · ${fmtLitres(after)} of ${fmtLitres(WATER_GOAL_ML)} L today 💧`, { timeout: 2400 }); }
  }
}
/** an empty bottle ticks one more off; a ticked one takes the last tick back */
function tickBottle(i) {
  const { ml } = waterToday();
  if (i < Math.floor(ml / BOTTLE_ML)) { drink(-BOTTLE_ML); return; }
  drink(BOTTLE_ML, { quiet: true });
}
// "+": a glass, a bottle, or any amount you type
const waterPop = h('div', { class: 'water-pop glass', id: 'water-pop', role: 'dialog', 'aria-label': 'Add water', hidden: true });
document.body.append(waterPop);
function openWaterPop(show = waterPop.hidden) {
  waterPop.hidden = !show;
  $('#water-add').setAttribute('aria-expanded', String(show));
  if (!show) return;
  const glass = glassMl(S);
  const amount = h('input', { type: 'number', class: 'field', min: 10, max: 3000, step: 10, placeholder: 'ml', 'aria-label': 'How much you drank, in ml' });
  const add = (ml) => { drink(ml); openWaterPop(false); };
  const typed = (e) => {
    e.preventDefault();
    const v = Math.round(Number(amount.value));
    if (v >= 10 && v <= 3000) add(v); else { amount.focus(); toast('Type an amount between 10 and 3000 ml'); }
  };
  waterPop.innerHTML = '';
  waterPop.append(...[
    h('p', { class: 'wp-title', text: 'I drank…' }),
    h('div', { class: 'wp-row' },
      h('button', { class: 'btn small', text: `🥛 A glass · ${glass} ml`, onclick: () => add(glass) }),
      h('button', { class: 'btn small', text: `🧴 A bottle · ${BOTTLE_ML} ml`, onclick: () => add(BOTTLE_ML) })),
    h('form', { class: 'wp-row', onsubmit: typed }, amount, h('span', { class: 'sub', text: 'ml' }), h('button', { class: 'btn small solid', type: 'submit', text: 'Add' })),
    waterUndo.length || waterToday().ml ? h('button', {
      class: 'linkish', type: 'button', text: waterUndo.length ? `Undo the last ${waterUndo[waterUndo.length - 1]} ml` : 'Take 250 ml off',
      onclick: () => { drink(-(waterUndo.pop() || 250)); openWaterPop(false); },
    }) : null,
  ].filter(Boolean));
  setTimeout(() => amount.focus({ preventScroll: true }), 30);
}
$('#water-add').addEventListener('click', (e) => { e.stopPropagation(); openWaterPop(); });
$('#water-drop').addEventListener('click', (e) => { e.stopPropagation(); openWaterPop(); });
document.addEventListener('pointerdown', (e) => { if (!waterPop.hidden && !e.target.closest('#water-pop, #water-add, #water-drop')) openWaterPop(false); });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !waterPop.hidden) openWaterPop(false); });
let waterWas = waterToday().ml;
waterEvents.addEventListener('change', (e) => {
  const { ml } = waterToday();
  if (waterWas < WATER_GOAL_ML && ml >= WATER_GOAL_ML && e.detail?.local !== false) { // not again for a count from your other device
    toast(`${fmtLitres(WATER_GOAL_ML)} L of water today — goal reached 💧`, { timeout: 6000 });
    floatEmoji('💧', 6);
  }
  waterWas = ml;
  renderWater();
});
renderWater();

function renderPopout() {
  $('#popout-btn').classList.toggle('active', popout.open);
  if (!popout.open) return;
  const st = timer.state;
  const v = timer.value();
  const started = st.type === 'stopwatch' ? v > 0 : st.remainingMs < st.totalMs;
  popout.render({
    phase: PHASE_NAMES[st.type === 'pomodoro' ? st.phase : st.type],
    time: fmtTimer(v),
    eta: st.running && st.type !== 'stopwatch' ? `Ends at ${fmtClockTime(new Date(Date.now() + v))}` : '',
    toggleLabel: st.running ? 'Pause' : started ? 'Resume' : 'Start',
    resetTitle: st.type === 'stopwatch' ? 'Stop & save (R)' : 'Reset (R)',
    showSkip: st.type === 'pomodoro',
    task: currentTask()?.text || '',
    bg: popoutBg(),
  });
}
async function openPopout() {
  if (popout.open) { popout.close(); return; }
  if (await popout.show()) renderPopout();
  else toast('Your browser couldn’t open the pop-out timer');
}
const popBtn = $('#popout-btn');
popBtn.addEventListener('click', openPopout);
if (!popoutSupported()) popBtn.hidden = true;

// Installed as an app, the timer pops out into its always-on-top window when you press Start,
// so it stays in view over your other apps while you work. (No web page can keep its own
// window on top; the pop-out is the one window browsers keep above everything.)
const isApp = () => ['standalone', 'minimal-ui', 'window-controls-overlay'].some((m) => matchMedia(`(display-mode: ${m})`).matches) || navigator.standalone === true;
const pinOn = () => popoutSupported() && (S.pinOnStart ?? isApp());
function pinIfStarted() {
  if (pinOn() && timer.state.running && !popout.open) popout.show().then((ok) => ok && renderPopout());
}

let installEvt = null;
const showInstall = () => { const r = $('#install-row'); if (r) r.hidden = !installEvt; };
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; showInstall(); });
addEventListener('appinstalled', () => { installEvt = null; showInstall(); toast('focusroom is installed — open it from your Start menu, desktop or dock'); });
async function installApp() {
  if (!installEvt) return;
  const e = installEvt;
  e.prompt();
  try { if ((await e.userChoice).outcome === 'accepted') installEvt = null; } catch { /* closed */ }
  showInstall();
}
// Chrome opens it by itself when you switch tabs, if it allows that for this site
// (during a voice call, or with "Automatic picture-in-picture" allowed in the site settings)
function setAutoPopout() {
  try {
    navigator.mediaSession?.setActionHandler('enterpictureinpicture', popoutSupported() && S.autoPopout
      ? () => { if (timer.state.running || room.state !== 'idle') popout.show().then((ok) => ok && renderPopout()); }
      : null);
  } catch { /* this browser doesn't have it */ }
}
setAutoPopout();

function updateMini() {
  document.body.classList.toggle('show-mini', S.mode === 'home' && timer.state.running);
}

$('#t-toggle').addEventListener('click', () => { sound.ensure(); timer.toggle(); pinIfStarted(); });
$('#t-reset').addEventListener('click', () => {
  accrue();
  const task = sessionTask();
  const sid = timer.state.sid;
  const swMin = timer.reset();
  if (swMin >= 1) { addSession(swMin, task?.text, sid); toast(`Saved ${fmtDuration(swMin)} of focus`); renderStats(); }
});
$('#t-skip').addEventListener('click', () => timer.skip());
$$('#phase-tabs button').forEach((b) => b.addEventListener('click', () => timer.setPhase(b.dataset.phase)));

/* ---------- double-click (or double-tap) the timer to type a new length; Enter starts it ---------- */
const LENGTH_KEY = { focus: 'focusMin', short: 'shortMin', long: 'longMin', countdown: 'countdownMin' };
// "25" → 25 min, "12:30" → 12 min 30 s, "1:30:00", "1h 30m", "90s"
function parseLength(text) {
  const t = text.trim().toLowerCase().replace(',', '.');
  if (!t) return 0;
  const units = t.match(/^(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?)?\s*(?:(\d+(?:\.\d+)?)\s*m(?:in(?:utes?|s)?)?)?\s*(?:(\d+)\s*s(?:ec(?:onds?|s)?)?)?$/);
  if (units && (units[1] || units[2] || units[3])) return ((+units[1] || 0) * 3600 + (+units[2] || 0) * 60 + (+units[3] || 0)) * 1000;
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t) * 60000;
  const parts = t.split(':');
  if (parts.length > 3 || !parts.every((p) => /^\d+$/.test(p))) return NaN;
  const [s = 0, m = 0, hh = 0] = parts.map(Number).reverse();
  if (parts.length > 1 && s > 59) return NaN;
  return (hh * 3600 + m * 60 + s) * 1000;
}
let lengthEdit = null;
function editTimerLength() {
  const st = timer.state;
  if (lengthEdit || st.type === 'stopwatch' || S.mode !== 'focus') return;
  const input = h('input', { class: 'timer timer-input', id: 'timer-input', inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false', maxlength: 12,
    'aria-label': `New ${PHASE_NAMES[st.phase].toLowerCase()} length, in minutes or mm:ss. Enter to start, Esc to cancel` });
  input.value = fmtTimer(st.totalMs);
  const hint = h('div', { class: 'timer-hint', text: `${PHASE_NAMES[st.phase]}: type minutes (25) or mm:ss · Enter starts · Esc cancels` });
  timerEl.hidden = true;
  timerEl.after(input, hint);
  lengthEdit = { input, hint, phase: st.phase, type: st.type };
  // grow with what's typed (field-sizing where supported; otherwise a rough width, as the digits are narrower than 1ch)
  const fit = () => { if (!CSS.supports?.('field-sizing', 'content')) input.style.width = `${Math.max(3, input.value.length) * 0.66 + 0.3}ch`; };
  input.addEventListener('input', () => { input.classList.remove('bad'); fit(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commitTimerLength(true); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeTimerEdit(); }
  });
  input.addEventListener('blur', () => { if (lengthEdit?.input === input) commitTimerLength(false); });
  fit();
  input.focus();
  input.select();
}
function closeTimerEdit() {
  if (!lengthEdit) return;
  const { input, hint } = lengthEdit;
  lengthEdit = null;
  input.remove(); hint.remove();
  timerEl.hidden = false;
}
/** Enter: save the length for this kind of session and start it. Clicking away: keep the old one unless it was changed. */
function commitTimerLength(start) {
  const ed = lengthEdit;
  if (!ed) return;
  const st = timer.state;
  const raw = ed.input.value;
  const ms = parseLength(raw);
  const changed = raw.trim() !== fmtTimer(st.totalMs);
  if (!(ms >= 1000) || ms > 600 * 60000) {
    if (!start && !changed) return closeTimerEdit();
    ed.input.classList.add('bad');
    toast(ms > 600 * 60000 ? 'That’s longer than 10 hours — try a shorter session' : 'Type minutes like 25, or a time like 12:30');
    if (!start) closeTimerEdit(); else ed.input.select();
    return;
  }
  closeTimerEdit();
  if (st.phase !== ed.phase || st.type !== ed.type) return; // a friend moved the timer on while you were typing
  if (!start && !changed) return;
  // remembered (in whole minutes) for the next session of this kind; this one runs to the second
  const key = LENGTH_KEY[st.phase];
  const max = key === 'countdownMin' ? 600 : 180;
  if (key) {
    S[key] = Math.min(max, Math.max(1, Math.round(ms / 60000)));
    if (key !== 'countdownMin') S.preset = 'custom';
    persist();
    refreshDurationFields();
  }
  if (start) sound.ensure();
  timer.setLength(Math.min(ms, max * 60000), { start });
  if (start) pinIfStarted();
}
timerEl.addEventListener('dblclick', (e) => { e.preventDefault(); editTimerLength(); });
// phones don't reliably send dblclick, so spot the second tap ourselves
let lastTimerTap = 0;
timerEl.addEventListener('pointerup', (e) => {
  if (e.pointerType === 'mouse') return;
  const now = e.timeStamp;
  if (now - lastTimerTap < 350) { lastTimerTap = 0; e.preventDefault(); editTimerLength(); } else lastTimerTap = now;
});
timerEl.title = 'Double-click to change the length';

timer.on('complete', ({ phase, minutes, type, sid }) => {
  sound.alert(S.alert, S.alertVolume);
  accrue();
  const cur = sessionTask();
  if (phase === 'focus' || type === 'countdown') {
    addSession(minutes, cur?.text, sid);
    if (cur && type === 'pomodoro') cur.spent += 1;
    flushTaskTime(); saveTasks(); renderTasks();
    toast(`Focus session complete — ${fmtDuration(minutes)} logged. Take a breather ☕`, { timeout: 6000 });
    notify('Focus session complete', 'Time for a break.');
    floatEmoji('🎉', 5);
    if (S.buddyCheer) buddy.cheer();
    room.send({ t: 'event', kind: 'complete', minutes });
  } else {
    toast('Break’s over — ready to focus?', { timeout: 6000 });
    notify('Break’s over', 'Ready for another focus session?');
  }
  renderStats();
});
timer.on('partial', ({ minutes, sid }) => {
  accrue();
  addSession(minutes, sessionTask()?.text, sid);
  toast(`Logged ${fmtDuration(minutes)} of focus`);
  renderStats();
});
let sessionKey = '';
const TOUCHES = ['start', 'pause', 'reset', 'skip', 'phase', 'length', 'type', 'durations'];
timer.on('change', ({ source, action }) => {
  accrue();
  saveTimer();
  if (source === 'local' && !applyingDevice && TOUCHES.includes(action)) timerTouched(); // your other devices follow
  // a new session (or a restarted one) starts a fresh tally of which task it went to
  const st = timer.state, key = `${st.type}/${st.phase}/${st.cycle}`;
  if (key !== sessionKey || ['reset', 'phase', 'type', 'length'].includes(action)) sessionMs = {};
  sessionKey = key;
  if (tasksDirty) { tasksDirty = false; saveTasks(); }
  renderTaskTimes();
  renderTimer(); updateMini();
  if ((source === 'local' || source === 'device') && syncOn && room.connected) {
    // after a natural finish, the room host is the source of truth for what comes next
    if (!(action === 'complete' && room.role !== 'host')) room.send({ t: 'timer', snap: timer.snapshot(), action });
  }
  sendStatusSoon();
  poke();
});

function notify(title, body) {
  if (!S.notify || !('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
  try { new Notification(title, { body, icon: 'favicon.svg', silent: true }); } catch { /* noop */ }
}

/* ================= sounds ================= */
let soundCat = 'All';
function buildSoundsPanel() {
  const p = $('#panel-sounds');
  const master = h('input', { type: 'range', min: 0, max: 1, step: 0.01, value: S.masterVolume });
  rangeFill(master);
  master.addEventListener('input', () => { S.masterVolume = Number(master.value); sound.setMaster(S.masterVolume); rangeFill(master); persist(); });
  const cats = ['All', ...new Set(SOUND_LIST.map((s) => s.cat))];
  p.append(
    panelHead('Ambient sounds'),
    h('div', { class: 'row', style: { gap: '12px' } }, h('span', { html: icon('volume-2') }), master),
    h('h3', { text: 'Soundscapes' }),
    h('div', { class: 'chips', id: 'sound-presets' }, ...SOUND_PRESETS.map((pr) => h('button', { text: pr.name, onclick: () => applyMix(pr.mix) }))),
    h('h3', { text: 'Layer your own' }),
    h('div', { class: 'chips', id: 'sound-cats', style: { marginBottom: '10px' } }, ...cats.map((c) => h('button', { text: c, 'data-cat': c, onclick: () => { soundCat = c; renderSounds(); } }))),
    h('div', { class: 'sound-grid', id: 'sound-grid' }),
    h('div', { class: 'row between', style: { marginTop: '12px' } },
      h('p', { class: 'note', id: 'binaural-note', text: 'Binaural beats need headphones.' }),
      h('button', { class: 'btn small', text: 'Stop all', onclick: () => applyMix({}) })),
  );
  renderSounds();
}

function applyMix(mix) {
  for (const id of Object.keys(S.sounds)) if (!(id in mix)) sound.set(id, 0);
  S.sounds = { ...mix };
  for (const [id, v] of Object.entries(mix)) sound.set(id, v);
  persist(); renderSounds();
}

function renderSounds() {
  const grid = $('#sound-grid');
  if (!grid) return;
  $$('#sound-cats button').forEach((b) => b.classList.toggle('on', b.dataset.cat === soundCat));
  grid.innerHTML = '';
  for (const s of SOUND_LIST.filter((x) => soundCat === 'All' || x.cat === soundCat)) {
    const on = (S.sounds[s.id] || 0) > 0;
    const vol = h('input', { type: 'range', min: 0, max: 1, step: 0.01, value: S.sounds[s.id] || 0.5, title: 'Volume' });
    rangeFill(vol);
    vol.addEventListener('click', (e) => e.stopPropagation());
    vol.addEventListener('input', () => {
      const v = Math.max(0.01, Number(vol.value));
      S.sounds[s.id] = v; sound.set(s.id, v); rangeFill(vol); persist();
    });
    const tile = h('div', { class: `sound${on ? ' on' : ''}`, role: 'button', tabindex: 0, 'aria-pressed': String(on) },
      h('div', { class: 'top', html: `${icon(s.icon)}<span>${s.name}</span>` }), vol);
    const flip = () => {
      if (S.sounds[s.id] > 0) { delete S.sounds[s.id]; sound.set(s.id, 0); } else { S.sounds[s.id] = 0.5; sound.set(s.id, 0.5); }
      persist(); renderSounds();
    };
    tile.addEventListener('click', flip);
    tile.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } });
    grid.append(tile);
  }
  const anyBinaural = Object.keys(S.sounds).some((id) => SOUND_LIST.find((s) => s.id === id)?.beat);
  $('#binaural-note').style.visibility = anyBinaural ? 'visible' : 'hidden';
  $$('#sound-presets button').forEach((b, i) => {
    const mix = SOUND_PRESETS[i].mix;
    const same = Object.keys(mix).length === Object.keys(S.sounds).length && Object.keys(mix).every((k) => S.sounds[k] > 0);
    b.classList.toggle('on', same);
  });
}

// browsers only allow audio after a user gesture: resume saved sounds on the first one
function resumeAudioOnce() {
  sound.ensure();
  sound.setMaster(S.masterVolume);
  for (const [id, v] of Object.entries(S.sounds)) if (v > 0) sound.set(id, v);
  removeEventListener('pointerdown', resumeAudioOnce, true);
  removeEventListener('keydown', resumeAudioOnce, true);
}
addEventListener('pointerdown', resumeAudioOnce, true);
addEventListener('keydown', resumeAudioOnce, true);

/* ================= music ================= */
// Lofi Girl live streams (verified Nov 2026 — stream IDs occasionally change; paste a new link if one goes offline)
const MUSIC = [
  { kind: 'youtube', id: 'rFZHOHl-L8A', title: 'Lofi hip hop radio', sub: 'YouTube · live · beats to relax/study to' },
  { kind: 'youtube', id: 'E2vONfzoyRI', title: 'Jazz lofi radio', sub: 'YouTube · live' },
  { kind: 'youtube', id: 'N0snMcR6aaA', title: 'Relaxing piano radio', sub: 'YouTube · live' },
  { kind: 'youtube', id: 'jXAEIWcGXwE', title: 'Classical music radio', sub: 'YouTube · live' },
  { kind: 'youtube', id: '4xDzrJKXOOY', title: 'Synthwave radio', sub: 'YouTube · live' },
  { kind: 'spotify', id: 'playlist/37i9dQZF1DWZeKCadgRdKQ', title: 'Deep Focus', sub: 'Spotify playlist' },
  { kind: 'spotify', id: 'playlist/37i9dQZF1DWWQRwui0ExPn', title: 'Lofi Beats', sub: 'Spotify playlist' },
];

function parseMusic(url) {
  try {
    const u = new URL(url.trim());
    const host = u.hostname.replace(/^www\.|^m\./, '');
    if (host === 'youtu.be') return { kind: 'youtube', id: u.pathname.slice(1).split('/')[0] };
    if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
      // a playlist link, or a video opened from inside a playlist, plays the whole playlist
      if (u.searchParams.get('list')) return { kind: 'youtube-list', id: u.searchParams.get('list'), v: u.searchParams.get('v') || undefined };
      if (u.searchParams.get('v')) return { kind: 'youtube', id: u.searchParams.get('v') };
      const m = u.pathname.match(/\/(?:embed|live|shorts)\/([\w-]{6,})/);
      if (m) return { kind: 'youtube', id: m[1] };
    }
    if (host === 'open.spotify.com') {
      const m = u.pathname.match(/(?:\/intl-[a-z-]+)?\/(?:embed\/)?(playlist|album|track|episode|show|artist)\/([A-Za-z0-9]+)/);
      if (m) return { kind: 'spotify', id: `${m[1]}/${m[2]}` };
    }
  } catch { /* not a url */ }
  return null;
}

const YT_ORIGIN = 'https://www.youtube-nocookie.com';
const SPOTIFY_ORIGIN = 'https://open.spotify.com';
function musicSrc(m, autoplay) {
  // enablejsapi lets our own controls drive the YouTube player over postMessage
  const yt = `autoplay=${autoplay ? 1 : 0}&rel=0&modestbranding=1&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`;
  if (m.kind === 'youtube') return `${YT_ORIGIN}/embed/${encodeURIComponent(m.id)}?${yt}`;
  if (m.kind === 'youtube-list') return `${YT_ORIGIN}/embed/${m.v ? encodeURIComponent(m.v) : 'videoseries'}?list=${encodeURIComponent(m.id)}&${yt}`;
  if (m.kind === 'spotify') return `${SPOTIFY_ORIGIN}/embed/${m.id}?utm_source=generator&theme=0`;
  return '';
}

/* Remote control for the embedded player. YouTube's iframe API and Spotify's embed both take
   commands over postMessage, so we talk to them directly instead of loading their (eval-based) loader scripts. */
const mc = { frame: null, kind: '', playing: false, list: false, ready: false, poll: 0 };
function mcSend(msg) {
  const w = mc.frame?.contentWindow;
  if (!w) return;
  if (mc.kind === 'spotify') w.postMessage(msg, SPOTIFY_ORIGIN);
  else w.postMessage(JSON.stringify({ ...msg, id: 1, channel: 'widget' }), YT_ORIGIN);
}
const ytCmd = (func, ...args) => mcSend({ event: 'command', func, args });
function mcApplyPrefs() {
  if (!mc.kind.startsWith('youtube')) return;
  ytCmd('setVolume', S.musicVolume);
  ytCmd(S.musicMuted ? 'mute' : 'unMute');
  if (mc.list) ytCmd('setShuffle', !!S.musicShuffle);
}
function mcToggle() {
  if (!mc.frame) return;
  if (mc.kind === 'spotify') mcSend({ command: 'toggle' });
  else ytCmd(mc.playing ? 'pauseVideo' : 'playVideo');
  mc.playing = !mc.playing; // optimistic; the player's next update confirms it
  renderMusicControls();
}
function mcSkip(dir) { if (mc.list) ytCmd(dir > 0 ? 'nextVideo' : 'previousVideo'); }
function mcShuffle() {
  S.musicShuffle = !S.musicShuffle; persist();
  ytCmd('setShuffle', S.musicShuffle);
  if (S.musicShuffle) ytCmd('nextVideo'); // jump to a random track so it's obvious shuffle is on
  renderMusicControls();
}
addEventListener('message', (e) => {
  if (!mc.frame || e.source !== mc.frame.contentWindow) return;
  if (e.origin === SPOTIFY_ORIGIN) {
    const d = e.data;
    if (d?.type === 'ready') {
      mc.ready = true; mcSend({ command: 'load_complete_ack' });
      if (mc.autoplay) mcSend({ command: 'play' });
    }
    if (d?.type === 'playback_update' && d.payload) { mc.playing = !d.payload.isPaused; renderMusicControls(); }
    return;
  }
  if (e.origin !== YT_ORIGIN || typeof e.data !== 'string') return;
  let d; try { d = JSON.parse(e.data); } catch { return; }
  if (d.event === 'onReady' || (d.event === 'initialDelivery' && !mc.ready)) {
    mc.ready = true; clearInterval(mc.poll);
    ytCmd('addEventListener', 'onStateChange');
    mcApplyPrefs();
  }
  const info = d.info;
  if (d.event === 'onStateChange' && typeof info === 'number') mc.playing = info === 1 || info === 3;
  else if (info && typeof info === 'object') {
    if (typeof info.playerState === 'number') mc.playing = info.playerState === 1 || info.playerState === 3;
    if (Array.isArray(info.playlist)) mc.list = info.playlist.length > 1;
  }
  renderMusicControls();
});

function renderMusicControls() {
  const bar = $('#music-ctl');
  if (!bar) return;
  bar.hidden = !mc.frame;
  $('#panel-music').classList.toggle('playing', !!mc.frame);
  $('#panel-music').classList.toggle('spot', mc.kind === 'spotify');
  const yt = mc.kind.startsWith('youtube');
  const pp = $('#mc-play');
  pp.innerHTML = icon(mc.playing ? 'pause' : 'play');
  pp.title = mc.playing ? 'Pause' : 'Play';
  $('#mc-prev').hidden = $('#mc-next').hidden = $('#mc-shuffle').hidden = !(yt && mc.list);
  $('#mc-shuffle').classList.toggle('on', !!S.musicShuffle);
  $('#mc-vol-wrap').hidden = !yt;
  $('#mc-mute').innerHTML = icon(S.musicMuted || S.musicVolume === 0 ? 'volume-x' : 'volume-2');
  $('#mc-note').hidden = yt;
}

function stopMusic() {
  clearInterval(mc.poll);
  Object.assign(mc, { frame: null, kind: '', playing: false, list: false, ready: false });
  $('#player').innerHTML = ''; $('#player').hidden = true;
  S.music = null; persist();
  $('#music-stop').hidden = true;
  renderMusicList(); renderMusicControls();
}

function playMusic(m, autoplay = true) {
  S.music = m; persist();
  const player = $('#player');
  player.innerHTML = '';
  clearInterval(mc.poll);
  const frame = h('iframe', {
    src: musicSrc(m, autoplay), height: m.kind === 'spotify' ? 400 : 210, title: m.title || 'Music player',
    allow: 'autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture', referrerpolicy: 'strict-origin-when-cross-origin',
  });
  // Spotify's embed never autoplays by itself, so we ask it to once it says it's ready
  Object.assign(mc, { frame, kind: m.kind, playing: autoplay && m.kind !== 'spotify', autoplay, list: m.kind === 'youtube-list', ready: false });
  if (m.kind !== 'spotify') {
    // YouTube only starts reporting once we say we're listening; repeat until it answers
    frame.addEventListener('load', () => {
      clearInterval(mc.poll);
      let n = 0;
      mc.poll = setInterval(() => { if (mc.ready || ++n > 40) clearInterval(mc.poll); else mcSend({ event: 'listening' }); }, 250);
    });
  }
  player.classList.toggle('yt', m.kind !== 'spotify');
  player.append(frame);
  player.hidden = false;
  $('#music-stop').hidden = false;
  renderMusicList(); renderMusicControls();
}

function renderMusicList() {
  const list = $('#music-list');
  list.innerHTML = '';
  for (const m of MUSIC) {
    const on = S.music && S.music.kind === m.kind && S.music.id === m.id;
    list.append(h('button', { class: `music-item${on ? ' on' : ''}`, onclick: () => playMusic(m) },
      h('span', { html: icon(on ? 'volume-2' : 'play') }),
      h('span', { class: 'stack', style: { gap: '2px' } }, h('span', { text: m.title }), h('span', { class: 'src', text: m.sub }))));
  }
}

let musicBuilt = false;
function buildMusicPanel() {
  const p = $('#panel-music');
  const url = h('input', { class: 'field', placeholder: 'Paste a YouTube or Spotify link' });
  const go = () => {
    const m = parseMusic(url.value);
    if (!m) { toast('That link doesn’t look like a YouTube or Spotify link'); return; }
    playMusic({ ...m, title: 'Your link' });
    url.value = '';
  };
  url.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  p.append(
    h('div', { class: 'panel-head' },
      h('h2', { text: 'Music' }),
      h('div', { class: 'head-btns' },
        h('button', { class: 'x', id: 'music-side-btn', html: icon('panel-right'), onclick: () => setMusicSide(!S.musicSide) }),
        h('button', { class: 'x', title: 'Close (Esc)', html: icon('x'), onclick: () => (musicSideShown ? showMusicSide(false) : openPanel(null)) }))),
    musicControls(),
    h('div', { class: 'player', id: 'player', hidden: true }), // on top, so Spotify's track list is in view
    h('div', { class: 'music-list mx', id: 'music-list' }),
    h('h3', { class: 'mx', text: 'Your own playlist' }),
    h('div', { class: 'row mx' }, url, h('button', { class: 'btn solid', text: 'Play', onclick: go })),
    h('div', { class: 'row between music-foot', style: { marginTop: '10px' } },
      h('p', { class: 'note mx', text: 'Music keeps playing when you close this panel. Spotify plays full tracks when you’re signed in to Spotify in this browser.' }),
      h('button', { class: 'btn small', id: 'music-stop', hidden: true, text: 'Stop', onclick: stopMusic })),
  );
  renderMusicList(); renderMusicControls(); renderMusicSideBtn();
}
function musicControls() {
  const vol = h('input', { type: 'range', min: 0, max: 100, step: 1, value: S.musicVolume, 'aria-label': 'Music volume' });
  rangeFill(vol);
  vol.addEventListener('input', () => {
    S.musicVolume = +vol.value; S.musicMuted = false; rangeFill(vol);
    ytCmd('setVolume', S.musicVolume); ytCmd('unMute');
    renderMusicControls();
  });
  vol.addEventListener('change', persist);
  const btn = (id, ic, title, onclick) => h('button', { class: 'icon-btn', id, title, 'aria-label': title, html: icon(ic), onclick });
  return h('div', { class: 'music-ctl', id: 'music-ctl', hidden: true },
    btn('mc-shuffle', 'shuffle', 'Shuffle', mcShuffle),
    btn('mc-prev', 'skip-back', 'Previous', () => mcSkip(-1)),
    h('button', { class: 'mc-play', id: 'mc-play', title: 'Play', html: icon('play'), onclick: mcToggle }),
    btn('mc-next', 'skip-forward', 'Next', () => mcSkip(1)),
    h('div', { class: 'mc-vol', id: 'mc-vol-wrap' },
      btn('mc-mute', 'volume-2', 'Mute', () => {
        S.musicMuted = !S.musicMuted; persist();
        ytCmd(S.musicMuted ? 'mute' : 'unMute');
        renderMusicControls();
      }),
      vol),
    h('p', { class: 'note mc-note', id: 'mc-note', text: 'Spotify’s player only lets other sites play and pause. Use its own buttons to skip; volume and shuffle aren’t available in Spotify embeds.' }),
  );
}
// The music player as a tall sidebar on the right (Spotify shows its whole track list there).
// S.musicSide: Music opens as the sidebar rather than a panel. The dock button shows and hides it.
let musicSideShown = false;
function renderMusicSideBtn() {
  const b = $('#music-side-btn');
  if (!b) return;
  b.title = S.musicSide ? 'Back to a small panel' : 'Show as a sidebar';
  b.setAttribute('aria-label', b.title);
  b.classList.toggle('on', S.musicSide);
}
function showMusicSide(show) {
  musicSideShown = show;
  if (show) {
    ensurePanel('music'); ensureMusicPlayer();
    if (openId === 'music') openPanel(null);
  }
  $('#panel-music').classList.toggle('side', show);
  document.body.classList.toggle('music-side', show);
  $('#dock [data-panel="music"]').classList.toggle('active', show || openId === 'music');
}
function setMusicSide(on) {
  S.musicSide = on; persist();
  renderMusicSideBtn();
  if (on) showMusicSide(true);
  else { showMusicSide(false); openPanel('music'); }
}
function ensureMusicPlayer() {
  if (musicBuilt) return;
  musicBuilt = true;
  if (S.music) playMusic(S.music, false);
}

/* ================= themes ================= */
// your own backgrounds: a photo (uploaded or linked) or a YouTube video
const customDef = (c) => (YT_ID.test(c.yt)
  ? { ...c, kind: 'youtube', custom: true, poster: ytPoster(c.yt), thumb: ytThumb(c.yt) }
  : { ...c, kind: 'photo', custom: true, thumb: c.url });
const allScenes = () => [...CANVAS_SCENES, ...VIDEO_SCENES, ...customScenes.map(customDef)];
const YT_ID = /^[\w-]{11}$/;
const ytIdOf = (link) => { const m = parseMusic(link); return m?.kind === 'youtube' && YT_ID.test(m.id) ? m.id : null; };
// the message that shares a theme with the room, or null if it can't be shared (uploaded photos stay on this device)
function sceneMsg(def) {
  if (!def) return null;
  if (def.custom && def.kind === 'youtube') return { t: 'scene', yt: def.yt, name: def.name };
  if (def.custom) return def.url.startsWith('data:') ? null : { t: 'scene', url: def.url, name: def.name };
  return { t: 'scene', id: def.id };
}
function setScene(id, { quiet, fromRoom } = {}) {
  id = LEGACY_SCENES[id] || id;
  const def = allScenes().find((s) => s.id === id) || CANVAS_SCENES[0];
  scenes.set(def);
  S.scene = def.id; persist();
  document.body.classList.toggle('tone-light', def.tone === 'light');
  document.body.classList.toggle('photo', def.kind !== 'canvas');
  $$('.theme').forEach((t) => t.classList.toggle('on', t.dataset.id === def.id));
  if (!quiet) sendStatusSoon();
  if (!quiet && !fromRoom && S.roomThemeSync && room.connected) { const m = sceneMsg(def); if (m) room.send(m); }
}

let thumbsMade = false;
function buildThemesPanel() {
  const p = $('#panel-themes');
  const file = h('input', { type: 'file', accept: 'image/*', hidden: true });
  file.addEventListener('change', () => { if (file.files[0]) addCustomImage(file.files[0]); file.value = ''; });
  const url = h('input', { class: 'field', placeholder: 'Or paste an image or YouTube link' });
  const addUrl = () => {
    const v = url.value.trim();
    if (!/^https?:\/\//i.test(v)) { toast('Paste a full image or YouTube link starting with https://'); return; }
    const yt = ytIdOf(v);
    if (!yt && /^https?:\/\/([\w-]+\.)*(youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(v)) { toast('Open the video itself on YouTube and copy that link'); return; }
    const had = yt && customScenes.find((x) => x.yt === yt);
    if (had) { url.value = ''; setScene(had.id); return; }
    const c = yt ? { id: `c${uid(6)}`, name: 'YouTube video', yt } : { id: `c${uid(6)}`, name: 'My image', url: v };
    customScenes.push(c); save('customScenes', customScenes); url.value = '';
    renderThemeGrids(); setScene(c.id);
  };
  url.addEventListener('keydown', (e) => { if (e.key === 'Enter') addUrl(); });
  p.append(
    panelHead('Themes'),
    h('h3', { text: 'Animated scenes' }), h('div', { class: 'theme-grid', id: 'grid-canvas' }),
    h('div', { class: 'theme-groups', id: 'grid-photo' }),
    h('h3', { text: 'Your own' }), h('div', { class: 'theme-grid', id: 'grid-custom' }),
    h('div', { class: 'row', style: { marginTop: '10px' } },
      h('button', { class: 'btn', html: `${icon('upload')}Upload`, onclick: () => file.click() }), url,
      h('button', { class: 'btn', text: 'Add', onclick: addUrl }), file),
  );
}

function themeTile(def, bg) {
  const t = h('button', { class: `theme${def.id === S.scene ? ' on' : ''}`, 'data-id': def.id, title: def.name, onclick: () => setScene(def.id) }, h('span', { text: def.name }));
  t.style.backgroundImage = `url("${bg}")`;
  if (def.custom) {
    t.append(h('span', {
      class: 'rm', html: icon('x'), title: 'Remove',
      onclick: (e) => {
        e.stopPropagation();
        customScenes = customScenes.filter((c) => c.id !== def.id); save('customScenes', customScenes);
        if (S.scene === def.id) setScene(CANVAS_SCENES[0].id);
        renderThemeGrids();
      },
    }));
  }
  return t;
}

const thumbCache = {};
function renderThemeGrids() {
  const gc = $('#grid-canvas'), gp = $('#grid-photo'), gu = $('#grid-custom');
  if (!gc) return;
  gc.innerHTML = ''; gp.innerHTML = ''; gu.innerHTML = '';
  for (const s of CANVAS_SCENES) gc.append(themeTile(s, thumbCache[s.id] ||= SceneRenderer.thumbnail(s)));
  for (const g of VIDEO_GROUPS) {
    const grid = h('div', { class: 'theme-grid' });
    for (const s of VIDEO_SCENES) if (s.group === g) grid.append(themeTile(s, s.thumb));
    gp.append(h('h3', { text: g }), grid);
    if (GROUP_CREDITS[g]) gp.append(h('p', { class: 'note credit', text: GROUP_CREDITS[g] }));
  }
  for (const c of customScenes) { const d = customDef(c); gu.append(themeTile(d, d.thumb)); }
  if (!customScenes.length) gu.append(h('p', { class: 'note', style: { gridColumn: '1 / -1' }, text: 'Upload a photo, or paste an image or YouTube link, to make it your background. YouTube videos play muted, on a loop.' }));
}

function addCustomImage(f) {
  const img = new Image();
  const reader = new FileReader();
  reader.onload = () => { img.src = reader.result; };
  img.onload = () => {
    const max = 2400;
    const k = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    let q = 0.85, data = c.toDataURL('image/jpeg', q);
    while (data.length > 1.6e6 && q > 0.4) { q -= 0.1; data = c.toDataURL('image/jpeg', q); }
    const entry = { id: `c${uid(6)}`, name: f.name.replace(/\.[^.]+$/, '').slice(0, 24) || 'My photo', url: data };
    customScenes.push(entry);
    if (!save('customScenes', customScenes)) {
      customScenes.pop();
      toast('That image is too big to keep — try a smaller one');
      return;
    }
    renderThemeGrids(); setScene(entry.id);
  };
  reader.readAsDataURL(f);
}

/* ================= stats ================= */
function buildStatsPanel() {
  $('#panel-stats').append(panelHead('Focus stats'), h('div', { id: 'stats-sync', class: 'stats-sync' }), h('div', { id: 'stats-body' }));
  renderSyncRow();
}

const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};

// whose tasks, focus log, timer and water these are, and whether they've reached their Google
// account yet (the same row sits in Focus stats, Tasks and Settings)
const SYNCED = 'tasks, focus log, timer and water';
function renderSyncRow() {
  for (const box of [$('#stats-sync'), $('#task-sync'), $('#settings-sync')]) if (box) syncRow(box);
}
function syncRow(box) {
  box.innerHTML = '';
  if (!syncAvailable()) return;
  const acct = logAccount();
  const busy = syncStatus.state === 'syncing';
  if (!acct) {
    box.append(
      h('p', { class: `sync-line${syncStatus.state === 'error' ? ' err' : ''}` }, h('span', { html: icon('cloud') }), 'Saved in this browser only.',
        h('a', { href: 'privacy.html', target: '_blank', rel: 'noopener', text: 'Privacy' }),
        syncStatus.state === 'error' ? h('span', { class: 'sub', text: syncStatus.error }) : null),
      h('button', {
        class: 'btn small', disabled: busy, title: `Keep your ${SYNCED} in your Google account so they follow you to any device. The same account signs you in to study rooms`,
        html: `${icon('cloud')}<span>${busy ? 'Connecting…' : 'Sync with Google'}</span>`,
        onclick: async () => { if (await signInSync()) toast(`Your ${SYNCED} now follow ${logAccount()?.email || 'your account'}`); },
      }),
    );
  } else {
    const at = lastSyncAt();
    const state = busy ? 'Syncing…'
      : syncStatus.state === 'error' ? syncStatus.error
        : hasUnsynced() ? (at ? `Synced ${ago(at)} · latest changes not uploaded yet` : 'Not synced yet')
          : `Synced ${ago(at)}`;
    box.append(
      h('p', { class: `sync-line${syncStatus.state === 'error' ? ' err' : ''}`, title: `Your ${SYNCED} are kept in ${acct.email}’s Google Drive, and you join study rooms as ${acct.email}` },
        h('span', { html: icon(hasUnsynced() || syncStatus.state === 'error' ? 'cloud' : 'cloud-check') }),
        h('span', { class: 'who', text: acct.email }), h('span', { class: 'sub', text: state })),
      h('div', { class: 'row' },
        h('button', { class: 'btn small', disabled: busy, html: `${icon('refresh-cw')}<span>Sync now</span>`, onclick: () => syncNow({ interactive: true }) }),
        h('button', {
          class: 'btn small', disabled: busy, html: `${icon('log-out')}<span>Sign out</span>`,
          title: `Stop syncing on this device and leave any study room. Your ${SYNCED} stay in your Google account`,
          onclick: signOutGoogle,
        })),
    );
  }
}
syncEvents.addEventListener('change', () => { renderSyncRow(); renderStats(); });

function renderStats() {
  const body = $('#stats-body');
  if (!body || !$('#panel-stats').classList.contains('open')) return;
  const s = statsSummary();
  const max = Math.max(30, ...s.last7.map((d) => d.min));
  const today = s.last7[6].day;
  body.innerHTML = '';
  body.append(
    h('div', { class: 'stat-tiles' },
      h('div', { class: 'tile' }, h('b', { text: fmtDuration(s.todayMin) }), h('span', { text: 'Focused today' })),
      h('div', { class: 'tile' }, h('b', { text: String(s.todaySessions) }), h('span', { text: 'Sessions today' })),
      h('div', { class: 'tile' }, h('b', { text: fmtDuration(s.weekMin) }), h('span', { text: 'Last 7 days' })),
      h('div', { class: 'tile' }, h('b', { text: `${s.streak} ${s.streak === 1 ? 'day' : 'days'}` }), h('span', { text: 'Streak' })),
    ),
    h('h3', { text: 'This week' }),
    h('div', { class: 'bars' }, ...s.last7.map((d) => h('div', { class: `bar${d.day === today ? ' today' : ''}`, title: `${d.label}: ${fmtDuration(d.min)}` },
      h('i', { style: { height: `${Math.max(2, (d.min / max) * 100)}%` }, 'data-v': d.min ? fmtDuration(d.min) : null }), h('span', { text: d.label })))),
    h('div', { class: 'row between', style: { marginTop: '16px', fontSize: '13.5px', color: 'var(--muted)' } },
      h('span', { text: `This month: ${fmtDuration(s.monthMin)}` }), h('span', { text: `All time: ${fmtDuration(s.totalMin)}` })),
    s.byTask.length ? h('h3', { text: 'By task · last 7 days' }) : null,
    s.byTask.length ? h('ul', { class: 'task-bars' }, ...s.byTask.map((r) => h('li', { title: `${r.task}: ${fmtDuration(r.min)} over ${r.n} ${r.n === 1 ? 'session' : 'sessions'}` },
      h('span', { class: 'tb-name', text: r.task }), h('b', { text: fmtDuration(r.min) }),
      h('i', { style: { width: `${Math.max(2, (r.min / s.byTask[0].min) * 100)}%` } })))) : null,
    h('h3', { text: 'Recent sessions' }),
    s.recent.length
      ? h('ul', { class: 'log-list' }, ...s.recent.map((r) => h('li', {},
        h('span', {}, h('b', { text: fmtDuration(r.min) }), r.task ? ` · ${r.task.slice(0, 34)}` : ''),
        h('span', { text: new Date(r.ts).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' }) }))))
      : h('p', { class: 'empty', text: 'Finish a focus session and it will show up here.' }),
  );
  if (room.connected) {
    for (const f of room.friends) {
      const fs = statuses.get(f.mid);
      if (fs) body.append(h('p', { class: 'note', style: { marginTop: '10px' }, text: `${nameOf(f)} has focused ${fmtDuration(fs.todayMin || 0)} today across ${fs.sessions || 0} ${fs.sessions === 1 ? 'session' : 'sessions'}.` }));
    }
  }
}

/* ================= settings ================= */
function buildSettingsPanel() {
  const p = $('#panel-settings');
  const row = (label, control, sub) => h('div', { class: 'set-row' }, h('label', {}, label, sub ? h('span', { class: 'sub', text: sub }) : null), control);
  const sel = (key, opts, after) => {
    const s = h('select', { class: 'field', 'data-key': key }, ...opts.map(([v, t]) => h('option', { value: v, text: t })));
    s.value = S[key];
    s.addEventListener('change', () => { S[key] = s.value; persist(); after?.(s.value); });
    return s;
  };
  const tog = (key, after) => { const t = toggleEl(S[key], (v) => { S[key] = v; persist(); after?.(v); }); t.dataset.key = key; return t; };
  const num = (key, min, max, after) => {
    const n = h('input', { type: 'number', class: 'field', min, max, value: S[key], 'data-key': key });
    n.addEventListener('change', () => {
      const v = Math.min(max, Math.max(min, Math.round(Number(n.value) || S[key])));
      n.value = v; S[key] = v; persist(); after?.();
    });
    return n;
  };
  const durInputs = {};
  const onDur = () => { S.preset = 'custom'; presetSel.value = 'custom'; timer.refreshDurations(); renderTimer(); };
  const presetSel = sel('preset', Object.entries(PRESETS).map(([k, v]) => [k, v.label]), (k) => {
    const pr = PRESETS[k];
    if (pr.focusMin) { for (const key of ['focusMin', 'shortMin', 'longMin']) { S[key] = pr[key]; durInputs[key].value = pr[key]; } persist(); timer.refreshDurations(); renderTimer(); }
  });
  for (const key of ['focusMin', 'shortMin', 'longMin']) durInputs[key] = num(key, 1, 180, onDur);

  const name = h('input', { class: 'field', value: S.name, placeholder: 'Your name', maxlength: 30, style: { width: '160px' } });
  name.addEventListener('input', () => { S.name = name.value.trim(); nameEl.textContent = S.name; persist(); announceName(); });

  const alertTest = h('button', { class: 'btn small', text: 'Test', onclick: () => sound.alert(S.alert, S.alertVolume) });
  const alertVol = h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: S.alertVolume, style: { width: '140px' } });
  rangeFill(alertVol);
  alertVol.addEventListener('input', () => { S.alertVolume = Number(alertVol.value); rangeFill(alertVol); persist(); });

  const fileIn = h('input', { type: 'file', accept: 'application/json', hidden: true });
  fileIn.addEventListener('change', async () => {
    try {
      const data = JSON.parse(await fileIn.files[0].text());
      if (data.settings) save('settings', data.settings);
      if (Array.isArray(data.tasks)) storeTasks(data.tasks); // into the signed-in account's list, if any
      if (Array.isArray(data.log)) setLog(mergeLogs(getLog(), data.log));
      if (data.customScenes) save('customScenes', data.customScenes);
      location.reload();
    } catch { toast('That file isn’t a focusroom backup'); }
  });

  p.append(
    panelHead('Settings'),
    ...(syncAvailable() ? [
      h('h3', { text: 'Google account' }),
      h('p', { class: 'note', text: `One sign-in for everything: your ${SYNCED} follow your Google account to your other devices, and you join study rooms with it.` }),
      h('div', { id: 'settings-sync', class: 'stats-sync' }),
    ] : []),
    h('h3', { text: 'General' }),
    row('Your name', name),
    row('24-hour clock', tog('clock24', renderClock)),
    row('Show seconds', tog('showSeconds', renderClock)),
    row('Show quote', tog('showQuote', renderQuote)),
    row('Auto-hide controls', tog('autoHide'), 'In ambient mode and while a timer runs'),
    ...(popoutSupported() ? [
      row('Keep the timer on top', toggleEl(pinOn(), (v) => { S.pinOnStart = v; persist(); }), 'Press Start and the timer pops out into a small window that stays above your other apps'),
      row('Pop out the timer', tog('autoPopout', setAutoPopout), 'When you switch tabs, if your browser allows it'),
    ] : []),
    h('div', { class: 'set-row', id: 'install-row', hidden: !installEvt },
      h('label', {}, 'Install as an app', h('span', { class: 'sub', text: 'Its own window and icon, with the timer kept on top while you work' })),
      h('button', { class: 'btn small', html: `${icon('download')}Install`, onclick: installApp })),
    h('h3', { text: 'Timer' }),
    row('Timer type', sel('timerType', [['pomodoro', 'Pomodoro'], ['countdown', 'Countdown'], ['stopwatch', 'Stopwatch']], (v) => { timer.setType(v); renderTimer(); })),
    row('Preset', presetSel),
    h('div', { class: 'grid-3', style: { margin: '8px 0' } },
      h('label', {}, 'Focus (min)', durInputs.focusMin), h('label', {}, 'Short break', durInputs.shortMin), h('label', {}, 'Long break', durInputs.longMin)),
    row('Long break every', num('longEvery', 1, 12, () => { renderTimer(); }), 'focus sessions'),
    row('Countdown length', num('countdownMin', 1, 600, () => { timer.refreshDurations(); renderTimer(); }), 'minutes'),
    row('Auto-start breaks', tog('autoBreaks')),
    row('Auto-start focus', tog('autoFocus')),
    row('Session tally', sel('tally', [['dot', '● Dots'], ['tomato', '🍅 Tomatoes'], ['star', '★ Stars'], ['heart', '♥ Hearts']], renderTimer)),
    h('h3', { text: 'Alerts' }),
    row('Alert sound', h('span', { class: 'row' }, sel('alert', ALERTS), alertTest)),
    row('Alert volume', alertVol),
    row('Desktop notification', tog('notify', async (v) => {
      if (v && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
    }), 'When the tab is in the background'),
    h('h3', { text: 'Your buddy' }),
    row('Cheer when a session ends', tog('buddyCheer'), 'She runs in with a flying kiss, a hug or a wink'),
    row('Water reminders', tog('waterRemind', (v) => buddy.setWater(v)), 'She brings you a glass of water every 15–20 minutes'),
    row('A glass of water is', num('glassMl', 50, 1000), 'ml: what “I had a glass” adds to your water bar'),
    row('Keep her on screen', tog('buddyStay', () => buddy.render()), 'Otherwise she only comes by to cheer and bring water'),
    row('Where she stands', h('span', { class: 'row' },
      h('button', { class: 'btn small', text: 'Move her', onclick: () => { openPanel(null); buddy.placeHer(); } })), 'Drag her anywhere on the screen, any time'),
    row('See her now', h('span', { class: 'row' },
      h('button', { class: 'btn small', text: 'Cheer', onclick: () => { openPanel(null); buddy.cheer(); } }),
      h('button', { class: 'btn small', text: 'Water', onclick: () => { openPanel(null); buddy.water(); } }))),
    h('h3', { text: 'Study room' }),
    row('Sync timers', tog('roomSyncDefault', () => renderRoom()), 'Start, pause and skip together when friends join your room'),
    row('Sync themes', tog('roomThemeSync', () => renderRoom()), 'Your theme changes go to the room, and friends’ come to you'),
    row('Friends’ soundboard', tog('friendSounds'), 'Hear the quacks, air horns and pings friends send from the room tab at the top (at the alert volume)'),
    h('h3', { text: 'Your data' }),
    h('p', { class: 'note', text: 'Themes, sounds and the rest of your settings are saved in this browser only. Back them up to move them to another device. Your tasks, focus log, timer (with its settings) and water can follow your Google account: press Sync with Google above.' }, ' ', h('a', { href: 'privacy.html', target: '_blank', rel: 'noopener', text: 'Privacy' })),
    h('div', { class: 'row', style: { flexWrap: 'wrap' } },
      h('button', {
        class: 'btn small', text: 'Export backup', onclick: () => {
          const blob = new Blob([JSON.stringify({ settings: S, tasks, log: getLog(), customScenes }, null, 1)], { type: 'application/json' });
          const a = h('a', { href: URL.createObjectURL(blob), download: `focusroom-backup-${new Date().toISOString().slice(0, 10)}.json` });
          a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        },
      }),
      h('button', { class: 'btn small', text: 'Import backup', onclick: () => fileIn.click() }), fileIn,
      h('button', {
        class: 'btn small danger', text: 'Reset everything', onclick: () => {
          if (!confirm('Erase all settings, tasks and stats in this browser?')) return;
          Object.keys(localStorage).filter((k) => k.startsWith('focusroom:')).forEach((k) => localStorage.removeItem(k));
          location.reload();
        },
      })),
    h('p', { class: 'note', style: { marginTop: '14px' }, html: 'Shortcuts: <b>Space</b> start/pause · <b>R</b> reset · <b>N</b> skip · <b>1 2 3</b> modes · <b>T</b> tasks · <b>S</b> sounds · <b>M</b> music · <b>B</b> themes · <b>G</b> room · <b>V</b> mute · <b>D</b> deafen (in a call) · <b>F</b> full screen · <b>Q</b> big quote' }),
  );
}

/* ================= study room ================= */
let syncOn = false;
let negotiated = false;
const statuses = new Map(); // member id -> their latest status
let unread = 0;
const chatLog = [];
let myToken = null;   // our Google ID token for the current room (bound to it by nonce)
let pending = null;   // {code, secret} waiting for sign-in
let roomAllow = [];   // optional: only these Google accounts may join
let roomNonce = '';
let needReauth = false;
const MAX_LOCK = 5;

/* ---- voice ---- */
const volumes = load('voiceVolumes', {}); // Google sub -> 0…1
const volumeOf = (mid) => { const m = room.members.get(mid); const v = m && Object.hasOwn(volumes, m.sub) ? volumes[m.sub] : 1; return typeof v === 'number' && v >= 0 && v <= 1 ? v : 1; };
const voiceDevices = load('voiceDevices', {}); // {in, out}: chosen microphone / speaker ids
const voice = new Voice(room, { getVolume: volumeOf, input: voiceDevices.in, output: voiceDevices.out });
let devOpen = false; // microphone & speaker pickers showing?
const devBox = h('div', { class: 'vdev' }); // kept across re-renders so an open picker isn't rebuilt under you
const saveVolumes = debounce(() => save('voiceVolumes', volumes), 400);

/* ---- strict validation of everything a friend sends ---- */
const PHASES = new Set(['focus', 'short', 'long', 'countdown', 'stopwatch']);
const TYPES = new Set(['pomodoro', 'countdown', 'stopwatch']);
const MODES = new Set(['home', 'focus', 'ambient']);
const REACTS = ['👋', '🔥', '💪', '☕', '🎉', '❤️'];
const MAX_MS = 24 * 3600e3;
const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
// one budget per person, so one chatty friend can't use up everyone else's
const throttle = (ms) => { const last = new Map(); return (key = '') => { const n = Date.now(); if (n - (last.get(key) || 0) < ms) return false; last.set(key, n); return true; }; };
const allowReact = throttle(600), allowSfx = throttle(900), allowEvent = throttle(1500), allowChat = throttle(250), allowTimerToast = throttle(1200), allowScene = throttle(5000), allowLostToast = throttle(8000), allowVoiceToast = throttle(4000);

function cleanSnap(s) {
  if (!s || typeof s !== 'object' || !TYPES.has(s.type) || !PHASES.has(s.phase)) return null;
  if (s.type === 'pomodoro' ? !['focus', 'short', 'long'].includes(s.phase) : s.phase !== s.type) return null;
  const totalMs = num(s.totalMs, 0, MAX_MS), remainingMs = num(s.remainingMs, 0, MAX_MS), sw = num(s.swElapsedMs, 0, MAX_MS);
  if (totalMs == null || remainingMs == null || sw == null) return null;
  return { type: s.type, phase: s.phase, running: s.running === true, totalMs, remainingMs: Math.min(remainingMs, totalMs || remainingMs), swElapsedMs: sw, cycle: (num(s.cycle, 0, 12) ?? 0) | 0 };
}

function cleanStatus(m) {
  if (!TYPES.has(m.type) || !PHASES.has(m.phase)) return null;
  const totalMs = num(m.totalMs, 0, MAX_MS), value = num(m.value, 0, MAX_MS);
  if (totalMs == null || value == null) return null;
  return {
    mode: MODES.has(m.mode) ? m.mode : 'home', type: m.type, phase: m.phase, running: m.running === true, value, totalMs,
    task: str(m.task, 200), todayMin: num(m.todayMin, 0, 1440) ?? 0, sessions: (num(m.sessions, 0, 500) ?? 0) | 0, at: Date.now(),
  };
}

function friendValue(fs) {
  const age = Date.now() - fs.at + room.latency;
  if (fs.type === 'stopwatch') return fs.value + (fs.running ? age : 0);
  return fs.running ? Math.max(0, fs.value - age) : fs.value;
}

function friendActivity(fs) {
  if (!fs) return ['Saying hello…', ''];
  const v = friendValue(fs);
  if (fs.type === 'stopwatch') return fs.running ? ['Focusing', fmtTimer(v)] : ['Taking it easy', ''];
  if (fs.running) {
    if (fs.phase === 'focus' || fs.type === 'countdown') return ['Focusing', fmtTimer(v)];
    return [fs.phase === 'long' ? 'On a long break' : 'On a short break', fmtTimer(v)];
  }
  if (fs.value < fs.totalMs) return [`Paused · ${PHASE_NAMES[fs.phase]}`, fmtTimer(v)];
  return [fs.mode === 'ambient' ? 'Relaxing in ambient mode' : 'Taking it easy', ''];
}

function statusPayload() {
  const st = timer.state;
  const sum = statsSummary();
  return {
    t: 'status', mode: S.mode, type: st.type, phase: st.phase, running: st.running, value: timer.value(), totalMs: st.totalMs,
    task: currentTask()?.text || '', todayMin: sum.todayMin, sessions: sum.todaySessions,
  };
}
function sendStatus(to) { if (room.connected) room.send(statusPayload(), to); }
const sendStatusSoon = debounce(() => sendStatus(), 250);
setInterval(() => sendStatus(), 10000);

function setSync(on, { announce = true, snap, quiet } = {}) {
  syncOn = on;
  if (announce && room.connected) room.send({ t: 'sync', on, snap: on ? (snap || timer.snapshot()) : undefined, quiet: quiet || undefined });
  renderRoom();
}

/** the room's anchor settles timer sync: once with the first person in, then brings each newcomer up to date */
function negotiateSync(mid) {
  if (room.role !== 'host' || !room.members.has(mid)) return;
  if (negotiated) {
    room.send(syncOn ? { t: 'sync', on: true, snap: timer.snapshot() } : { t: 'sync', on: false, quiet: true }, mid);
    return;
  }
  const fs = statuses.get(mid);
  if (!fs) return; // wait for their first status
  negotiated = true;
  if (syncOn) { setSync(true); return; } // we just took over as anchor: keep the room as it was
  if (!S.roomSyncDefault) { setSync(false, { quiet: true }); return; }
  if (!timer.state.running && fs.running) {
    // they're mid-session and we're not: follow their timer
    syncOn = true;
    room.send({ t: 'sync', on: true, lead: mid });
    renderRoom();
  } else setSync(true);
}

function addChat(entry) {
  chatLog.push(entry);
  if (chatLog.length > 200) chatLog.shift();
  renderChat();
}

/* when timers are synced everyone finishes at once: collect those into one toast */
const doneBatch = [];
let doneT = null;
function friendFinished(name, minutes) {
  if (!doneBatch.includes(name)) doneBatch.push(name);
  clearTimeout(doneT);
  doneT = setTimeout(() => {
    toast(`🎉 ${listNames(doneBatch.splice(0))} finished a ${fmtDuration(minutes)} focus session`);
    floatEmoji('🎉', 3);
  }, 1500);
}

/* ---- Google sign-in, bound to one room ---- */
const tokenKey = (code) => `focusroom:token:${code}`;
function tokenFor(code, nonce) {
  let t = myToken;
  if (!t) { try { t = sessionStorage.getItem(tokenKey(code)); } catch { t = null; } }
  try { if (t && tokenTtl(t) > 60 && decodeJwt(t).payload.nonce === nonce) return t; } catch { /* bad token */ }
  return null;
}
const me = () => (myToken ? profileFromToken(myToken) : null);

room.getToken = () => (myToken && tokenTtl(myToken) > 30 ? myToken : null);
room.verifyPeer = (token) => verifyIdToken(token, { nonce: roomNonce, allow: roomAllow });

function onSignedIn(token) {
  try { if (decodeJwt(token).payload.nonce !== roomNonce) { toast('That sign-in was for a different room — please try again'); return; } } catch { return; }
  myToken = token;
  try { sessionStorage.setItem(tokenKey(pending?.code || room.code), token); } catch { /* private mode */ }
  // one Google account for everything: rooms, and what syncs (tasks, focus log, timer, water)
  const who = profileFromToken(token);
  if (who?.email && adoptAccount(who)) toast(`Signed in as ${who.email}. Press Sync now in Tasks or Focus stats to bring in that account’s tasks and focus log`, { timeout: 7000 });
  if (pending) { const p = pending; pending = null; enterRoom(p.code, p.secret); }
  else if (needReauth) { needReauth = false; room.setToken(); }
  renderRoom();
}

async function mountSignIn(el) {
  if (!el) return;
  setSignInHint(logAccount()?.email);
  try { await renderSignIn(el, roomNonce, onSignedIn); } catch (e) {
    el.innerHTML = '';
    el.append(h('p', { class: 'note', text: e.message || 'Google sign-in couldn’t load. Check your connection and try again.' }));
  }
}

async function startRoom(code, secret) {
  if (!authConfigured()) { toast('Google sign-in isn’t set up yet, so rooms are off'); openPanel('room'); return; }
  voice.reset();
  room.leave(true);
  roomNonce = await sha256b64u(roomNonceInput(code, secret));
  const saved = load('lastRoom', null);
  roomAllow = saved && saved.code === code && Array.isArray(saved.allow) ? saved.allow.filter((e) => typeof e === 'string').slice(0, MAX_LOCK) : [];
  save('lastRoom', { code, secret, allow: roomAllow });
  setUrlInvite(code, secret);
  const t = tokenFor(code, roomNonce);
  if (t) { myToken = t; enterRoom(code, secret); return; }
  myToken = null;
  pending = { code, secret };
  if (openId !== 'room') openPanel('room');
  renderRoom();
  // already signed in to sync: Google can often sign you in to the room with that account at once
  if (logAccount()) { setSignInHint(logAccount().email); promptSignIn(roomNonce, onSignedIn).catch(() => {}); }
}

function enterRoom(code, secret) {
  statuses.clear(); negotiated = false; syncOn = false; chatLog.length = 0; unread = 0; needReauth = false;
  room.join(code, secret);
  renderRoom(); renderChat();
}

function leaveRoom() {
  voice.reset();
  room.leave();
  pending = null; statuses.clear(); syncOn = false; needReauth = false;
  setUrlInvite('');
  renderRoom(); updateChip();
}

/** one sign-out for everything: leaves the room and stops syncing on this device */
async function signOutGoogle() {
  if (room.connected || pending) leaveRoom();
  myToken = null;
  try { Object.keys(sessionStorage).filter((k) => k.startsWith('focusroom:token:')).forEach((k) => sessionStorage.removeItem(k)); } catch { /* noop */ }
  signOut();
  renderRoom();
  const had = !!logAccount();
  const { kept } = await signOutSync();
  toast(kept ? 'Signed out. Some changes hadn’t uploaded yet, so they’re kept here and will sync next time you sign in'
    : had ? 'Signed out. Your tasks, focus log, timer and water are safe in your Google account' : 'Signed out of Google on focusroom');
}

function inviteLink() {
  return `${location.origin}${location.pathname}#r=${room.code || pending?.code}.${room.secret || pending?.secret}`;
}

function setUrlInvite(code, secret) {
  const u = new URL(location.href);
  u.searchParams.delete('room'); // links from the old, unencrypted version
  u.hash = code ? `r=${code}.${secret}` : '';
  history.replaceState(null, '', u.pathname + u.search + u.hash);
}

/* ---- desktop notifications (friend joins / starts a call while you're in another tab) ---- */
const notifySupported = () => 'Notification' in window;
let notifyOn = notifySupported() && load('roomNotify', false) && Notification.permission === 'granted';
let swReg = null;
function registerNotifySW() {
  if (swReg || !('serviceWorker' in navigator)) return Promise.resolve(swReg);
  return navigator.serviceWorker.register('sw.js').then((r) => (swReg = r)).catch(() => null);
}
if (notifyOn) registerNotifySW();
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.t !== 'notify-click') return;
  if (e.data.tag === 'ring' && inRing) { if (e.data.action === 'join') answerRing(); else if (e.data.action === 'decline') declineRing(); }
  if (openId !== 'room') openPanel('room');
});
async function setNotify(on) {
  if (on) {
    if (!notifySupported()) { toast('This browser can’t show notifications'); return false; }
    const perm = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (perm !== 'granted') { toast('Notifications are blocked for this site — allow them in your browser’s site settings'); return false; }
    await registerNotifySW();
  }
  notifyOn = on;
  save('roomNotify', on);
  if (on) toast('You’ll get a notification when a friend joins or starts a call');
  return on;
}
async function roomNotify(title, body, tag) {
  if (!notifyOn) return;
  return showNote(title, { body, tag });
}
const pageFocused = () => document.visibilityState === 'visible' && document.hasFocus();
/** a system notification, only when you're not looking at the page (otherwise the toast/card is enough) */
async function showNote(title, extra) {
  if (!notifySupported() || Notification.permission !== 'granted' || pageFocused()) return;
  const opts = { renotify: !!extra.tag, icon: 'favicon.svg', badge: 'favicon.svg', ...extra };
  try {
    const reg = swReg || (await registerNotifySW()) || (await navigator.serviceWorker?.getRegistration());
    if (reg) { await reg.showNotification(title, opts); return; }
  } catch (e) { netLog('notification failed', e?.message || e); }
  try {
    delete opts.actions; // only service-worker notifications can have buttons
    const n = new Notification(title, opts);
    n.onclick = () => { window.focus(); n.close(); if (openId !== 'room') openPanel('room'); };
  } catch { /* phones without a service worker: nothing we can do */ }
}

/* ---- ringing: call friends who are in the room but not in voice ---- */
const RING_MS = 30000;
const ringtone = new Ringtone();
const allowRingIn = throttle(6000);
let outRing = null; // { id, pending: Set<mid>, timer }
let inRing = null;  // { id, mid, timer }

function ringable() { return room.friends.filter((f) => !voice.remote.get(f.mid)?.on).map((f) => f.mid); }

function ringFriends(mids = ringable()) {
  if (!room.connected) { toast('Nobody else is in the room right now'); return; }
  mids = mids.filter((m) => room.members.has(m) && !voice.remote.get(m)?.on);
  if (!mids.length) { toast('Everyone here is already in the call'); return; }
  endOutRing('replaced');
  const id = uid(10);
  outRing = { id, pending: new Set(mids), timer: setTimeout(() => endOutRing('timeout'), RING_MS) };
  for (const m of mids) room.send({ t: 'ring', id }, m);
  ringtone.start('out');
  // you're ringing them into a call, so you wait in it
  if (!voice.inCall && !voice.joining && voiceSupported()) voice.join();
  renderRingCard();
  renderVoice(); updateFriendCard();
}

function endOutRing(why) {
  if (!outRing) return;
  const r = outRing;
  outRing = null;
  clearTimeout(r.timer);
  ringtone.stop();
  if (r.pending.size && why !== 'done') for (const m of r.pending) room.send({ t: 'ring-stop', id: r.id, why: why === 'timeout' ? 'timeout' : 'cancel' }, m);
  if (why === 'timeout' && r.pending.size) toast(`No answer from ${listNames([...r.pending].map((m) => nameOf(room.members.get(m))).filter(Boolean)) || 'your friend'}`);
  renderRingCard();
  renderVoice(); updateFriendCard();
}

function ringAnswered(mid, how) {
  if (!outRing?.pending.has(mid)) return;
  outRing.pending.delete(mid);
  const who = nameOf(room.members.get(mid));
  if (how === 'decline') toast(`${who} can’t talk right now`);
  else if (how === 'join') toast(`${who} is joining 🎙️`);
  if (!outRing.pending.size) endOutRing('done'); else renderRingCard();
}

function onRing(msg, from) {
  if (typeof msg.id !== 'string' || msg.id.length > 16) return;
  if (voice.inCall || voice.joining) { room.send({ t: 'ring-reply', id: msg.id, ans: 'in-call' }, from.mid); return; }
  if (inRing && inRing.mid !== from.mid) return; // already being rung by someone else
  if (!inRing && !allowRingIn(from.mid)) return;
  clearTimeout(inRing?.timer);
  inRing = { id: msg.id, mid: from.mid, timer: setTimeout(() => missedRing(), RING_MS + 2000) };
  ringtone.start('in');
  const who = nameOf(from);
  // in a background tab the phone won't play our ringtone, so the notification itself buzzes and beeps
  showNote(`📞 ${who} is calling you`, {
    body: 'They’re waiting for you in the study room’s voice call', tag: 'ring', requireInteraction: true,
    silent: false, vibrate: [400, 200, 400, 200, 400, 200, 400],
    actions: [{ action: 'join', title: 'Join voice' }, { action: 'decline', title: 'Not now' }],
  });
  renderRingCard();
}

function closeIncoming() {
  if (!inRing) return;
  clearTimeout(inRing.timer);
  inRing = null;
  ringtone.stop();
  navigator.serviceWorker?.getRegistration()
    .then((r) => r?.getNotifications({ tag: 'ring' }))
    .then((ns) => ns?.forEach((n) => n.close()))
    .catch(() => {});
  renderRingCard();
}

function missedRing() {
  if (!inRing) return;
  const who = nameOf(room.members.get(inRing.mid));
  closeIncoming();
  addChat({ sys: `Missed call from ${who}` });
  toast(`📞 Missed call from ${who}`, { action: { label: 'Join voice', fn: joinVoice }, timeout: 9000 });
}

function answerRing() {
  if (!inRing) return;
  room.send({ t: 'ring-reply', id: inRing.id, ans: 'join' }, inRing.mid);
  closeIncoming();
  joinVoice();
}

function declineRing() {
  if (!inRing) return;
  room.send({ t: 'ring-reply', id: inRing.id, ans: 'decline' }, inRing.mid);
  closeIncoming();
}

function renderRingCard() {
  let card = $('#ring-card');
  if (!inRing && !outRing) { card?.remove(); return; }
  if (!card) { card = h('div', { id: 'ring-card', role: 'alertdialog', 'aria-live': 'assertive' }); document.body.append(card); }
  card.innerHTML = '';
  if (inRing) {
    const f = room.members.get(inRing.mid);
    card.className = 'glass ring-card incoming';
    card.append(
      h('div', { class: 'ring-av' }, f ? avatarEl(f, 'lg') : null),
      h('div', { class: 'ring-txt' }, h('b', { text: `${nameOf(f)} is calling you` }), h('span', { class: 'muted', text: 'They’re waiting in the voice call' })),
      h('div', { class: 'ring-btns' },
        h('button', { class: 'btn solid small', id: 'ring-answer', html: `${icon('phone')}Join voice`, onclick: answerRing }),
        h('button', { class: 'btn small', id: 'ring-decline', text: 'Not now', onclick: declineRing })));
  } else {
    const names = listNames([...outRing.pending].map((m) => nameOf(room.members.get(m))).filter(Boolean));
    card.className = 'glass ring-card outgoing';
    card.append(
      h('div', { class: 'ring-av pulse', html: icon('bell-ring') }),
      h('div', { class: 'ring-txt' }, h('b', { text: `Ringing ${names}…` }), h('span', { class: 'muted', text: 'They’ll hear a ringtone and get a notification' })),
      h('div', { class: 'ring-btns' }, h('button', { class: 'btn small', id: 'ring-cancel', text: 'Cancel', onclick: () => endOutRing('cancel') })));
  }
}

/* ---- room events ---- */
document.addEventListener('visibilitychange', () => {
  netLog('page', document.visibilityState);
  // the phone paused our audio while the tab was hidden: start the ring again now you can hear it
  if (document.visibilityState === 'visible' && ringtone.ringing) ringtone.start(ringtone.ringing);
});
// keep the ringtone's audio unlocked so a ring can make sound without a tap (phones)
for (const ev of ['pointerdown', 'touchend', 'keydown']) addEventListener(ev, () => ringtone.unlock(), { capture: true, passive: true });
addEventListener('online', () => netLog('network online'));
addEventListener('offline', () => netLog('network offline'));
navigator.connection?.addEventListener?.('change', () => netLog('network changed', navigator.connection.type || '', navigator.connection.effectiveType || ''));
let stateSince = Date.now();
function updateRoomHint() {
  const el = $('#room-hint');
  if (!el) return;
  const waiting = ['connecting', 'reconnecting', 'verifying'].includes(room.state);
  const blocked = waiting && room.linkFails >= 2;
  el.hidden = !(blocked || (waiting && Date.now() - stateSince > 15000));
  el.textContent = blocked
    ? 'Found the room, but this network won’t let your devices connect directly (common on Wi-Fi with “client isolation”, guest, office or campus networks). Try mobile data, or turn off a VPN or ad-blocker’s “WebRTC protection” for this site.'
    : 'Taking a while? A VPN (including Opera’s built-in one), an ad-blocker’s “WebRTC protection”, or a strict network can block rooms. Turn those off for this site, or try Edge or Chrome.';
}
room.on('linkfail', () => updateRoomHint());
room.on('state', (st) => {
  stateSince = Date.now();
  if (st !== 'connected') negotiated = false;
  renderRoom(); updateChip();
});
room.on('member', (m, first) => {
  if (first) {
    toast(`${nameOf(m)} joined · verified Google account 🔒`);
    roomNotify(`${nameOf(m)} joined your study room`, 'Verified Google account · end-to-end encrypted', `join-${m.mid}`);
    addChat({ sys: `${m.name} joined` });
    floatEmoji('👋', 3);
  }
  sendStatus(m.mid);
  if (negotiated) negotiateSync(m.mid);
  renderRoom(); updateChip();
});
room.on('member-left', (m, reason) => {
  statuses.delete(m.mid);
  if (inRing?.mid === m.mid) closeIncoming();
  if (outRing?.pending.has(m.mid)) { outRing.pending.delete(m.mid); if (!outRing.pending.size) endOutRing('done'); else renderRingCard(); }
  if (!room.members.size) negotiated = false;
  // we left, the room stopped, or we removed them ourselves: nothing to announce
  if (['left-room', 'stopped', 'denied', 'replaced'].includes(reason)) { renderRoom(); updateChip(); return; }
  if (reason === 'left') { toast(`${nameOf(m)} left the room`); addChat({ sys: `${m.name} left` }); }
  else if (allowLostToast()) toast(room.state === 'connected' ? `Lost connection to ${nameOf(m)}` : 'Lost the connection — reconnecting…');
  renderRoom(); updateChip();
});
room.on('need-token', () => {
  needReauth = true;
  toast('Your Google sign-in expired — sign in again to reconnect');
  setSignInHint(logAccount()?.email || me()?.email);
  promptSignIn(roomNonce, onSignedIn).catch(() => {});
  if (openId !== 'room') openPanel('room');
  renderRoom();
});
const REJECT_TEXT = {
  badkey: 'Blocked a connection that didn’t have your full invite link',
  'not-allowed': 'Blocked someone who isn’t on your room lock',
};
room.on('rejected', (reason) => {
  if (String(reason).startsWith('by-peer-')) { toast('The other person’s room settings didn’t let you in'); return; }
  toast(REJECT_TEXT[reason] || 'Blocked a connection that failed the Google sign-in check');
});

const TIMER_VERBS = { start: 'started', pause: 'paused', skip: 'skipped to the next session on', reset: 'reset', phase: 'switched', type: 'changed', length: 'set a new length on' };
room.on('message', (msg, from) => {
  if (!from) return;
  const who = nameOf(from);
  switch (msg.t) {
    case 'status': {
      const c = cleanStatus(msg);
      if (!c) return;
      const firstStatus = !statuses.has(from.mid);
      statuses.set(from.mid, c);
      if (firstStatus && !negotiated) negotiateSync(from.mid);
      updateFriendCard(); updateChip();
      break;
    }
    case 'sync': {
      if (typeof msg.on !== 'boolean') return;
      const snap = msg.snap === undefined ? null : cleanSnap(msg.snap);
      if (msg.snap !== undefined && !snap) return;
      const was = syncOn;
      syncOn = msg.on;
      if (snap && syncOn) timer.apply(snap, room.latency);
      if (msg.lead === room.mid && syncOn) room.send({ t: 'timer', snap: timer.snapshot(), action: 'sync' });
      const announce = (negotiated || room.role === 'guest') && !(msg.quiet && !syncOn) && was !== syncOn;
      if (announce) toast(syncOn ? `Timers synced with ${room.friends.length > 1 ? 'the room' : who}` : `${who} turned timer sync off`);
      negotiated = true;
      renderRoom();
      break;
    }
    case 'timer': {
      if (!syncOn) break;
      const snap = cleanSnap(msg.snap);
      if (!snap) break;
      timer.apply(snap, room.latency);
      if (TIMER_VERBS[msg.action] && Object.hasOwn(TIMER_VERBS, msg.action) && allowTimerToast()) toast(`${who} ${TIMER_VERBS[msg.action]} the timer`, { timeout: 2600 });
      break;
    }
    case 'chat': {
      const text = str(msg.text, 500).trim();
      if (!text || !allowChat(from.mid)) break;
      addChat({ who: 'them', name: who, mid: from.mid, text });
      if (!$('#panel-room').classList.contains('open')) {
        unread++;
        toast(`${who}: ${text.slice(0, 80)}`, { action: { label: 'Reply', fn: () => openPanel('room') } });
      }
      updateRoomDot();
      break;
    }
    case 'react':
      if (REACTS.includes(msg.emoji) && allowReact(from.mid)) { floatEmoji(msg.emoji, REACT_BURST(), { spread: true }); toast(`${who} sent ${msg.emoji}`, { timeout: 2600 }); }
      break;
    case 'sfx': { // a friend's soundboard sound
      const fx = SFX.find(([id]) => id === msg.id);
      if (!fx || !allowSfx(from.mid)) break;
      if (S.friendSounds) sound.sfx(fx[0], S.alertVolume);
      floatEmoji(fx[1], 6, { spread: true });
      toast(`${fx[1]} ${who} ${fx[3]}`, { timeout: 2600 });
      break;
    }
    case 'event':
      if (!allowEvent(from.mid)) break;
      if (msg.kind === 'complete') friendFinished(who, num(msg.minutes, 0, 600) ?? 0);
      if (msg.kind === 'task') toast(`✅ ${who} finished “${str(msg.text, 40)}”`);
      break;
    case 'scene': {
      if (!allowScene(from.mid)) break;
      const sid = typeof msg.id === 'string' ? (LEGACY_SCENES[msg.id] || msg.id) : null;
      const builtIn = sid ? [...CANVAS_SCENES, ...VIDEO_SCENES].find((s) => s.id === sid) : null;
      if (builtIn) {
        if (builtIn.id === S.scene) break;
        if (S.roomThemeSync) { setScene(builtIn.id, { fromRoom: true }); toast(`${who} switched the theme to “${builtIn.name}”`, { timeout: 3000 }); break; }
        toast(`${who} shared the “${builtIn.name}” theme`, { action: { label: 'Use it', fn: () => setScene(builtIn.id) }, timeout: 8000 });
        break;
      }
      // a YouTube video someone added as their own background
      const yt = typeof msg.yt === 'string' && YT_ID.test(msg.yt) ? msg.yt : null;
      if (yt) {
        const mine = () => customScenes.find((x) => x.yt === yt);
        const useIt = (opts) => {
          let c = mine();
          if (!c) { c = { id: `c${uid(6)}`, name: str(msg.name, 30) || 'YouTube video', yt }; customScenes.push(c); save('customScenes', customScenes); renderThemeGrids(); }
          if (c.id !== S.scene) setScene(c.id, opts);
        };
        if (mine()?.id === S.scene) break;
        if (S.roomThemeSync) { useIt({ fromRoom: true }); toast(`${who} switched to a YouTube background`, { timeout: 3000 }); break; }
        toast(`${who} shared a YouTube background`, { timeout: 8000, action: { label: 'Use it', fn: () => useIt() } });
        break;
      }
      const url = str(msg.url, 2048);
      if (/^https:\/\/[^\s"'()\\<>]+$/.test(url)) {
        let host = '';
        try { host = new URL(url).hostname; } catch { break; }
        const useIt = (opts) => {
          let c = customScenes.find((x) => x.url === url);
          if (!c) { c = { id: `c${uid(6)}`, name: str(msg.name, 30) || 'Shared', url }; customScenes.push(c); save('customScenes', customScenes); renderThemeGrids(); }
          if (c.id !== S.scene) setScene(c.id, opts);
        };
        if (S.roomThemeSync) {
          if (customScenes.find((x) => x.url === url)?.id === S.scene) break;
          useIt({ fromRoom: true }); toast(`${who} switched to a background from ${host}`, { timeout: 3000 }); break;
        }
        toast(`${who} shared a background from ${host}`, { timeout: 8000, action: { label: 'Use it', fn: () => useIt() } });
      }
      break;
    }
    case 'voice': {
      const before = voice.remote.get(from.mid)?.on === true;
      const callWasEmpty = voice.others.length === 0 && !voice.inCall;
      voice.handle(msg, from);
      if (msg.on === true) ringAnswered(from.mid, 'joined');
      if (msg.on === true && !before && !voice.inCall && !voice.joining) {
        roomNotify(callWasEmpty ? `🎙️ ${who} started a call` : `🎙️ ${who} joined the call`, 'Open the study room to join voice', `voice-${from.mid}`);
      }
      if (msg.on === true && !before && !voice.inCall && !voice.joining && allowVoiceToast(from.mid)) {
        toast(`🎙️ ${who} joined voice`, { action: { label: 'Join', fn: joinVoice }, timeout: 7000 });
      }
      break;
    }
    case 'rtc':
      voice.handle(msg, from);
      break;
    case 'ring':
      onRing(msg, from);
      break;
    case 'ring-stop':
      if (inRing && inRing.mid === from.mid && inRing.id === msg.id) { if (msg.why === 'timeout') missedRing(); else closeIncoming(); }
      break;
    case 'ring-reply':
      if (outRing && outRing.id === msg.id && ['join', 'decline', 'in-call'].includes(msg.ans)) ringAnswered(from.mid, msg.ans);
      break;
  }
});

/* ---- voice events ---- */
const VOICE_ERR = {
  'mic-denied': 'Microphone blocked — allow it in the address bar, then try again',
  'mic-missing': 'No microphone found',
  'mic-switch': 'Couldn’t switch to that microphone — still using the previous one',
};
voice.on('error', (code, message) => toast(VOICE_ERR[code] || `Couldn’t start voice${message ? ` — ${message}` : ''}`, { timeout: 6000 }));
voice.on('change', () => {
  if (outRing && !voice.inCall && !voice.joining) endOutRing('cancel'); // hung up while ringing
  if (inRing && (voice.inCall || voice.joining)) closeIncoming();       // joined some other way
  renderVoice(); updateFriendCard();
});
voice.on('speaking', (key, on) => {
  $$(`[data-voice="${key === 'me' ? 'me' : CSS.escape(key)}"]`).forEach((el) => el.classList.toggle('speaking', on));
});

function joinVoice() {
  if (!room.connected) { toast('Nobody else is in the room right now'); return; }
  if (!voiceSupported()) { toast('This browser can’t do voice calls'); return; }
  voice.join();
}

/* ---- room panel ---- */
function buildRoomPanel() {
  const p = $('#panel-room');
  const codeIn = h('input', { class: 'field', placeholder: 'Paste the invite link', id: 'room-code-in', autocomplete: 'off' });
  const doJoin = () => {
    const inv = parseInvite(codeIn.value);
    if (!inv) { toast('Paste the whole invite link — it contains the room’s secret key'); return; }
    codeIn.value = ''; startRoom(inv.code, inv.secret);
  };
  codeIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });

  const idle = h('div', { id: 'room-idle' },
    h('div', { class: 'room-hero' },
      h('div', { class: 'emoji', text: '🫶' }),
      h('h4', { text: 'Study with friends' }),
      h('p', { class: 'note', text: `A private room for you and up to ${MAX_PEOPLE - 1} friends: run the same timer, hop on a voice call, see what everyone is working on, and cheer each other on.` })),
    h('ul', { class: 'sec-list' },
      h('li', { html: `${icon('check')}<span><b>Google sign-in</b> — everyone sees each other’s verified Google name and photo</span>` }),
      h('li', { html: `${icon('check')}<span><b>End-to-end encrypted</b> — the key lives only in your invite link</span>` }),
      h('li', { html: `${icon('check')}<span><b>Voice calls browser to browser</b> — no call server, nothing recorded or stored</span>` })),
    h('p', { class: 'note', id: 'room-noauth', hidden: true, text: 'Rooms are turned off until Google sign-in is configured for this site.' }),
    h('button', { class: 'btn solid', id: 'room-create', style: { width: '100%', marginTop: '6px', padding: '12px' }, html: `${icon('sparkles')}Create a room`, onclick: () => { const r = newRoom(); startRoom(r.code, r.secret); } }),
    h('h3', { text: 'Have an invite?' }),
    h('div', { class: 'row' }, codeIn, h('button', { class: 'btn', id: 'room-join', text: 'Join', onclick: doJoin })),
    h('button', { class: 'btn small', id: 'room-rejoin', style: { marginTop: '10px' }, hidden: true, onclick: () => { const l = load('lastRoom', null); if (l?.code && l?.secret) startRoom(l.code, l.secret); } }),
    h('p', { class: 'note', id: 'room-unsupported', hidden: true, text: 'Rooms need a recent browser (Chrome, Edge, Firefox or Safari).' }),
  );

  const signin = h('div', { id: 'room-signin', hidden: true },
    h('div', { class: 'room-hero' },
      h('div', { class: 'emoji', text: '🔐' }),
      h('h4', { text: 'Sign in to enter the room' }),
      h('p', { class: 'note', text: 'Everyone in the room will see your Google name, email address and profile photo — nothing else from your Google account. Your sign-in only works for this one room.' })),
    h('div', { class: 'gsi-slot', id: 'room-signin-btn' }),
    h('button', { class: 'btn small', style: { marginTop: '12px' }, text: 'Cancel', onclick: leaveRoom }),
  );

  const syncTog = h('span', { id: 'sync-toggle' });
  const chatIn = h('input', { class: 'field', placeholder: 'Say something nice…', maxlength: 500, id: 'chat-in' });
  const sendChat = () => {
    const t = chatIn.value.trim();
    if (!t) return;
    if (!room.send({ t: 'chat', text: t })) { toast('Nobody else is connected right now'); return; }
    addChat({ who: 'me', text: t });
    chatIn.value = '';
  };
  chatIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });

  const lockIn = h('input', { class: 'field', type: 'text', id: 'lock-in', placeholder: 'friend@gmail.com, other@gmail.com', autocomplete: 'off', style: { padding: '7px 10px' } });
  const applyLock = () => {
    const list = [...new Set(lockIn.value.split(/[\s,;]+/).map((v) => v.trim().toLowerCase()).filter(Boolean))];
    if (!list.length || list.some((v) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))) { toast('Enter your friends’ Google email addresses, separated by commas'); return; }
    if (list.length > MAX_LOCK) { toast(`You can lock the room to at most ${MAX_LOCK} accounts`); return; }
    roomAllow = list;
    save('lastRoom', { ...load('lastRoom', {}), allow: roomAllow });
    lockIn.value = '';
    const out = room.friends.filter((f) => !roomAllow.includes(f.email));
    // remove whoever we verified ourselves and isn't on the list (the anchor enforces its own lock for everyone else)
    const mine = out.filter((f) => room.role === 'host' || f.mid === room.hostMid);
    mine.forEach((f) => room.kick('not-allowed', f.mid));
    if (mine.length) toast(`Room locked — removed ${listNames(mine.map(nameOf))}`);
    else toast(`Room locked to ${roomAllow.join(', ')}`);
    renderRoom();
  };
  lockIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyLock(); });

  const live = h('div', { id: 'room-live', hidden: true },
    h('div', { class: 'room-code' },
      h('span', { html: icon('link') }), h('code', { id: 'room-code-text' }),
      h('button', { class: 'btn small', html: `${icon('copy')}Copy invite`, id: 'room-copy', onclick: copyInvite })),
    h('div', { class: 'e2e-line', html: `${icon('check')}<span>End-to-end encrypted · only people with this exact link and a Google sign-in can join · up to ${MAX_PEOPLE} people</span>` }),
    h('div', { class: 'room-status', id: 'room-status' }, h('i', { class: 'pulse' }), h('span', { id: 'room-status-text' })),
    h('p', { class: 'note hint', id: 'room-hint', hidden: true, text: 'Taking a while? A VPN (including Opera’s built-in one), an ad-blocker’s “WebRTC protection”, or a strict network can block rooms. Turn those off for this site, or try Edge or Chrome.' }),
    h('div', { id: 'room-reauth', hidden: true },
      h('p', { class: 'note', text: 'Your Google sign-in expired. Sign in again to reconnect:' }),
      h('div', { class: 'gsi-slot', id: 'room-reauth-btn' })),
    h('div', { class: 'voice-box', id: 'voice-box' }),
    h('div', { id: 'friend-slot', class: 'friend-list' }),
    h('h3', { text: 'Who can join' }),
    h('div', { id: 'lock-state', class: 'note' }),
    h('div', { class: 'row', id: 'lock-form' }, lockIn, h('button', { class: 'btn small', text: 'Lock', onclick: applyLock })),
    h('div', { class: 'set-row', id: 'sync-row' }, h('label', {}, 'Sync our timers', h('span', { class: 'sub', id: 'sync-sub', text: 'Start, pause and skip together' })), syncTog),
    h('div', { class: 'set-row', id: 'theme-sync-row' }, h('label', {}, 'Sync our themes', h('span', { class: 'sub', text: 'Your theme changes go to the room, and friends’ come to you' })), h('span', { id: 'theme-sync-toggle' })),
    notifySupported() ? h('div', { class: 'set-row', id: 'notify-row' },
      h('label', {}, 'Notify me', h('span', { class: 'sub', text: 'When a friend joins, starts a call or rings you while this tab is in the background' })),
      toggleEl(notifyOn, async function onNotify(on) {
        const got = await setNotify(on);
        const input = $('#notify-row input');
        if (input) input.checked = got;
      })) : null,
    h('div', { class: 'reacts', id: 'reacts' }, ...REACTS.map((e) => h('button', {
      text: e, title: `Send ${e}`, onclick: () => {
        if (room.send({ t: 'react', emoji: e })) floatEmoji(e, REACT_BURST(), { spread: true }); else toast('Nobody else is connected right now');
      },
    }))),
    h('div', { class: 'chat' },
      h('div', { class: 'chat-log', id: 'chat-log' }),
      h('div', { class: 'chat-form' }, chatIn, h('button', { class: 'icon-btn', html: icon('send'), title: 'Send', onclick: sendChat }))),
    h('div', { class: 'row between', style: { marginTop: '14px' } },
      h('button', {
        class: 'btn small', html: `${icon('image')}Share my theme`, onclick: () => {
          const m = sceneMsg(allScenes().find((s) => s.id === S.scene));
          if (!room.connected) { toast('Nobody else is connected right now'); return; }
          if (!m) { toast('Uploaded photos stay on your device — share a built-in theme or an image link'); return; }
          room.send(m);
          toast('Theme sent');
        },
      }),
      h('button', { class: 'btn small danger', html: `${icon('log-out')}Leave room`, onclick: leaveRoom })),
    h('div', { class: 'row between', id: 'me-line', style: { marginTop: '12px', fontSize: '13px', color: 'var(--muted)' } }),
    h('button', {
      class: 'linkish', id: 'copy-netlog', text: 'Copy connection log', title: 'For troubleshooting calls — contains no names, emails or keys',
      onclick: async () => {
        const c = navigator.connection;
        const head = `focusroom ${document.querySelector('script[src*="app.js"]')?.src.split('v=')[1] || ''} · ${room.state} · role ${room.role || '-'} · ${room.members.size + 1} here · voice ${voice.inCall ? 'on' : 'off'}`
          + `${c ? ` · net ${c.type || ''} ${c.effectiveType || ''}` : ''} · ${navigator.userAgent}`;
        const text = `${head}
${netLogText()}`;
        try { await navigator.clipboard.writeText(text); toast('Connection log copied — paste it to whoever is helping you'); }
        catch { prompt('Copy this log:', text); }
      },
    }),
  );

  const stopped = h('div', { id: 'room-stopped', hidden: true },
    h('div', { class: 'room-hero' }, h('div', { class: 'emoji', id: 'stopped-emoji' }), h('h4', { id: 'stopped-title' }), h('p', { class: 'note', id: 'stopped-text' })),
    h('button', { class: 'btn solid', style: { width: '100%' }, text: 'Back', onclick: leaveRoom }));

  p.append(panelHead('Study room'), idle, signin, live, stopped);
  renderRoom();
}

async function copyInvite() {
  const link = inviteLink();
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ title: 'Study with me on focusroom', text: 'Join my focus room (sign in with Google):', url: link }); return; } catch { /* fall through */ }
  }
  try { await navigator.clipboard.writeText(link); toast('Invite link copied — send it privately to your friends'); }
  catch { prompt('Copy this invite link and send it privately:', link); }
}

const STATUS_TEXT = {
  connecting: 'Opening the room…',
  waiting: 'Waiting for your friends — send them the invite link',
  verifying: 'Checking the invite key and Google sign-in…',
  reconnecting: 'Reconnecting…',
  error: 'Couldn’t connect',
};
const STOPPED = {
  full: ['🚪', 'This room is full', `Rooms fit ${MAX_PEOPLE} people. Ask your friends for a new link, or create your own room.`],
  badkey: ['🔑', 'Couldn’t verify this room', 'The invite link may be incomplete or out of date — or someone else is using this room code. Ask your friend for a fresh link.'],
  error: ['⚠️', 'Couldn’t open the room', ''],
};
const DENIED_TEXT = {
  'not-allowed': 'This room is locked to different Google accounts.',
  'wrong-room': 'Your Google sign-in didn’t match this room. Leave and try the invite link again.',
  'peer-not-allowed': 'You locked this room to different Google accounts than the person hosting it.',
  'old-version': 'Someone in the room is on a newer version of focusroom. Reload this page to update, then join again.',
  'peer-old-version': 'The person hosting the room is on an older version of focusroom. Ask them to reload the page.',
  duplicate: 'You joined this room from another tab, so this one was disconnected.',
};

function renderRoom() {
  if (!$('#room-idle')) { renderVoice(); return; }
  const st = room.state;
  const stopped = ['full', 'badkey', 'denied', 'error'].includes(st);
  const inRoom = !['idle', ...['full', 'badkey', 'denied', 'error']].includes(st);
  const signingIn = st === 'idle' && !!pending;
  $('#room-idle').hidden = st !== 'idle' || signingIn;
  $('#room-signin').hidden = !signingIn;
  $('#room-live').hidden = !inRoom;
  $('#room-stopped').hidden = !stopped;

  const configured = authConfigured();
  $('#room-noauth').hidden = configured;
  $('#room-create').disabled = !configured;
  $('#room-join').disabled = !configured;
  const last = load('lastRoom', null);
  $('#room-rejoin').hidden = !configured || !last?.code || !last?.secret || st !== 'idle';
  if (last?.code) $('#room-rejoin').textContent = `Rejoin last room (${last.code})`;
  $('#room-unsupported').hidden = roomSupported();

  if (signingIn) {
    const slot = $('#room-signin-btn');
    if (slot._nonce !== roomNonce) { slot._nonce = roomNonce; mountSignIn(slot); }
  }

  if (stopped) {
    let [emoji, title, text] = STOPPED[st] || ['🔒', 'You weren’t let in', ''];
    if (st === 'denied') {
      const d = String(room.stateDetail || '');
      text = DENIED_TEXT[d] || (d.startsWith('peer-') ? 'The other person’s Google sign-in couldn’t be verified, so you weren’t connected.' : 'The room host’s browser couldn’t verify your Google sign-in.');
    }
    if (st === 'error') text = room.stateDetail || 'Something went wrong. Try again in a moment.';
    $('#stopped-emoji').textContent = emoji; $('#stopped-title').textContent = title; $('#stopped-text').textContent = text;
  }

  if (inRoom) {
    $('#room-code-text').textContent = room.code;
    const status = $('#room-status');
    status.classList.toggle('ok', room.connected);
    $('#room-status-text').textContent = room.connected
      ? `Connected with ${listNames(room.friends.map((f) => f.name))} · verified & encrypted`
      : st === 'connected' ? STATUS_TEXT.waiting : STATUS_TEXT[st] || st;
    const reauth = $('#room-reauth');
    reauth.hidden = !needReauth;
    if (needReauth) { const slot = $('#room-reauth-btn'); if (slot._nonce !== roomNonce + needReauth) { slot._nonce = roomNonce + needReauth; mountSignIn(slot); } }
    // before anyone joins, the timer switch sets whether timers sync once they do
    const sync = $('#sync-toggle');
    sync.innerHTML = '';
    sync.append(toggleEl(room.connected ? syncOn : S.roomSyncDefault, (v) => {
      if (!room.connected) {
        S.roomSyncDefault = v; persist(); refreshSettingToggles();
        toast(v ? 'Timers will sync when a friend joins' : 'Timers won’t sync when friends join');
        return;
      }
      setSync(v); toast(v ? `Timers synced with ${roomNames()}` : 'Timer sync off');
    }));
    $('#sync-sub').textContent = room.connected ? 'Start, pause and skip together' : 'Start, pause and skip together once a friend joins';
    const tsync = $('#theme-sync-toggle');
    tsync.innerHTML = '';
    tsync.append(toggleEl(S.roomThemeSync, (v) => {
      S.roomThemeSync = v; persist(); refreshSettingToggles();
      if (v && room.connected) { const m = sceneMsg(allScenes().find((s) => s.id === S.scene)); if (m) room.send(m); }
      toast(v ? 'Themes synced: your changes go to the room, and theirs come to you' : 'Theme sync off');
    }));
    const lockState = $('#lock-state');
    lockState.innerHTML = '';
    if (roomAllow.length) {
      lockState.append(`🔒 Only ${roomAllow.join(', ')} can join through you. `, h('button', {
        class: 'btn small', text: 'Unlock', onclick: () => { roomAllow = []; save('lastRoom', { ...load('lastRoom', {}), allow: [] }); renderRoom(); toast('Room unlocked'); },
      }));
    } else {
      lockState.textContent = 'Anyone with this invite link who signs in with Google. ';
      const here = room.connected ? [...new Set(room.friends.map((f) => f.email).filter(Boolean))].slice(0, MAX_LOCK) : [];
      if (here.length) {
        lockState.append(h('button', {
          class: 'btn small', id: 'lock-friend', text: here.length === 1 ? `🔒 Lock to ${here[0]}` : `🔒 Lock to everyone here (${here.length})`,
          title: here.join(', '), onclick: () => {
            roomAllow = here;
            save('lastRoom', { ...load('lastRoom', {}), allow: roomAllow });
            toast(`Room locked to ${roomAllow.join(', ')} — nobody else can join through you, even with the link`);
            renderRoom();
          },
        }));
      } else lockState.append(`Lock it to up to ${MAX_LOCK} accounts:`);
    }
    $('#lock-form').hidden = roomAllow.length > 0 || !!(room.connected && room.friends.some((f) => f.email));
    const meLine = $('#me-line');
    meLine.innerHTML = '';
    const p = me();
    if (p) meLine.append(h('span', { text: `Signed in as ${p.email}` }), h('button', { class: 'btn small', text: 'Sign out', onclick: signOutGoogle }));
  }
  updateFriendCard();
  updateSyncBadge();
  updateRoomDot();
  renderVoice();
}

function avatarEl(f, cls) {
  const a = h('div', { class: `avatar ${cls}` });
  if (f.picture) a.append(h('img', { src: f.picture, alt: '', referrerpolicy: 'no-referrer', onerror: (e) => { e.target.remove(); a.textContent = (f.name || '?')[0].toUpperCase(); } }));
  else a.textContent = (f.name || '?').trim()[0]?.toUpperCase() || '?';
  return a;
}

/** avatar wrapped in a ring that lights up while that person talks */
function voiceAvatar(f, key, cls) {
  const w = h('div', { class: 'vav', 'data-voice': key }, avatarEl(f, cls));
  if (voice.speaking.get(key)) w.classList.add('speaking');
  return w;
}

function voiceBadge(mid) {
  const r = voice.remote.get(mid);
  if (!r?.on) return null;
  const ic = r.deaf ? 'headphone-off' : r.muted ? 'mic-off' : 'mic';
  const title = r.deaf ? 'In voice · deafened' : r.muted ? 'In voice · muted' : 'In voice';
  return h('span', { class: `vbadge${r.muted || r.deaf ? ' off' : ''}`, title, html: icon(ic) });
}

function updateFriendCard() {
  const slot = $('#friend-slot');
  if (!slot) return;
  if (!room.friends.length || ['idle', 'full', 'badkey', 'denied', 'error'].includes(room.state)) { slot.innerHTML = ''; slot._key = ''; return; }
  const friends = room.friends;
  const key = friends.map((f) => f.mid).join(',');
  if (slot._key !== key) {
    slot._key = key;
    slot.innerHTML = '';
    for (const f of friends) {
      slot.append(h('div', { class: 'friend-card', 'data-mid': f.mid },
        voiceAvatar(f, f.mid, 'lg'),
        h('div', { class: 'who' },
          h('div', { class: 'name' }, h('span', { class: 'nm' }), h('span', { class: 'verified', title: 'Verified Google account', html: icon('circle-check') }), h('span', { class: 'vslot' })),
          h('div', { class: 'email' }), h('div', { class: 'what' }), h('div', { class: 'task-line' }),
          h('div', { class: 'vol', hidden: true }, h('span', { html: icon('volume-2') }), h('input', { type: 'range', min: 0, max: 1, step: 0.05, title: 'Their volume (only for you)' }))),
        h('div', { class: 'fside' },
          h('div', { class: 'ftime' }),
          h('button', { class: 'icon-btn ring-btn', title: `Ring ${nameOf(f)} (plays a ringtone on their side)`, 'aria-label': `Ring ${nameOf(f)}`, html: icon('bell-ring'), onclick: () => ringFriends([f.mid]) }))));
      const range = $('.vol input', slot.lastChild);
      range.value = volumeOf(f.mid);
      rangeFill(range);
      range.addEventListener('input', () => {
        const v = Number(range.value);
        volumes[f.sub] = v; saveVolumes(); voice.setVolume(f.mid, v); rangeFill(range);
      });
    }
  }
  for (const f of friends) {
    const el = slot.querySelector(`.friend-card[data-mid="${CSS.escape(f.mid)}"]`);
    if (!el) continue;
    const fs = statuses.get(f.mid);
    const [what, time] = friendActivity(fs);
    $('.nm', el).textContent = f.name;
    $('.email', el).textContent = f.email;
    $('.what', el).textContent = what;
    const tl = $('.task-line', el);
    tl.innerHTML = '';
    if (fs?.task) tl.append(h('em', { text: 'Working on ' }), fs.task);
    $('.ftime', el).textContent = time;
    const vs = $('.vslot', el);
    vs.innerHTML = '';
    const b = voiceBadge(f.mid);
    if (b) vs.append(b);
    if (voice.inCall && voice.remote.get(f.mid)?.on && voice.linkState(f.mid) !== 'connected') vs.append(h('span', { class: 'vlink', text: { failed: 'audio failed', reconnecting: 'reconnecting audio…' }[voice.linkState(f.mid)] || 'connecting audio…' }));
    $('.vol', el).hidden = !(voice.inCall && voice.remote.get(f.mid)?.on);
    const rb = $('.ring-btn', el);
    rb.hidden = !!voice.remote.get(f.mid)?.on;
    rb.classList.toggle('active', !!outRing?.pending.has(f.mid));
  }
}

/* ---- voice controls: in the room panel and a small call bar on screen ---- */
function voiceButtons(withDevices = false) {
  return [
    h('button', { class: `vbtn${voice.muted ? ' off' : ''}`, title: `${voice.muted ? 'Unmute' : 'Mute'} (V)`, 'aria-pressed': String(voice.muted), html: icon(voice.muted ? 'mic-off' : 'mic'), onclick: () => voice.toggleMute() }),
    h('button', { class: `vbtn${voice.deaf ? ' off' : ''}`, title: `${voice.deaf ? 'Undeafen' : 'Deafen'} (D)`, 'aria-pressed': String(voice.deaf), html: icon(voice.deaf ? 'headphone-off' : 'headphones'), onclick: () => voice.toggleDeaf() }),
    withDevices ? h('button', { class: `vbtn${devOpen ? ' on' : ''}`, id: 'voice-devices', title: 'Microphone & speaker', 'aria-expanded': String(devOpen), html: icon('settings'), onclick: () => { devOpen = !devOpen; renderVoice(); if (devOpen) refreshDevices(); } }) : null,
    h('button', { class: 'vbtn hang', title: 'Leave voice', html: icon('phone-off'), onclick: () => voice.leave() }),
  ].filter(Boolean);
}

/* ---- microphone & speaker pickers (room panel, while in a call) ---- */
function deviceSelect(label, list, current, onpick, unsupported) {
  const s = h('select', { class: 'field', 'aria-label': label, disabled: !!unsupported },
    h('option', { value: '', text: unsupported || 'System default' }),
    ...(unsupported ? [] : list.map((d) => h('option', { value: d.id, text: d.label }))));
  s.value = !unsupported && list.some((d) => d.id === current) ? current : '';
  s.addEventListener('change', () => onpick(s.value));
  return s;
}
async function refreshDevices() {
  if (!devOpen || !voice.inCall) return;
  const { inputs, outputs } = await voice.devices();
  const remember = (k, id) => { voiceDevices[k] = id; save('voiceDevices', voiceDevices); };
  const mic = deviceSelect('Microphone', inputs, voice.inputId, async (id) => {
    if (await voice.setInput(id)) remember('in', id); else refreshDevices();
  });
  const spk = deviceSelect('Speaker', outputs, voice.outputId, async (id) => {
    if (await voice.setOutput(id)) remember('out', id); else { toast('Couldn’t switch to that speaker'); refreshDevices(); }
  }, outputSupported() ? '' : 'Set in your device’s sound settings');
  devBox.replaceChildren(
    h('label', {}, h('span', { title: 'Microphone', html: icon('mic') }), mic),
    h('label', {}, h('span', { title: 'Speaker', html: icon('volume-2') }), spk));
}
voice.on('devices', refreshDevices); // something was plugged in or unplugged

function inVoiceAvatars(size) {
  const list = [];
  if (voice.inCall) { const p = me(); if (p) list.push(voiceAvatar({ name: p.name || S.name || 'You', picture: p.picture }, 'me', size)); }
  for (const mid of voice.others) { const f = room.members.get(mid); if (f) list.push(voiceAvatar(f, mid, size)); }
  return list;
}

function renderVoice() {
  if (!voice.inCall) devOpen = false; // the pickers close when you hang up
  const inRoom = room.connected;
  const others = voice.others;

  const box = $('#voice-box');
  if (box) {
    box.innerHTML = '';
    box.hidden = !inRoom && !voice.inCall;
    if (!box.hidden) {
      if (voice.inCall) {
        box.append(
          h('div', { class: 'vhead' }, h('span', { class: 'vlive' }), h('b', { text: 'Voice' }), h('span', { class: 'muted', text: others.length ? ` · ${listNames(others.map((m) => nameOf(room.members.get(m))))}` : ' · waiting for others to join' })),
          h('div', { class: 'vrow' }, h('div', { class: 'vavs' }, ...inVoiceAvatars('sm')), h('div', { class: 'vctl' }, ...voiceButtons(true))),
          devOpen ? devBox : null,
          ringable().length ? h('button', { class: 'btn small', id: 'ring-all', html: `${icon('bell-ring')}${outRing ? 'Ringing…' : ringable().length === room.friends.length ? 'Ring everyone' : 'Ring the others'}`, disabled: !!outRing, onclick: () => ringFriends() }) : null,
          h('p', { class: 'note', text: 'Tip: wear headphones so others don’t hear an echo. V mutes, D deafens.' }));
      } else {
        box.append(
          h('div', { class: 'vrow' },
            h('div', {}, h('b', { text: others.length ? `${others.length} in voice` : 'Voice call' }),
              h('div', { class: 'muted', text: others.length ? listNames(others.map((m) => nameOf(room.members.get(m)))) : 'Talk while you study — browser to browser, encrypted' })),
            h('div', { class: 'row' },
              h('button', { class: 'btn small', id: 'ring-all', title: 'Join voice and ring everyone who isn’t in it', html: `${icon('bell-ring')}Ring`, disabled: voice.joining || !voiceSupported(), onclick: () => ringFriends() }),
              h('button', { class: 'btn solid small', html: `${icon('phone')}${voice.joining ? 'Joining…' : 'Join voice'}`, disabled: voice.joining || !voiceSupported(), onclick: joinVoice }))));
      }
    }
  }

  const bar = $('#call-bar');
  if (!bar) return;
  const show = voice.inCall || (inRoom && others.length > 0);
  bar.hidden = !show;
  bar.innerHTML = '';
  if (!show) return;
  if (voice.inCall) bar.append(h('div', { class: 'vavs' }, ...inVoiceAvatars('sm')), ...voiceButtons());
  else bar.append(h('div', { class: 'vavs' }, ...inVoiceAvatars('sm')), h('button', { class: 'btn solid small', html: `${icon('phone')}${voice.joining ? 'Joining…' : 'Join voice'}`, disabled: voice.joining, onclick: joinVoice }));
}

function updateChip() {
  const box = $('#friend-chip'), chip = $('#chip-main');
  const st = room.state;
  if (['idle', 'full', 'badkey', 'denied', 'error'].includes(st)) { box.hidden = true; chip._key = null; return; }
  box.hidden = false;
  renderSfxTray();
  const friends = room.friends;
  if (room.connected) {
    const key = friends.map((f) => f.mid).join(',');
    if (chip._key !== key) {
      chip._key = key;
      chip.innerHTML = '';
      chip.append(h('span', { class: 'stack' }, ...friends.map((f) => avatarEl(f, 'sm'))), h('span', { class: 'live' }), h('span', { class: 't' }));
    }
    const t = $('.t', chip);
    t.innerHTML = '';
    if (friends.length === 1) {
      const [what, time] = friendActivity(statuses.get(friends[0].mid));
      t.append(h('b', { text: nameOf(friends[0]) }), h('span', { class: 'muted', text: ` · ${what}${time ? ` ${time}` : ''}` }));
    } else {
      const focusing = friends.filter((f) => { const s = statuses.get(f.mid); return s?.running && (s.phase === 'focus' || s.type !== 'pomodoro'); }).length;
      t.append(h('b', { text: listNames(friends.map(nameOf)) }), h('span', { class: 'muted', text: focusing ? ` · ${focusing} focusing` : '' }));
    }
  } else {
    chip._key = null;
    chip.innerHTML = '';
    chip.append(h('span', { html: icon('users'), style: { display: 'grid', placeItems: 'center', width: '28px' } }),
      h('span', { class: 'muted', text: st === 'waiting' || st === 'connected' ? 'Room open · waiting for friends' : st === 'verifying' ? 'Verifying…' : st === 'reconnecting' ? 'Reconnecting to the room…' : 'Opening room…' }));
  }
}
$('#chip-main').addEventListener('click', () => openPanel('room'));

/* the soundboard on the room tab: quacks, air horns and the like, heard by everyone in the room */
function renderSfxTray() {
  const tray = $('#sfx-tray');
  const open = S.sfxOpen !== false;
  if (tray._open === open) return;
  tray._open = open;
  tray.innerHTML = '';
  tray.classList.toggle('open', open);
  if (open) {
    for (const [id, emoji, name] of SFX) {
      tray.append(h('button', { class: 'sfx', text: emoji, title: `${name}: plays for everyone in the room`, 'aria-label': `Send ${name}`, onclick: () => sendSfx(id) }));
    }
  }
  tray.append(h('button', {
    class: 'sfx sfx-toggle', html: icon(open ? 'x' : 'volume-2'),
    title: open ? 'Hide the soundboard' : 'Soundboard: send a quack, an air horn…', 'aria-expanded': String(open),
    onclick: () => { S.sfxOpen = !open; persist(); renderSfxTray(); },
  }));
}
const allowMySfx = throttle(700);
function sendSfx(id) {
  const fx = SFX.find(([k]) => k === id);
  if (!fx || !allowMySfx()) return;
  sound.sfx(id, S.alertVolume); // you hear what you sent
  floatEmoji(fx[1], 5, { spread: true });
  if (!room.send({ t: 'sfx', id })) toast('Nobody else is in the room yet, so only you heard that', { timeout: 2600 });
  poke();
}

function updateSyncBadge() {
  const b = $('#sync-badge');
  const show = syncOn && room.connected;
  b.hidden = !show;
  if (show) { b.innerHTML = icon('refresh-cw'); b.append(h('span', { text: `Timer synced with ${roomNames()}` })); }
}

function updateRoomDot() {
  const dot = $('#room-dot');
  const active = !['idle', 'full', 'badkey', 'denied', 'error'].includes(room.state);
  dot.hidden = !active && !unread;
  dot.classList.toggle('unread', unread > 0);
}

function renderChat() {
  const log = $('#chat-log');
  if (!log) return;
  log.innerHTML = '';
  if (!chatLog.length) log.append(h('div', { class: 'sys', text: 'Messages are end-to-end encrypted and disappear when you leave.' }));
  const names = chatNamesOn();
  let prev = null;
  for (const m of chatLog) {
    if (m.sys) { log.append(h('div', { class: 'sys', text: m.sys })); prev = null; continue; }
    const el = h('div', { class: `msg ${m.who}` });
    // in a group, label who said what (once per run of messages)
    if (m.who === 'them' && names && prev !== m.mid) el.append(h('span', { class: 'from', text: m.name }));
    el.append(document.createTextNode(m.text));
    log.append(el);
    prev = m.who === 'them' ? m.mid : 'me';
  }
  log.scrollTop = log.scrollHeight;
}
const chatNamesOn = () => new Set(chatLog.filter((m) => m.who === 'them').map((m) => m.mid)).size > 1 || room.friends.length > 1;

/* ================= panels ================= */
let openId = null;
const builders = { tasks: buildTasksPanel, sounds: buildSoundsPanel, music: buildMusicPanel, themes: buildThemesPanel, stats: buildStatsPanel, settings: buildSettingsPanel, room: buildRoomPanel };
const built = new Set();
function ensurePanel(id) {
  if (built.has(id)) return;
  built.add(id);
  builders[id]();
  if (id === 'tasks') renderTasks();
  if (id === 'room') renderChat();
}

function openPanel(id) {
  if (id === 'music' && S.musicSide) { showMusicSide(!musicSideShown); poke(); return; }
  if (id && openId === id) id = null;
  openId = id;
  if (id) ensurePanel(id);
  if (id && narrowScreen() && navOpen()) setNav(false, { remember: false }); // the panel takes the screen
  $$('.panel').forEach((p) => p.classList.toggle('open', p.id === `panel-${id}`));
  $$('#dock [data-panel]').forEach((b) => b.classList.toggle('active', b.dataset.panel === id || (b.dataset.panel === 'music' && musicSideShown)));
  if (id === 'stats') {
    renderStats();
    // opening stats is a click, so Google's pop-up may open if the hour-long access has run out;
    // keep that to when there's something to upload or it's been a while
    if (logAccount()) syncNow({ interactive: hasUnsynced() || Date.now() - lastSyncAt() > 15 * 60e3 });
  }
  if (id === 'themes' && !thumbsMade) { thumbsMade = true; renderThemeGrids(); }
  if (id === 'music') ensureMusicPlayer();
  if (id === 'room') { unread = 0; updateRoomDot(); renderChat(); setTimeout(() => (room.connected ? $('#chat-in') : null)?.focus({ preventScroll: true }), 50); }
  if (id === 'tasks') {
    setTimeout(() => $('#task-input')?.focus({ preventScroll: true }), 50);
    // fetch tasks added on other devices (a click, so Google's pop-up may open, as for stats)
    if (logAccount()) syncNow({ interactive: hasUnsynced() || Date.now() - lastSyncAt() > 15 * 60e3 });
  }
  if (id === 'settings') renderSyncRow();
  poke();
}
// signed in to sync on a fresh page: Google's access starts out closed (it needs a click),
// so offer one click to pick up the timer, tasks and water from your other devices
if (syncAvailable() && logAccount()) {
  setTimeout(() => {
    if (!logAccount() || lastSyncAt() > Date.now() - 10 * 60e3 || syncStatus.state === 'syncing') return; // just reloaded: no need
    toast(`Bring in your timer, tasks and water from ${logAccount()?.email || 'your Google account'}?`, {
      timeout: 9000, action: { label: 'Sync now', fn: () => syncNow({ interactive: true }) },
    });
  }, 1800);
}
$$('#dock [data-panel]').forEach((b) => b.addEventListener('click', () => openPanel(b.dataset.panel)));
document.addEventListener('pointerdown', (e) => {
  if (!openId) return;
  if (e.target.closest('.panel, #side-nav, #toasts, #ring-card, #friend-chip, #call-bar, #focus-task, .mode-switch, #water-pop')) return;
  openPanel(null);
});

/* ================= fullscreen, idle, keys ================= */
const fsBtn = $('#fullscreen-btn');
fsBtn.addEventListener('click', toggleFullscreen);
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}
document.addEventListener('fullscreenchange', () => {
  fsBtn.querySelector('.ic').outerHTML = icon(document.fullscreenElement ? 'minimize' : 'maximize');
  fsBtn.querySelector('.lbl').textContent = document.fullscreenElement ? 'Exit full' : 'Full screen';
});
if (!document.documentElement.requestFullscreen) fsBtn.hidden = true;

let idleT;
function poke() {
  document.body.classList.remove('idle');
  clearTimeout(idleT);
  idleT = setTimeout(() => {
    if (S.autoHide && !openId && (S.mode === 'ambient' || (S.mode === 'focus' && timer.state.running))) document.body.classList.add('idle');
  }, 4500);
}
['pointermove', 'pointerdown', 'keydown', 'touchstart', 'wheel'].forEach((ev) => addEventListener(ev, poke, { passive: true }));

// mouse clicks shouldn't leave buttons focused (Space would re-trigger them)
addEventListener('click', (e) => { const b = e.target.closest?.('button'); if (b && e.detail > 0) b.blur(); });
addEventListener('keydown', (e) => {
  const t = e.target;
  if (t.closest?.('button, [role="button"]') && (e.key === ' ' || e.key === 'Enter')) return;
  if (t.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable="plaintext-only"]')) {
    if (e.key === 'Escape') t.blur();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  const map = {
    ' ': () => { timer.toggle(); pinIfStarted(); if (S.mode === 'home') setMode('focus'); },
    r: () => $('#t-reset').click(), n: () => timer.state.type === 'pomodoro' && timer.skip(),
    1: () => setMode('ambient'), 2: () => setMode('home'), 3: () => setMode('focus'),
    t: () => openPanel('tasks'), s: () => openPanel('sounds'), m: () => openPanel('music'), b: () => openPanel('themes'), g: () => openPanel('room'),
    f: toggleFullscreen, p: () => popoutSupported() && openPopout(), '\\': () => setNav(!navOpen()),
    escape: () => { if (narrowScreen() && navOpen() && !openId) setNav(false, { remember: false }); else openPanel(null); },
    q: () => S.showQuote && setBigQuote(!S.bigQuote),
    ...(voice.inCall ? { v: () => voice.toggleMute(), d: () => voice.toggleDeaf() } : {}),
  };
  if (map[k]) { e.preventDefault(); map[k](); }
});

/* ================= main loop ================= */
let lastSec = 0;
function loop() {
  timer.tick();
  buddy.tick();
  if (timer.state.running && Date.now() - timerSavedAt > 5000) saveTimer(); // so a reload knows how long the page was away
  if (document.hidden) { renderTitleOnly(); renderPopout(); return; }
  renderTimer();
  const sec = Math.floor(Date.now() / 1000);
  if (sec !== lastSec) {
    lastSec = sec;
    accrue(); renderTaskTimes();
    if (sec % 15 === 0 && tasksDirty) { tasksDirty = false; saveTasks(); }
    renderClock();
    if (sec % 30 === 0) renderWater(); // a new day starts an empty bar
    if (room.state !== 'idle') { updateChip(); updateFriendCard(); updateRoomHint(); }
  }
}
function renderTitleOnly() {
  const st = timer.state;
  document.title = st.running ? `${fmtTimer(timer.value())} · ${PHASE_NAMES[st.phase]} — focusroom` : 'focusroom';
}
// a worker keeps ticking when the tab is in the background (timers there get throttled)
try {
  const w = new Worker(URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),250)'], { type: 'text/javascript' })));
  w.onmessage = loop;
} catch { setInterval(loop, 250); }

/* ================= boot ================= */
setScene(S.scene, { quiet: true });
if (S.musicSide && S.music && innerWidth >= 1000) showMusicSide(true); // the music sidebar was up last time
setMode(['home', 'focus', 'ambient'].includes(S.mode) ? S.mode : 'home');
renderClock(); renderQuote(); renderMainFocus(); renderTimer(); updateRoomDot();
sound.master = S.masterVolume;

// open an invite link (#r=code.secret) straight into the room
function bootRoom() {
  if (new URLSearchParams(location.search).has('room')) {
    setUrlInvite('');
    toast('That invite is from an older version of focusroom — ask your friend for a new link', { timeout: 8000 });
    return;
  }
  const inv = parseInvite(location.hash);
  if (inv) startRoom(inv.code, inv.secret);
}
bootRoom();
addEventListener('hashchange', () => {
  const inv = parseInvite(location.hash);
  if (inv && inv.code !== room.code && inv.code !== pending?.code) startRoom(inv.code, inv.secret);
});

// debugging handle (local development only)
if (['localhost', '127.0.0.1'].includes(location.hostname)) {
  window.focusroom = { timer, room, sound, ringtone, S, get syncOn() { return syncOn; }, voice, statuses, netLogText, buddy, get myToken() { return myToken; }, DEFAULT_SETTINGS };
}
