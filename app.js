const KEY = 'nudge.v1';
const raw = localStorage.getItem(KEY) || '{}';
let saved = {};
let broken = false;
// 못 읽는 데이터는 첫 save()가 덮어쓰기 전에 따로 남겨 둔다.
try { saved = JSON.parse(raw); } catch { broken = true; localStorage.setItem(`${KEY}.broken`, raw); }
const state = Object.assign({ tasks: [], key: '', history: [], goals: [], ics: '', energy: null, log: [] }, saved);
// 키는 메인이 암호화해서 따로 저장한다. 예전 버전이 localStorage에 둔 키는 아래에서 옮긴다.
const save = () => localStorage.setItem(KEY, JSON.stringify({ ...state, key: undefined }));
const $ = (id) => document.getElementById(id);

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return ymd(d); };
const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const hhmm = (ms) => { const d = new Date(ms); return fmt(d.getHours() * 60 + d.getMinutes()); };

// 모델 출력이 들어가므로 innerHTML은 쓰지 않는다.
const h = (tag, props = {}, ...kids) => {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids);
  return el;
};

let notice = broken ? '저장된 데이터를 읽지 못해서 새로 시작했어. 원본은 따로 남겨 뒀어.' : '';
let asking = null; // 3번 미룬 할 일의 id. 이유를 고르는 중이다.
const TWO = 2 * 60000;

// 오늘의 컨디션. 날짜가 바뀌면 보통으로 돌아간다.
const energy = () => (state.energy && state.energy.date === day(0) ? state.energy.level : 'mid');
function setEnergy(level) { state.energy = { date: day(0), level }; notice = ''; render(); }

// 리포트용 기록. 캘린더 일정은 내가 미루는 게 아니라서 뺀다. 최근 300개만 둔다.
function log(type, t) {
  if (t.icsKey) return;
  state.log = [...state.log, { type, title: t.title, d: day(0), h: new Date().getHours() }].slice(-300);
}

// 지금 할 일이 바뀌면 알림 한 번, 10분이 지나도 시작을 안 눌렀으면 한 번 더.
// shortcut: 알림 기록은 메모리에만 있어서 앱을 다시 켜면 현재 할 일을 한 번 더 알린다.
const seen = new Map();
function notifyCurrent(cur) {
  if (!cur || cur.startedAt || cur.start > nowMin() + 5) return;
  const s = seen.get(cur.id);
  if (!s) {
    seen.set(cur.id, { at: Date.now() });
    window.nudge.notify(cur.title, `2분만: ${cur.first}`);
  } else if (!s.nagged && Date.now() - s.at >= 10 * 60000) {
    s.nagged = true;
    window.nudge.notify('아직 시작 안 했어', `${cur.title} — 2분만 해보자`);
  }
}

// 시작하고 2분이 지나면 한 번 알린다. 알린 시작 시각을 저장해 두니 앱을 껐다 켜도 빠지거나 겹치지 않는다.
function notifyTwo() {
  for (const t of state.tasks) {
    if (!t.startedAt || t.twoDone || t.done || t.icsKey || t.twoNotified === t.startedAt || Date.now() - t.startedAt < TWO) continue;
    t.twoNotified = t.startedAt;
    window.nudge.notify('2분 지났어', '이어서 할래, 여기까지 할래?');
  }
}

// 마감 역산: 목표마다 오늘 몫(chunk) 하나를 유지한다. 몫은 매번 남은 양 / 남은 날로 다시 계산한다.
function syncGoals(t0) {
  state.goals = state.goals.filter((g) => g.doneMin < g.totalMin);
  const live = new Set(state.goals.map((g) => g.id));
  state.tasks = state.tasks.filter((t) => !t.goalId || t.done || live.has(t.goalId));
  for (const g of state.goals) {
    const left = dayDiff(t0, g.due) + 1;
    const remaining = g.totalMin - g.doneMin;
    const min = Math.min(remaining, dailyShare(remaining, left));
    const first = left > 1 ? `마감까지 ${left - 1}일, 오늘 몫이야` : left === 1 ? '오늘이 마감이야' : '마감이 지났어. 오늘 끝내자';
    const chunk = state.tasks.find((t) => t.goalId === g.id && !t.done);
    if (chunk) Object.assign(chunk, { min, first });
    else if (!state.tasks.some((t) => t.goalId === g.id && t.done && t.date === t0)) {
      state.tasks.push({ id: crypto.randomUUID(), goalId: g.id, title: g.title, fixed: '', prio: 3, min, first, done: false, date: t0, skips: 0 });
    }
  }
}

