const assert = require('assert');
const { parseRules, normalize, layout, calibrate, dayDiff, dailyShare, toMin, parseIcs, ENERGY, weekReport } = require('../scheduler');

// 규칙형 파싱
const p = parseRules('자소서, 운동, 병원 9시반, 정산 오후 3시, 공부 14:20');
assert.deepStrictEqual(p.map((t) => [t.title, t.fixed]), [
  ['자소서', ''], ['운동', ''], ['병원', '09:30'], ['정산', '15:00'], ['공부', '14:20'],
]);

// 정규화: 모델 출력 범위 보정
const n = normalize({ title: ' x ', fixed: '25:99', prio: 9, min: 9999, first: '' });
assert.deepStrictEqual([n.fixed, n.prio, n.min], ['', 3, 240]);
assert.strictEqual(normalize({ title: '  ' }), null);

// 욕심 컷: 9시~22시(780분)의 80%=624분. 60분짜리 11개(660분) 중 10개만 들어간다.
const mk = (i, extra) => ({ id: i, title: `t${i}`, fixed: '', prio: 2, min: 60, done: false, ...extra });
const many = Array.from({ length: 11 }, (_, i) => mk(i));
const r = layout(many, toMin('09:00'));
assert.strictEqual(r.placed.length, 10);
assert.strictEqual(r.moved.length, 1);

// 컨디션: 낮으면 6개(390분), 높으면 11개 전부. 중요한 것부터 남는다.
const imp = Array.from({ length: 11 }, (_, i) => mk(i, { prio: i < 2 ? 3 : 1 }));
const lo = layout(imp, toMin('09:00'), ENERGY.low);
assert.strictEqual(lo.placed.length, 6);
assert([0, 1].every((i) => lo.placed.some((t) => t.id === i)));
assert.strictEqual(layout(imp, toMin('09:00'), ENERGY.high).placed.length, 11);

// 고정 일정은 제 시각에 놓이고, 다른 일은 겹치지 않는다.
const r2 = layout([mk(1, { fixed: '10:00', min: 60 }), mk(2, { min: 90 })], toMin('09:00'));
const fixed = r2.placed.find((t) => t.id === 1);
const other = r2.placed.find((t) => t.id === 2);
assert.strictEqual(fixed.start, toMin('10:00'));
assert(other.start + other.min <= fixed.start || other.start >= fixed.start + fixed.min);

// 밀리면 다시 짜줌: 지난 고정 일정은 지금 이후로 재배치된다.
const r3 = layout([mk(1, { fixed: '10:00', min: 30 })], toMin('13:02'));
assert.strictEqual(r3.placed[0].start, toMin('13:05'));

// 이미 시작한 캘린더 일정(12:30~13:30)은 지금(13:02)에도 그 시간을 막고, 다른 일은 끝난 뒤에 놓인다.
const r5 = layout([mk(1, { fixed: '12:30', min: 60, icsKey: 'k', prio: 3 }), mk(2, { min: 30 })], toMin('13:02'));
assert.strictEqual(r5.placed.find((t) => t.id === 1).start, toMin('12:30'));
assert(r5.placed.find((t) => t.id === 2).start >= toMin('13:30'));

// 하루가 거의 끝났으면 못 넣는 건 moved로 간다.
const r4 = layout([mk(1, { min: 60 })], toMin('21:30'));
assert.strictEqual(r4.moved.length, 1);

// 완료된 건 배치하지 않는다.
assert.strictEqual(layout([mk(1, { done: true })], toMin('09:00')).placed.length, 0);

