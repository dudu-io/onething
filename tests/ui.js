// app.js의 화면 로직을 가짜 DOM과 가짜 시계(2026-11-28 12:00)로 돌린다. 브라우저도 Electron도 필요 없다.
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

// 매 검사마다 새 앱 상태로 시작한다.
function boot({ stored = null, sec = 0 } = {}) {
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(2026, 10, 28, 12, 0, sec); }
    static now() { return new RealDate(2026, 10, 28, 12, 0, sec).getTime(); }
  }
  const els = {};
  const timers = [];
  const store = stored === null ? {} : { 'nudge.v1': stored };
  // append는 마지막 호출의 자식만 기억한다. 버튼을 찾아 눌러 보려는 용도로 충분하다.
  const el = () => ({
    value: '', textContent: '', style: {},
    append(...k) { this.kids = k; },
    replaceChildren(...k) { this.out = k.map((x) => x.kids && x.kids[0]); },
    focus() {},
  });
  const nudge = {
    notes: [],
    feed: '',
    fetchIcs: async () => nudge.feed,
    notify: (t, b) => nudge.notes.push([t, b]),
    onCapture() {}, hide() {}, minimize() {},
    plan: async () => [],
    say: async () => '',
    loadKey: async () => '', saveKey: async () => true,
  };
  const ctx = vm.createContext({
    Date: FakeDate, console, setInterval: () => 0, setTimeout: (f, ms) => timers.push(ms),
    document: { getElementById: (id) => (els[id] ||= el()), createElement: el },
    localStorage: { getItem: (k) => store[k] ?? null, setItem(k, v) { store[k] = v; this.last = v; } },
    crypto: { randomUUID: () => require('crypto').randomUUID() },
    window: { nudge },
  });
  for (const f of ['scheduler.js', 'app.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  const run = (code) => vm.runInContext(code, ctx);
  // vm 안에서 만든 배열은 deepStrictEqual이 거부하니 JSON으로 꺼낸다.
  const plain = (code) => JSON.parse(run(`JSON.stringify(${code})`));
  return { run, plain, els, nudge, timers, store };
}

const ev = (uid, s, e) => `BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:20261128T${s}00\r\nDTEND:20261128T${e}00\r\nSUMMARY:${uid}\r\nEND:VEVENT\r\n`;
const cal = (...e) => `BEGIN:VCALENDAR\r\n${e.join('')}END:VCALENDAR`;
const task = (id, extra = {}) => ({ id, title: id, fixed: '', prio: 2, min: 30, first: 'x', done: false, date: '2026-11-28', skips: 0, ...extra });
const push = (t, ...tasks) => t.run(`state.tasks.push(...${JSON.stringify(tasks)})`);
// 버튼 글자로 카드의 버튼을 찾는다.
const buttons = (card) => card.kids[card.kids.length - 1].kids.filter((k) => k && k.kids).map((b) => b.kids[0]);

const cases = {
  '저장 데이터가 깨져도 켜지고 원본을 남긴다'() {
    const t = boot({ stored: '{"tasks":[{"id"' });
    assert.deepStrictEqual(t.plain('state.tasks'), []);
    assert.ok(t.run('notice').includes('읽지 못해서'));
    assert.strictEqual(t.store['nudge.v1.broken'], '{"tasks":[{"id"');
    assert.deepStrictEqual(JSON.parse(t.store['nudge.v1']).tasks, []);
  },
  '시계는 다음 정각 분에 다시 그린다'() {
    assert.deepStrictEqual(boot({ sec: 45 }).timers, [15000]);
    assert.deepStrictEqual(boot().timers, [60000]);
  },
  '2분 알림은 다시 켜도 한 번만 온다'() {
    const at = (min) => new Date(2026, 10, 28, 12, 0).getTime() - min * 60000;
    const two = (t) => t.nudge.notes.filter(([title]) => title === '2분 지났어').length;
    const start = (min, extra) => boot({ stored: JSON.stringify({ tasks: [task('a', { startedAt: at(min), ...extra })] }) });
    const t = start(3); // 꺼져 있는 동안 2분이 지났다
    assert.strictEqual(two(t), 1);
    t.run('render()');
    assert.strictEqual(two(t), 1);
    assert.strictEqual(two(boot({ stored: t.store['nudge.v1'] })), 0); // 다시 켜도 또 알리지 않는다
    t.run(`task('a').startedAt = ${at(5)}; render()`); // 새로 시작하면 다시 알린다
    assert.strictEqual(two(t), 2);
    assert.strictEqual(two(start(1)), 0);
    assert.strictEqual(two(start(3, { twoDone: true })), 0);
    assert.strictEqual(two(start(3, { icsKey: 'k', fixed: '11:50' })), 0);
  },
  '지난날 끝낸 할 일은 지운다'(t) {
    push(t, task('old', { done: true, date: '2026-11-27' }), task('today', { done: true }), task('late', { date: '2026-11-27' }));
    t.run('render()');
    assert.deepStrictEqual(t.plain('state.tasks.map((x) => x.id + "@" + x.date).sort()'), ['late@2026-11-28', 'today@2026-11-28']);
  },
  async '키는 localStorage에 안 남는다'(t) {
    const saved = [];
    t.run("$('key').value = ' NEWKEY '");
    t.nudge.saveKey = async (k) => { saved.push(k); return true; };
    t.run("$('key').oninput(); save()");
    assert.deepStrictEqual(saved, ['NEWKEY']);
    assert.strictEqual(t.run('state.key'), 'NEWKEY');
    assert.ok(!t.run('localStorage.last').includes('NEWKEY'));
  },
  async '캘린더 동기화'(t) {
    const titles = () => t.plain('state.tasks.filter((x) => x.icsKey).map((x) => x.title + "@" + x.fixed).sort()');
    t.run("state.ics = 'http://x'");
    // 12시 기준: 10시 일정은 끝, 15시는 예정, 23시는 시간대 밖, 12:30은 곧 시작
    t.nudge.feed = cal(ev('past', '1000', '1100'), ev('later', '1500', '1600'), ev('night', '2300', '2330'), ev('soon', '1230', '1300'));
    await t.run('syncCalendar()');
    assert.deepStrictEqual(titles(), ['later@15:00', 'soon@12:30']);

    await t.run('syncCalendar()'); // 다시 읽어도 겹치지 않는다
    assert.strictEqual(titles().length, 2);

    t.nudge.feed = cal(ev('later', '1500', '1600'), ev('new', '1700', '1800')); // 지워진 건 사라지고 새 건 생긴다
    await t.run('syncCalendar()');
    assert.deepStrictEqual(titles(), ['later@15:00', 'new@17:00']);

    t.run("state.tasks.find((x) => x.title === 'later').done = true"); // 끝낸 건 캘린더에서 사라져도 남는다
    t.nudge.feed = cal(ev('new', '1700', '1800'));
    await t.run('syncCalendar()');
    assert.deepStrictEqual(titles(), ['later@15:00', 'new@17:00']);
    assert.deepStrictEqual(t.plain('reschedule().map((x) => x.title + "@" + fmt(x.start))'), ['new@17:00']);

    // 시작→완료를 눌러도 시간 추정 기록에는 안 들어간다
    t.run("state.tasks.find((x) => x.title === 'new').startedAt = Date.now() - 20 * 60000; finish(state.tasks.find((x) => x.title === 'new').id)");
    assert.strictEqual(t.run('state.history.length'), 0);

    // 주소를 비우면 아직 안 한 캘린더 일정이 지워진다
    t.nudge.feed = cal(ev('again', '1900', '2000'));
    await t.run('syncCalendar()');
    assert.deepStrictEqual(titles(), ['again@19:00', 'later@15:00', 'new@17:00']);
    t.run("state.ics = ''; $('ics').value = ''");
    await t.run("$('ics-go').onclick()");
    assert.deepStrictEqual(titles(), ['later@15:00', 'new@17:00']);

    // 네트워크가 실패하면 기존 일정은 그대로 두고 에러를 올린다
    t.run("state.ics = 'http://x'");
    t.nudge.fetchIcs = async () => { throw new Error('HTTP 404'); };
    await assert.rejects(t.run('syncCalendar()'), /HTTP 404/);
    assert.deepStrictEqual(titles(), ['later@15:00', 'new@17:00']);
  },

  async '캘린더 카드에는 미루기·2분 규칙이 없다'(t) {
    push(t, task('회의', { icsKey: 'k|d', fixed: '12:30', min: 60, startedAt: 1 })); // 오래전에 시작한 걸로 표시
    const card = t.run("nowCard({ ...task('회의'), start: 750 })");
    assert.deepStrictEqual(buttons(card).filter(Boolean), ['했어']);
  },

  async '잘못 누른 "했어"는 되돌리기로 원래대로 돌아온다'(t) {
    push(t, task('A'), task('B'));
    t.run("task('A').startedAt = Date.now() - 20 * 60000"); // 가짜 시계 기준으로 20분 전
    t.run("state.goals.push({ id: 'g1', title: 'G', due: '2026-12-10', totalMin: 600, doneMin: 100 }); task('B').goalId = 'g1'");
    t.run('render()'); // 앱은 매분 그리니 20분 지난 일은 2분 알림을 이미 보낸 상태다
    // 마감 몫(B)은 그릴 때마다 시간이 다시 정해져서, 되돌리기가 건드리는 것만 본다.
    const snapshot = () => t.plain("({ A: task('A'), B: { done: task('B').done }, doneMin: state.goals[0].doneMin, history: state.history, log: state.log })");
    const before = snapshot();

    t.run("finish('A')");
    assert.strictEqual(t.run("task('A').done"), true);
    assert.strictEqual(t.run('state.history.length'), 1);
    assert.ok(t.run('notice').includes('A'), t.run('notice'));
    assert.ok(t.run('undo && notice === undo.text'));

    t.run('undoFinish()');
    assert.deepStrictEqual(snapshot(), before);
    assert.strictEqual(t.run('notice'), '');

    t.run("finish('B')"); // 마감 몫을 끝냈다면 쌓인 시간도 원래대로
    assert.ok(t.run('state.goals[0].doneMin') > 100);
    t.run('undoFinish()');
    assert.deepStrictEqual(snapshot(), before);

    t.run("finish('A'); notice = '다른 알림'"); // 다른 일이 생기면 버튼은 사라진다
    assert.ok(!t.run('undo && notice === undo.text'));
  },

  async '마감의 마지막 몫을 되돌리면 마감도 돌아온다'(t) {
    const goal = (id, totalMin) => ({ id, title: id, due: '2026-11-28', totalMin, doneMin: 0 });
    t.run(`state.goals.push(...${JSON.stringify([goal('g1', 60), goal('g2', 120)])}); render()`);
    const chunk = () => t.run("(state.tasks.find((x) => x.goalId === 'g1' && !x.done) || {}).id");
    const id = chunk();
    const before = t.plain('state.goals');

    t.run(`finish('${id}')`); // 다 채운 마감은 목록에서 빠진다
    assert.deepStrictEqual(t.plain('state.goals.map((g) => g.id)'), ['g2']);
    t.run('undoFinish()');
    assert.deepStrictEqual(t.plain('state.goals'), before);
    assert.strictEqual(chunk(), id);
  },

  async '할 일이 넘쳐 내일로 옮겨도 되돌리기 버튼이 보인다'(t) {
    for (let i = 0; i < 12; i++) push(t, task('e' + i, { min: 60 }));
    t.run("render(); finish('e0')");
    assert.ok(t.run("state.tasks.some((x) => x.date === day(1))"));
    assert.ok(t.run('undo && notice === undo.text'), t.run('notice'));
    t.run('undoFinish()');
    assert.strictEqual(t.run("task('e0').done"), false);
    assert.ok(t.run('notice').includes('내일로 옮겼어')); // 되돌리기가 끝나면 다시 알려준다
  },

  async '제미나이가 빈 목록을 줘도 할 일과 메모가 사라지지 않는다'(t) {
    t.run("state.key = 'K'");
    for (const bad of [[], [{ title: ' ' }], [null], {}]) {
      t.nudge.plan = async () => bad;
      t.run('state.tasks = []');
      push(t, task('큰 일'));
      await t.run("fix(task('큰 일'), 'vague')");
      assert.strictEqual(t.run('state.tasks.length'), 3);
      assert.ok(t.run("state.tasks.every((x) => x.title.startsWith('큰 일: '))"));

      t.run("state.tasks = []; $('memo').value = '자소서'");
      await t.run('add()');
      assert.deepStrictEqual(t.plain('state.tasks.map((x) => x.title)'), ['자소서']);
    }
  },

  async '시작한 일은 다른 할 일이 생겨도 지금 할 일로 남는다'(t) {
    push(t, task('W', { min: 60 }));
    t.run("render(); begin('W')");
    push(t, task('짧고 중요', { min: 5, prio: 3 }));
    assert.strictEqual(t.run('reschedule()[0].id'), 'W');
  },

  async '컨디션을 바꿔도 되돌릴 수 있다 (남은 600분)'(t) {
    for (let i = 0; i < 11; i++) push(t, task('e' + i, { min: 60 }));
    const today = () => t.plain("state.tasks.filter((x) => x.date === day(0)).length");
    assert.strictEqual(t.plain('reschedule().length'), 8); // 보통 480분
    t.run("setEnergy('low')");
    assert.strictEqual(today(), 5); // 낮음 300분
    t.run("setEnergy('mid')");
    assert.strictEqual(today(), 8); // 되돌아온다
    t.run("setEnergy('high')");
    assert.strictEqual(today(), 9); // 높음 570분
    // 내가 직접 미룬 건 컨디션이 올라도 오늘로 안 돌아온다
    t.run("globalThis.p = state.tasks.find((x) => x.date === day(0)).id; postpone(p)");
    t.run("setEnergy('mid'); setEnergy('high')");
    assert.strictEqual(t.plain('task(p).date === day(1)'), true);
    assert.strictEqual(today(), 9); // 빈자리는 다른 일이 채운다
    t.run("state.energy.date = '2000-01-01'"); // 다음 날이 되면 보통으로
    assert.strictEqual(t.plain('energy()'), 'mid');
  },

  // 화면 카드의 할 일은 layout이 만든 복사본이다. 원본(state)을 고쳐야 저장된다.
  async '"이어서 할래"가 원본에 저장된다'(t) {
    push(t, task('자소서', { startedAt: Date.UTC(2026, 10, 28, 0, 0) - 9 * 3600 * 1000 })); // 12:00 기준 한참 전에 시작
    const card = t.run("nowCard({ ...task('자소서'), start: 720 })");
    assert.deepStrictEqual(buttons(card), ['이어서 할래', '여기까지']);
    card.kids[card.kids.length - 1].kids[0].onclick();
    assert.strictEqual(t.plain("task('자소서').twoDone"), true);
  },

  async '3번 미룬 이유 처방이 원본에 저장된다'(t) {
    push(t, task('a', { skips: 3 }), task('b', { skips: 3 }), task('c', { skips: 3 }));
    const copy = (id) => `{ ...task('${id}'), start: 720 }`;
    await t.run(`fix(${copy('a')}, 'lazy')`);
    assert.deepStrictEqual(t.plain("[task('a').min, task('a').skips]"), [5, 0]);
    await t.run(`fix(${copy('b')}, 'busy')`);
    assert.strictEqual(t.plain("task('b').date > day(0)"), true);
    assert.strictEqual(t.plain("task('b').skips"), 0);
    await t.run(`fix(${copy('c')}, 'drop')`);
    assert.strictEqual(t.plain("task('c') === undefined"), true);
  },

  async '리포트: 기록 → 숫자 → AI 한마디'(t) {
    push(t, task('자소서'), task('운동'), task('회의', { icsKey: 'k|d', fixed: '15:00' }));
    t.run("postpone('자소서'); postpone('운동')"); // skip 2
    t.run("postpone('회의')"); // 캘린더 일정은 기록하지 않는다
    t.run("task('자소서').date = day(0); postpone('자소서')"); // skip 3
    t.run("finish('운동')"); // done 1
    assert.deepStrictEqual(t.plain('state.log.map((e) => e.type)'), ['skip', 'skip', 'skip', 'done']);
    t.run("fix(task('자소서'), 'busy')");
    assert.strictEqual(t.plain('state.log.at(-1).type'), 'busy');

    t.run('renderReport()');
    const body = () => t.els['rep-body'].out;
    assert.ok(body()[0].includes('1개 끝냈고, 3번 미뤘어'), body()[0]);
    assert.ok(body().some((l) => l.includes('자소서 2번')));
    assert.ok(body().some((l) => l.includes('"시간이 없어서"')));

    // 키가 없으면 보내지 않고, 키가 있고 기록이 충분하면 한 번 보낸다. 키는 프롬프트에 섞이지 않는다.
    const said = [];
    t.nudge.say = async (p, k) => { said.push([p, k]); return '  패턴이야\n원인이야\n해봐  '; };
    await t.run("$('rep-ai').onclick()");
    assert.strictEqual(said.length, 0);
    assert.ok(t.els['rep-status'].textContent.includes('키'));
    t.run("state.key = 'SECRET'");
    await t.run("$('rep-ai').onclick()");
    assert.strictEqual(said.length, 1);
    assert.ok(said[0][0].includes('"skips":3'));
    assert.ok(!said[0][0].includes('SECRET'));
    assert.strictEqual(body().at(-1), '패턴이야\n원인이야\n해봐');
  },
};

(async () => {
  for (const [name, fn] of Object.entries(cases)) {
    try { await fn(boot()); console.log('ok  -', name); } catch (e) { console.error('FAIL -', name, '\n', e); process.exitCode = 1; }
  }
  if (!process.exitCode) console.log('ui ok');
})();