// 밀린 할 일은 오늘로 끌어오고, 오늘 안 들어가는 건 내일로 넘긴다.
function reschedule() {
  const t0 = day(0);
  // 이미 끝난 캘린더 일정은 밀린 일이 아니라서 오늘로 끌어오지 않고 지운다.
  state.tasks = state.tasks.filter((t) => !t.icsKey || t.done || toMin(t.fixed) + t.min > nowMin());
  // 지난날 끝낸 건 더 쓸 데가 없다(리포트는 log, 시간 보정은 history에 따로 남는다).
  state.tasks = state.tasks.filter((t) => !t.done || t.date >= t0);
  state.tasks.forEach((t) => { if (!t.done && t.date < t0) t.date = t0; });
  // 오늘 넘쳐서 내일로 보낸 건 매번 다시 따져본다. 컨디션을 올리면 오늘로 돌아온다.
  state.tasks.forEach((t) => { if (!t.done && t.bumped === t0 && t.date > t0) t.date = t0; });
  syncGoals(t0);
  const { placed, moved } = layout(state.tasks.filter((t) => t.date === t0), nowMin(), ENERGY[energy()]);
  if (moved.length) {
    moved.forEach((t) => { t.date = day(1); t.bumped = t0; });
    if (!canUndo()) notice = `오늘 현실적으로 가능한 건 ${placed.length}개야. 나머지 ${moved.length}개는 내일로 옮겼어.`;
  }
  save();
  return placed;
}