// 시간 추정 보정: 같은 제목 2번 이상이면 최근 3번 평균
const hist = (title, est, actual) => ({ title, est, actual });
let c = calibrate({ title: '자소서', min: 30 }, [hist('자소서', 30, 70), hist('자소서', 30, 80), hist('자소서', 30, 75)]);
assert.strictEqual(c.min, 75);
// 제목이 달라도 기록이 3개 이상이고 늘 1.2배 넘게 걸리면 배율로 늘린다
c = calibrate({ title: '새일', min: 30 }, [hist('a', 30, 60), hist('b', 20, 40), hist('c', 40, 80)]);
assert.strictEqual(c.min, 60);
// 기록이 적거나 잘 맞추는 사람이면 그대로
assert.strictEqual(calibrate({ title: 'x', min: 30 }, [hist('a', 30, 60)]).min, 30);
assert.strictEqual(calibrate({ title: 'x', min: 30 }, [hist('a', 30, 30), hist('b', 30, 31), hist('c', 30, 29)]).min, 30);

// 마감 역산: 오늘 포함 남은 날로 나눈다
assert.strictEqual(dayDiff('2026-12-01', '2026-12-05'), 4);
assert.strictEqual(dailyShare(600, 5), 120);
assert.strictEqual(dailyShare(600, 4), 150); // 하루 빠지면 몫이 늘어난다
assert.strictEqual(dailyShare(3, 0), 5); // 마감이 지났어도 0으로 나누지 않는다

// iCal: 한 번짜리, 시간대 없는 로컬 시각, 접힌 줄, 이스케이프
const ics = (...evs) => `BEGIN:VCALENDAR\r\n${evs.map((e) => `BEGIN:VEVENT\r\n${e}\r\nEND:VEVENT\r\n`).join('')}END:VCALENDAR`;
let ev = parseIcs(ics('UID:a\r\nDTSTART:20261128T143000\r\nDTEND:20261128T153000\r\nSUMMARY:팀\\, 회\r\n 의'), '2026-11-28');
assert.deepStrictEqual(ev.map((e) => [e.title, e.fixed, e.min]), [['팀, 회의', '14:30', 60]]);
assert.strictEqual(parseIcs(ics('UID:a\r\nDTSTART:20261128T143000'), '2026-11-29').length, 0);
// Z(UTC) 시각은 내 시간대로 바뀐다. 어느 시간대에서 돌려도 같게 만든다.
const z = new Date(2026, 10, 28, 9, 15).toISOString().replace(/[-:]|\.\d+/g, '');
assert.strictEqual(parseIcs(ics(`UID:z\r\nDTSTART:${z}`), '2026-11-28')[0].fixed, '09:15');
// 파라미터 따옴표 안에 ':'가 있어도(Outlook식 TZID) 시각을 읽는다
const q = parseIcs(ics('UID:q\r\nDTSTART;TZID="(UTC+09:00) Seoul":20261128T100000\r\nSUMMARY:a: b'), '2026-11-28');
assert.deepStrictEqual(q.map((e) => [e.title, e.fixed]), [['a: b', '10:00']]);
// 종일 일정과 취소된 일정은 건너뛴다
assert.strictEqual(parseIcs(ics('UID:d\r\nDTSTART;VALUE=DATE:20261128', 'UID:c\r\nDTSTART:20261128T100000\r\nSTATUS:CANCELLED'), '2026-11-28').length, 0);
// 주 반복: 2026-11-02(월) 시작, 월·수마다
const wk = ics('UID:w\r\nDTSTART;TZID=Asia/Seoul:20261102T100000\r\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE');
assert.deepStrictEqual(['2026-11-04', '2026-11-03', '2026-11-09', '2026-11-01'].map((d) => parseIcs(wk, d).length), [1, 0, 1, 0]);
// 격주, 횟수 제한, 빠진 날(EXDATE), UNTIL
const biw = ics('UID:b\r\nDTSTART:20261102T100000\r\nRRULE:FREQ=WEEKLY;INTERVAL=2');
assert.deepStrictEqual(['2026-11-09', '2026-11-16'].map((d) => parseIcs(biw, d).length), [0, 1]);
const cnt = ics('UID:n\r\nDTSTART:20261102T100000\r\nRRULE:FREQ=WEEKLY;COUNT=2');
assert.deepStrictEqual(['2026-11-09', '2026-11-16'].map((d) => parseIcs(cnt, d).length), [1, 0]);
assert.strictEqual(parseIcs(ics('UID:x\r\nDTSTART:20261102T100000\r\nRRULE:FREQ=DAILY\r\nEXDATE:20261104T100000'), '2026-11-04').length, 0);
assert.strictEqual(parseIcs(ics('UID:u\r\nDTSTART:20261102T100000\r\nRRULE:FREQ=DAILY;UNTIL=20261105T000000'), '2026-11-06').length, 0);
// 반복 중 하루만 시간을 바꾼 일정은 원래 자리를 대신한다
const mv = ics('UID:m\r\nDTSTART:20261102T100000\r\nRRULE:FREQ=DAILY', 'UID:m\r\nRECURRENCE-ID:20261105T100000\r\nDTSTART:20261105T160000');
assert.deepStrictEqual(parseIcs(mv, '2026-11-05').map((e) => e.fixed), ['16:00']);

// 미루기 리포트: 7일 안 기록만 센다
const L = (type, d, h, title = 'x') => ({ type, title, d, h });
const rep = weekReport([
  L('done', '2026-11-28', 14), L('done', '2026-11-27', 14), L('done', '2026-11-26', 9),
  L('skip', '2026-11-28', 21, '자소서'), L('skip', '2026-11-27', 21, '자소서'), L('skip', '2026-11-26', 10, '운동'),
  L('vague', '2026-11-28', 21), L('vague', '2026-11-27', 21), L('lazy', '2026-11-25', 21),
  L('done', '2026-11-21', 14), // 8일 전: 제외
], '2026-11-28');
assert.deepStrictEqual([rep.done, rep.skips, rep.doneHour, rep.skipHour], [3, 3, 14, 21]);
assert.deepStrictEqual(rep.reasons, [['vague', 2], ['lazy', 1]]);
assert.deepStrictEqual(rep.titles, [['자소서', 2]]);
// 기록이 없거나 시간대가 흩어져 있으면 패턴을 만들지 않는다
const none = weekReport([L('done', '2026-11-28', 9), L('done', '2026-11-28', 15)], '2026-11-28');
assert.deepStrictEqual([none.doneHour, none.skipHour, none.reasons.length, none.titles.length], [null, null, 0, 0]);

// "3시간"은 시각이 아니라 길이다
assert.deepStrictEqual(parseRules('3시간 공부, 2시간 회의 4시').map((t) => [t.title, t.fixed]), [['3시간 공부', ''], ['2시간 회의', '16:00']]);

// 시작한 일은 시간이 모자라거나 하루가 끝나도 밀리지 않고, 다른 일은 그 뒤에 온다
{
  const w = { id: 'w', min: 40, prio: 1, fixed: '', startedAt: 1 };
  const ids = (tasks, now) => layout(tasks, now).placed.map((t) => t.id);
  assert.deepStrictEqual(ids([w], 21 * 60 + 40), ['w']);
  assert.deepStrictEqual(ids([w], 22 * 60 + 30), ['w']);
  const { placed } = layout([{ id: 'n', min: 5, prio: 3, fixed: '' }, w], 720);
  assert.deepStrictEqual(placed.map((t) => [t.id, t.start]), [['w', 720], ['n', 760]]);
  // 고정 시각이 된 일은 알림이 가도록 그때만 앞에 온다
  const fx = { id: 'f', min: 30, prio: 2, fixed: '12:30' };
  assert.deepStrictEqual(ids([w, fx], 740), ['w', 'f']);
  assert.deepStrictEqual(ids([w, fx], 750), ['f', 'w']);
  // 둘 다 시작했으면 나중에 시작한 일이 먼저다
  assert.deepStrictEqual(ids([w, { ...fx, startedAt: 2 }], 750), ['f', 'w']);
}

console.log('ok');