function render() {
  notifyTwo(); // 바로 아래 reschedule()이 저장한다.
  const placed = reschedule();
  const t0 = day(0);
  const todays = state.tasks.filter((t) => t.date === t0);
  const done = todays.filter((t) => t.done);
  const main = $('main');
  main.replaceChildren();

  const taskPct = todays.length ? Math.round((done.length / todays.length) * 100) : 0;
  const now = new Date();
  const date = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${'일월화수목금토'[now.getDay()]}`;
  main.append(h('div', { className: 'top' },
    h('div', { className: 'card clockcard' },
      h('div', { className: 'screen' }, h('div', { className: 'clock' }, hhmm(Date.now())), h('div', { className: 'date' }, date)),
      h('div', { className: 'chips' }, ...[['low', '낮음'], ['mid', '보통'], ['high', '높음']].map(([k, label]) =>
        h('button', { className: k === energy() ? 'chip on' : 'chip', onclick: () => setEnergy(k) }, label)))),
    h('div', { className: 'card ringcard' },
      h('div', { className: 'ring', style: `--p:${taskPct}` }, h('span', {}, `${taskPct}%`)),
      h('div', { className: 'sum' }, `오늘 ${done.length}/${todays.length} 했어`))));

  const cur = placed[0];
  notifyCurrent(cur);
  if (cur) main.append(nowCard(cur));
  else if (todays.length) main.append(h('div', { className: 'now' }, h('div', { className: 'title' }, '오늘 할 건 다 했어')));

  if (notice) main.append(h('div', { className: 'note' }, notice, canUndo() ? h('button', { className: 'undo', onclick: undoFinish }, '되돌리기') : ''));

  const rest = placed.slice(1);
  if (rest.length) {
    main.append(h('ul', {}, ...rest.map((t) => h('li', {},
      h('span', { className: 't' }, fmt(t.start)), h('span', { className: 'n' }, t.title),
      h('button', { onclick: () => finish(t.id), title: '했어' }, '✓'),
      t.icsKey ? '' : h('button', { onclick: () => (t.goalId ? removeGoal(t.goalId) : remove(t.id)), title: t.goalId ? '목표 삭제' : '안 해도 돼' }, '✕')))));
  }

  if (done.length) main.append(h('ul', {}, ...done.map((t) => h('li', { className: 'done' }, h('span', { className: 'n' }, t.title)))));
  if (state.goals.length) {
    main.append(h('div', { className: 'sum' }, '마감'), h('ul', {}, ...state.goals.map((g) => {
      const left = dayDiff(t0, g.due);
      const hours = Math.ceil((g.totalMin - g.doneMin) / 6) / 10;
      return h('li', {}, h('span', { className: 'n' }, `${g.title} · D-${left} · 남은 ${hours}시간`),
        h('button', { onclick: () => removeGoal(g.id), title: '목표 삭제' }, '✕'));
    })));
  }
}

function nowCard(cur) {
  // 태그 옆 자리가 좁아서 한 줄에 하나만 쓴다.
  const when = cur.startedAt ? `${hhmm(cur.startedAt)}에 시작함` : `${fmt(cur.start)}부터 ${cur.min}분`;
  // 글 영역(screen)과 버튼 줄(row)을 나눈다. 버튼 줄이 카드의 마지막 자식이어야 한다(tests/ui.js가 그렇게 찾는다).
  const screen = h('div', { className: 'screen' },
    h('div', { className: 'time' }, h('span', { className: 'tag' }, '지금 이거 하나만'), h('span', {}, when)),
    h('div', { className: 'title' }, cur.title),
    h('div', { className: 'first' }, `2분만: ${cur.first}`));
  const card = h('div', { className: 'now' }, screen);
  if (asking === cur.id) {
    screen.append(h('div', { className: 'note' }, '벌써 세 번째야. 왜 안 하게 돼?'));
    card.append(h('div', { className: 'row wrap' },
      h('button', { className: 'btn', onclick: () => fix(cur, 'vague') }, '막연해서'),
      h('button', { className: 'btn', onclick: () => fix(cur, 'lazy') }, '하기 싫어서'),
      h('button', { className: 'btn', onclick: () => fix(cur, 'busy') }, '시간이 없어서'),
      h('button', { className: 'btn', onclick: () => fix(cur, 'drop') }, '안 해도 되는 일')));
    return card;
  }
  // cur는 배치용 복사본이라서 값을 바꿀 땐 task(id)로 원본을 쓴다. 캘린더 일정엔 2분 규칙을 안 쓴다.
  const trial = cur.startedAt && !cur.twoDone && !cur.icsKey;
  if (trial && Date.now() - cur.startedAt >= TWO) {
    screen.append(h('div', { className: 'note' }, '2분 지났어. 시작한 것만으로 이미 이긴 거야.'));
    card.append(h('div', { className: 'row' },
      h('button', { className: 'btn main', onclick: () => { task(cur.id).twoDone = true; render(); } }, '이어서 할래'),
      h('button', { className: 'btn', onclick: () => stopHere(cur.id) }, '여기까지')));
    return card;
  }
  if (trial) screen.append(h('div', { className: 'note' }, `${hhmm(cur.startedAt + TWO)}까지만 해보자`));
  card.append(h('div', { className: 'row' },
    cur.startedAt ? '' : h('button', { className: 'btn go', onclick: () => begin(cur.id) }, '시작'),
    h('button', { className: 'btn main', onclick: () => finish(cur.id) }, '했어'),
    // 캘린더 일정은 여기서 미루거나 지울 수 없다(다음 동기화에 다시 생긴다). 캘린더에서 바꾼다.
    cur.icsKey ? '' : h('button', { className: 'btn', onclick: () => postpone(cur.id) }, '미룰래')));
  return card;
}

const task = (id) => state.tasks.find((t) => t.id === id);
const removeGoal = (id) => { state.goals = state.goals.filter((g) => g.id !== id); notice = ''; render(); };
const remove = (id) => { state.tasks = state.tasks.filter((t) => t.id !== id); notice = ''; render(); };
function begin(id) {
  task(id).startedAt = Date.now();
  // 제때 다시 그리는 용도다. 앱을 껐다 켜서 타이머가 사라져도 매분 render가 알린다.
  setTimeout(render, TWO + 100);
  render();
}

// 2분 해봤으면 충분하다. 미룬 걸로 치지 않고(skips 그대로) 내일 이어서 한다.
function stopHere(id) {
  const t = task(id);
  t.startedAt = null;
  t.twoDone = false;
  t.date = day(1);
  t.bumped = null;
  notice = '시작한 것만으로 충분해. 내일 이어서 하자.';
  render();
}

// 잘못 눌러 "했어"로 넘긴 걸 되돌리려고, 누르기 직전 상태를 들고 있는다. 알림 문구가 그대로인 동안만 버튼이 보인다.
let undo = null;
const canUndo = () => undo && notice === undo.text;
function finish(id) {
  const t = task(id);
  const goal = t.goalId && state.goals.find((g) => g.id === t.goalId);
  const snap = { id, t: { ...t }, goal, doneMin: goal && goal.doneMin, goals: state.goals, history: state.history, log: state.log };
  t.done = true;
  log('done', t);
  // 시작 버튼을 눌렀을 때만 실제 걸린 시간을 기록한다. 켜 둔 채 잊은 경우(8시간 초과)는 버린다.
  const spent = t.startedAt ? Math.round((Date.now() - t.startedAt) / 60000) : 0;
  const actual = spent >= 1 && spent <= 480 ? spent : 0;
  if (goal) goal.doneMin += actual || t.min;
  else if (actual && !t.icsKey) state.history = [...state.history, { title: t.title, est: t.est0 || t.min, actual }].slice(-50);
  notice = `"${t.title}" 했어로 처리했어`;
  undo = { ...snap, text: notice };
  render();
}

function undoFinish() {
  const u = undo;
  const t = u && task(u.id);
  if (!t) return;
  Object.assign(t, u.t);
  if (u.goal) u.goal.doneMin = u.doneMin;
  state.goals = u.goals; // 다 채운 마감은 syncGoals가 목록에서 뺐다
  state.history = u.history;
  state.log = u.log;
  undo = null;
  notice = '';
  render();
}

// 처음 두 번은 내일로 미루고, 세 번째엔 이유를 묻는다.
// shortcut: 마감 몫(goalId)은 미루기만 되고 이유 처방은 안 붙는다, 몫을 미루는 사람이 많으면 처방을 붙일 것.
function postpone(id) {
  const t = task(id);
  t.skips = (t.skips || 0) + 1;
  log('skip', t);
  t.startedAt = null;
  t.twoDone = false;
  if (t.skips >= 3 && !t.goalId) { asking = id; render(); return; }
  t.date = day(1);
  t.bumped = null; // 내가 미룬 건 컨디션이 올라도 되돌아오지 않는다.
  notice = '';
  render();
}

// 내일부터 6일 중 계획이 가장 적은 날.
function freeDay() {
  const load = (d) => state.tasks.filter((t) => !t.done && t.date === d).reduce((a, t) => a + t.min, 0);
  return [1, 2, 3, 4, 5, 6].map(day).reduce((best, d) => (load(d) < load(best) ? d : best));
}

async function fix(c, reason) {
  const t = task(c.id); // c는 화면용 복사본이다. 원본을 고쳐야 저장된다.
  if (!t) return;
  asking = null;
  t.skips = 0;
  log(reason, t);
  if (reason === 'drop') return remove(t.id);
  if (reason === 'busy') { t.date = freeDay(); t.bumped = null; notice = `${t.date}로 옮겼어. 그날이 제일 여유 있어.`; }
  if (reason === 'lazy') { t.min = 5; t.est0 = 5; t.first = '5분만 하고 그만둬도 돼'; notice = '5분만 하는 걸로 바꿨어.'; }
  if (reason === 'vague') {
    notice = '잘게 쪼개는 중…';
    render();
    await split(t);
    notice = '더 작은 단계로 쪼갰어.';
  }
  render();
}

// 쓸 만한 할 일이 하나도 없으면 실패로 친다. 부른 쪽이 규칙형으로 넘어가서 적은 게 사라지지 않는다.
async function plan(text) {
  if (!state.key) throw new Error('no key');
  const items = (await window.nudge.plan(text, state.key)).map(normalize).filter(Boolean);
  if (!items.length) throw new Error('할 일을 못 찾음');
  return items;
}

async function split(t) {
  let steps;
  try {
    steps = await plan(`"${t.title}"을(를) 5~25분짜리 작은 단계 3~4개로 쪼개서 각각 할 일로 뽑아줘. fixed는 빈 문자열로 둬.`);
  } catch (e) {
    steps = [
      { title: `${t.title}: 자료 열고 훑기`, min: 5, first: '관련 파일부터 열기' },
      { title: `${t.title}: 가장 쉬운 부분 하나`, min: 15, first: '제일 쉬운 부분 하나만 고르기' },
      { title: `${t.title}: 이어서 마무리`, min: Math.max(20, t.min), first: '앞에서 한 데서 이어서 하기' },
    ];
  }
  state.tasks = state.tasks.filter((x) => x.id !== t.id);
  addItems(steps.map((s) => ({ ...s, fixed: '', prio: t.prio })), false);
}

// 모델·규칙 결과를 검증해서 오늘 할 일로 넣는다. 시간 보정 안내문을 돌려준다.
function addItems(items, calibrateTime) {
  const notes = [];
  items.map(normalize).filter(Boolean).forEach((t) => {
    const c = calibrateTime ? calibrate(t, state.history) : { min: t.min, why: '' };
    if (c.why) notes.push(c.why);
    state.tasks.push({ ...t, est0: t.min, min: c.min, id: crypto.randomUUID(), done: false, date: day(0), skips: 0 });
  });
  return notes.join(' ');
}

async function add() {
  const text = $('memo').value.trim();
  if (!text) return;
  const status = $('status');
  $('go').disabled = true;
  let items;
  try {
    if (state.key) status.textContent = '짜는 중…';
    items = await plan(text);
    status.textContent = '';
  } catch (e) {
    items = parseRules(text);
    status.textContent = state.key ? `제미나이 실패(${String(e.message).replace(/^.*Error: /, '')}), 규칙형으로 짰어` : '';
  }
  notice = addItems(items, true);
  $('memo').value = '';
  $('go').disabled = false;
  render();
}

function addGoal() {
  const title = $('g-title').value.trim().slice(0, 80);
  const due = $('g-due').value;
  const hours = Number($('g-hours').value);
  if (!title || !due || !(hours > 0) || dayDiff(day(0), due) < 0) return;
  state.goals.push({ id: crypto.randomUUID(), title, due, totalMin: Math.round(hours * 60), doneMin: 0 });
  ['g-title', 'g-due', 'g-hours'].forEach((id) => { $(id).value = ''; });
  notice = '';
  render();
}

const storeKey = async () => (await window.nudge.saveKey(state.key)) || Promise.reject(new Error('암호화 저장 불가'));
const legacyKey = state.key;
window.nudge.loadKey().then(async (k) => {
  if (k) state.key = k;
  else if (legacyKey) await storeKey(); // 예전 평문 키를 암호화 저장소로 옮긴다.
  save();
  $('key').value = state.key;
  $('key-status').textContent = state.key ? '키 저장됨 (확인을 눌러 연결 테스트)' : '';
}).catch(() => { $('key-status').textContent = '키를 암호화해서 저장하지 못했어, 이번 실행에만 써'; });
// 입력하는 즉시 저장한다. 붙여넣기 뒤 따로 누를 게 없다.
$('key').oninput = () => {
  state.key = $('key').value.trim();
  const s = $('key-status');
  storeKey().then(() => { s.textContent = state.key ? '저장됨' : '키 없음, 규칙형으로만 짜요'; },
    () => { s.textContent = '암호화 저장을 못 해서 이번 실행에만 써'; });
};
$('key-test').onclick = async () => {
  const s = $('key-status');
  if (!state.key) { s.textContent = '키를 먼저 붙여넣어줘'; return; }
  s.textContent = '확인 중…';
  try {
    await window.nudge.plan('테스트', state.key);
    s.textContent = '✓ 제미나이 연결됨';
  } catch (e) {
    // 400/403이면 키 문제, 429면 무료 한도 초과.
    s.textContent = `✕ 실패: ${String(e.message).replace(/^.*Error: /, '')}`;
  }
};
$('close').onclick = () => window.nudge.hide();
$('min').onclick = () => window.nudge.minimize();
// 아래 알약을 누르면 그 패널만 펼친다. 패널은 <details>라서 열림 여부는 d.open이다.
const PANELS = [['p-goal', 'd-goal'], ['p-ics', 'd-ics'], ['p-rep', 'rep'], ['p-key', 'd-key']];
PANELS.forEach(([pill, panel]) => {
  $(pill).onclick = () => {
    const open = !$(panel).open;
    PANELS.forEach(([p, d]) => { $(d).open = false; $(p).setAttribute('aria-expanded', 'false'); });
    $(panel).open = open;
    $(pill).setAttribute('aria-expanded', String(open));
  };
});
$('go').onclick = add;
$('g-add').onclick = addGoal;
$('memo').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); add(); } };
// 캘린더 일정을 오늘의 고정 일정으로 넣는다. 이미 있는 건 그대로 두고, 캘린더에서 사라진 건 지운다.
async function syncCalendar() {
  if (!state.ics) return;
  const t0 = day(0);
  const events = parseIcs(await window.nudge.fetchIcs(state.ics), t0)
    // 하루 시간대 밖이거나 이미 끝난 일정은 배치할 수 없다.
    .filter((e) => toMin(e.fixed) >= DAY_START && toMin(e.fixed) < DAY_END && toMin(e.fixed) + e.min > nowMin());
  const keep = new Set(events.map((e) => e.key));
  state.tasks = state.tasks.filter((t) => !t.icsKey || t.done || keep.has(t.icsKey));
  for (const e of events) {
    if (state.tasks.some((t) => t.icsKey === e.key)) continue;
    const t = normalize({ title: e.title, fixed: e.fixed, prio: 3, min: e.min, first: '시간 맞춰 시작하기' });
    if (t) state.tasks.push({ ...t, est0: t.min, id: crypto.randomUUID(), done: false, date: t0, skips: 0, icsKey: e.key });
  }
  save();
}
const syncQuiet = () => syncCalendar().then(render).catch(() => {}); // 자동 동기화 실패는 조용히 넘기고 다음에 다시 한다.

$('ics').value = state.ics;
$('ics-go').onclick = async () => {
  const s = $('ics-status');
  state.ics = $('ics').value.trim();
  save();
  if (!state.ics) {
    state.tasks = state.tasks.filter((t) => !t.icsKey || t.done);
    s.textContent = '연결 해제';
    return render();
  }
  s.textContent = '가져오는 중…';
  try { await syncCalendar(); s.textContent = '✓ 가져왔어'; } catch (e) { s.textContent = `✕ 실패: ${String(e.message).replace(/^.*Error: /, '')}`; }
  render();
};
setInterval(syncQuiet, 15 * 60000);
syncQuiet();

// 이번 주 리포트: 숫자는 여기서 세고, 말로 풀어 주는 건 버튼을 눌렀을 때만 제미나이에 보낸다.
const REASON = { vague: '막연해서', lazy: '하기 싫어서', busy: '시간이 없어서', drop: '안 해도 되는 일이라서' };
let aiText = '';
function renderReport() {
  const r = weekReport(state.log, day(0));
  const lines = r.done + r.skips === 0 ? ['아직 기록이 없어. 며칠 쓰면 패턴이 보여.'] : [`이번 주 ${r.done}개 끝냈고, ${r.skips}번 미뤘어.`];
  if (r.reasons.length) lines.push(`이유를 물었을 때 1위는 "${REASON[r.reasons[0][0]]}" (${r.reasons[0][1]}번).`);
  if (r.titles.length) lines.push(`자주 미룬 일: ${r.titles.map(([t, n]) => `${t} ${n}번`).join(', ')}`);
  if (r.doneHour !== null) lines.push(`가장 잘 끝낸 시간대: ${r.doneHour}시대`);
  if (r.skipHour !== null) lines.push(`가장 많이 미룬 시간대: ${r.skipHour}시대`);
  $('rep-body').replaceChildren(...lines.map((l) => h('div', { className: 'sum', style: 'margin-bottom:2px' }, l)),
    ...(aiText ? [h('div', { className: 'note', style: 'white-space:pre-wrap;margin-top:6px' }, aiText)] : []));
}
$('rep').ontoggle = () => { if ($('rep').open) renderReport(); };
$('rep-ai').onclick = async () => {
  const s = $('rep-status');
  const r = weekReport(state.log, day(0));
  if (!state.key) { s.textContent = '제미나이 키가 필요해'; return; }
  if (r.done + r.skips < 3) { s.textContent = '기록이 더 쌓이면 해줄게'; return; }
  s.textContent = '읽는 중…';
  try {
    const prompt = `아래는 사용자의 지난 7일 미루기 기록 요약이야. 한국어 반말로 딱 3줄만 써줘. 1줄: 눈에 띄는 패턴, 2줄: 왜 그런지 추정, 3줄: 이번 주에 해볼 구체적인 행동 하나. 인사말, 위로, 마크다운은 쓰지 마.\n${JSON.stringify(r)}`;
    aiText = String(await window.nudge.say(prompt, state.key)).trim().slice(0, 500);
    s.textContent = '';
  } catch (e) {
    s.textContent = `✕ 실패: ${String(e.message).replace(/^.*Error: /, '')}`;
  }
  renderReport();
};

window.nudge.onCapture(() => $('memo').focus()); // Ctrl+Shift+N
// 시계가 늦지 않게 매분 정각에 맞춰 다시 그린다.
function tick() {
  setTimeout(tick, 60000 - (Date.now() % 60000));
  render();
}
tick();
