// 순수 함수만 둔다. 렌더러(<script>)와 test.js(require) 양쪽에서 쓴다.
const DAY_START = 9 * 60;
const DAY_END = 22 * 60;
const BUFFER = 0.8; // 가용 시간의 80%만 채운다. 나머지는 밀릴 여유.
// 컨디션별로 하루에 채우는 비율. 낮은 날은 중요한 것만 남고 나머지는 내일로 간다(우선순위 순으로 채우니까).
const ENERGY = { low: 0.5, mid: BUFFER, high: 0.95 };

const toMin = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// 규칙형 백업: "자소서, 운동, 병원 9시반" → 할 일 목록.
// shortcut: 오전/오후 표시 없이 1~7시는 오후로 간주, 날짜·요일 표현은 못 읽음, 필요해지면 규칙 추가.
function parseRules(text) {
  return text.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean).map((s) => {
    const m = s.match(/(오전|오후)?\s*(\d{1,2})(?::(\d{2})|시(?!간)(?:\s*(반|\d{1,2})\s*분?)?)/);
    let fixed = '';
    let title = s;
    if (m) {
      let h = Number(m[2]);
      if (m[1] === '오후' && h < 12) h += 12;
      else if (!m[1] && h < 8) h += 12;
      const min = m[3] ? Number(m[3]) : m[4] === '반' ? 30 : Number(m[4] || 0);
      if (h < 24 && min < 60) {
        fixed = fmt(h * 60 + min);
        title = s.replace(m[0], '').trim() || s;
      }
    }
    return { title, fixed, prio: 2, min: 30, first: `${title} 관련 화면부터 열기` };
  });
}

// 모델 출력은 믿지 않고 범위를 맞춘다.
function normalize(t) {
  const title = String(t.title || '').trim().slice(0, 80);
  if (!title) return null;
  return {
    title,
    fixed: /^([01]\d|2[0-3]):[0-5]\d$/.test(t.fixed) ? t.fixed : '',
    prio: Math.min(3, Math.max(1, Math.round(Number(t.prio)) || 2)),
    min: Math.min(240, Math.max(5, Math.round(Number(t.min)) || 30)),
    first: String(t.first || '').trim().slice(0, 120) || `${title} 관련 화면부터 열기`,
  };
}

// 남은 할 일을 now 이후 빈 시간에 배치한다. 못 들어가는 건 moved로 돌려준다(욕심 컷).
function layout(tasks, now, buffer = BUFFER) {
  const start = Math.max(DAY_START, Math.ceil(now / 5) * 5);
  const todo = tasks.filter((t) => !t.done);
  // 지나간 고정 일정은 일반 할 일처럼 다시 배치한다. 단, 이미 시작한 캘린더 일정은 끝날 때까지 그 시간을 막는다.
  const live = (t) => t.icsKey && toMin(t.fixed) < start && toMin(t.fixed) + t.min > start;
  // 시작한 일은 지금 자리에 붙들어 둔다. 캘린더 일정은 시작했어도 제 시각에 둔다.
  const started = (t) => t.startedAt && !t.icsKey;
  const isFixed = (t) => !started(t) && t.fixed && ((toMin(t.fixed) >= start && toMin(t.fixed) < DAY_END) || live(t));

  // 정렬이 순서를 지키므로, 시각이 같으면 고정 일정이 먼저 온다(제때 알림이 가도록).
  const pinned = [
    ...todo.filter(isFixed).map((t) => ({ ...t, start: toMin(t.fixed) })),
    ...todo.filter(started).sort((a, b) => b.startedAt - a.startedAt).map((t) => ({ ...t, start })),
  ];
  const busy = pinned
    .map((t) => [t.start, t.start + t.min])
    .sort((a, b) => a[0] - b[0]);
  const free = [];
  let cur = start;
  for (const [s, e] of busy) {
    if (s > cur) free.push([cur, s]);
    cur = Math.max(cur, e);
  }
  if (cur < DAY_END) free.push([cur, DAY_END]);

  let budget = Math.floor(free.reduce((a, [s, e]) => a + e - s, 0) * buffer);
  const placed = [...pinned];
  const moved = [];
  const rest = todo.filter((t) => !isFixed(t) && !started(t)).sort((a, b) => b.prio - a.prio || a.min - b.min);
  for (const t of rest) {
    const slot = budget >= t.min && free.find(([s, e]) => e - s >= t.min);
    if (!slot) { moved.push(t); continue; }
    placed.push({ ...t, start: slot[0] });
    slot[0] += t.min;
    budget -= t.min;
  }
  placed.sort((a, b) => a.start - b.start);
  return { placed, moved };
}

const round5 = (m) => Math.max(5, Math.round(m / 5) * 5);

// 시간 추정 보정. 같은 제목을 2번 이상 해봤으면 최근 3번 평균, 아니면 전체 기록의 평균 배율로 늘린다.
// shortcut: 제목이 정확히 같아야 같은 일로 본다, 비슷한 제목까지 묶으려면 모델에 맡길 것.
function calibrate(task, history) {
  const same = history.filter((r) => r.title === task.title).slice(-3);
  if (same.length >= 2) {
    const avg = round5(same.reduce((a, r) => a + r.actual, 0) / same.length);
    return { min: avg, why: `"${task.title}" 지난 ${same.length}번 평균 ${avg}분 걸렸어. 이번엔 ${avg}분으로 잡았어.` };
  }
  const recent = history.slice(-10);
  if (recent.length >= 3) {
    const ratio = recent.reduce((a, r) => a + r.actual, 0) / recent.reduce((a, r) => a + r.est, 0);
    if (ratio > 1.2) {
      const min = round5(task.min * Math.min(ratio, 3));
      return { min, why: `보통 예상의 ${ratio.toFixed(1)}배 걸려서 "${task.title}"를 ${task.min}분에서 ${min}분으로 늘렸어.` };
    }
  }
  return { min: task.min, why: '' };
}

// 마감 역산. daysLeft는 오늘 포함. 하루 빠지면 다음 호출에서 남은 날로 자동으로 다시 나뉜다.
const dayDiff = (a, b) => Math.round((new Date(b + 'T00:00') - new Date(a + 'T00:00')) / 864e5);
const dailyShare = (remaining, daysLeft) => round5(remaining / Math.max(1, daysLeft));

// ---- iCal(.ics) 읽기: 오늘(ymd) 일어나는 일정만 뽑는다. ----
const pad2 = (n) => String(n).padStart(2, '0');
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

// "20261128T143000[Z]" → 로컬 날짜/분/타임스탬프. 시각 없는 종일 일정은 null.
// shortcut: TZID는 무시하고 내 컴퓨터 시간대로 본다, 해외 시간대 일정을 쓰게 되면 변환 추가.
function icsTime(v) {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)?(Z)?$/.exec(String(v).trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1, 6).map(Number);
  const dt = m[7] ? new Date(Date.UTC(y, mo - 1, d, h, mi)) : new Date(y, mo - 1, d, h, mi);
  return { date: `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`, min: dt.getHours() * 60 + dt.getMinutes(), ts: dt.getTime() };
}

// 반복 일정이 ymd에 일어나는지. 시작일부터 하루씩 세니 INTERVAL, BYDAY, COUNT가 한 방식으로 맞는다.
// shortcut: 일/주 반복만 읽는다. 월/연 반복은 첫 날에만 나온다, 쓰게 되면 규칙 추가.
function occurs(start, rrule, ymd) {
  const r = Object.fromEntries(rrule.split(';').map((p) => p.split('=')));
  const days = dayDiff(start, ymd);
  if (days < 0) return false;
  if (r.FREQ !== 'DAILY' && r.FREQ !== 'WEEKLY') return days === 0;
  if (r.UNTIL) {
    const u = icsTime(r.UNTIL)?.date || `${r.UNTIL.slice(0, 4)}-${r.UNTIL.slice(4, 6)}-${r.UNTIL.slice(6, 8)}`;
    if (ymd > u) return false;
  }
  const iv = Number(r.INTERVAL) || 1;
  const sd = new Date(start + 'T00:00').getDay();
  const byday = (r.BYDAY || WD[sd]).split(',');
  const hit = (d) => (r.FREQ === 'DAILY'
    ? d % iv === 0
    : Math.floor((d + (sd + 6) % 7) / 7) % iv === 0 && byday.includes(WD[(sd + d) % 7]));
  if (!hit(days)) return false;
  if (!r.COUNT) return true;
  let n = 0;
  for (let i = 0; i <= days; i++) if (hit(i)) n++;
  return n <= Number(r.COUNT);
}

// → [{ key, title, fixed: 'HH:MM', min }]. 같은 일정은 같은 key라서 다시 읽어도 겹치지 않는다.
function parseIcs(text, ymd) {
  const events = [];
  let ev = null;
  for (const line of String(text).replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    if (line === 'BEGIN:VEVENT') ev = { ex: [] };
    else if (line === 'END:VEVENT') { if (ev) events.push(ev); ev = null; }
    else if (ev) {
      // 이름[;파라미터]:값. 파라미터의 따옴표 안에는 ':'가 있을 수 있다(TZID="(UTC+09:00) Seoul").
      const m = /^([^;:]+)(?:;(?:[^:"]|"[^"]*")*)?:(.*)$/.exec(line);
      if (!m) continue;
      const name = m[1].toUpperCase();
      if (name === 'EXDATE') ev.ex.push(...m[2].split(','));
      else ev[name] = m[2];
    }
  }
  // 반복 중 이날만 바꾼 일정(RECURRENCE-ID)은 원래 반복 자리를 대신한다.
  const replaced = new Set(events.filter((e) => e['RECURRENCE-ID']).map((e) => `${e.UID}|${icsTime(e['RECURRENCE-ID'])?.date}`));
  const out = [];
  for (const e of events) {
    const s = e.DTSTART && icsTime(e.DTSTART);
    if (!s || e.STATUS === 'CANCELLED') continue;
    const on = e.RRULE && !e['RECURRENCE-ID']
      ? occurs(s.date, e.RRULE, ymd) && !replaced.has(`${e.UID}|${ymd}`) && !e.ex.some((x) => icsTime(x)?.date === ymd)
      : s.date === ymd;
    if (!on) continue;
    const end = e.DTEND && icsTime(e.DTEND);
    out.push({
      key: `${e.UID}|${ymd}`,
      title: String(e.SUMMARY || '일정').replace(/\\n/gi, ' ').replace(/\\(.)/g, '$1'),
      fixed: fmt(s.min),
      min: end ? Math.round((end.ts - s.ts) / 60000) : 60,
    });
  }
  return out;
}

// ---- 미루기 리포트: 지난 7일 기록(log)을 센다. ----
// log 항목: { type: 'done'|'skip'|'vague'|'lazy'|'busy'|'drop', title, d: 'YYYY-MM-DD', h: 0~23 }
const rank = (arr) => {
  const m = {};
  arr.forEach((k) => { m[k] = (m[k] || 0) + 1; });
  return Object.entries(m).sort((a, b) => b[1] - a[1]);
};

function weekReport(log, today) {
  const week = log.filter((e) => { const n = dayDiff(e.d, today); return n >= 0 && n <= 6; });
  const of = (type) => week.filter((e) => e.type === type);
  // 두 번 이상 겹친 시간대만 패턴으로 친다.
  const hour = (list) => { const r = rank(list.map((e) => e.h)); return r.length && r[0][1] >= 2 ? Number(r[0][0]) : null; };
  return {
    done: of('done').length,
    skips: of('skip').length,
    reasons: rank(week.filter((e) => ['vague', 'lazy', 'busy', 'drop'].includes(e.type)).map((e) => e.type)),
    titles: rank(of('skip').map((e) => e.title)).filter(([, n]) => n >= 2).slice(0, 3),
    doneHour: hour(of('done')),
    skipHour: hour(of('skip')),
  };
}

if (typeof module !== 'undefined') module.exports = { parseRules, normalize, layout, calibrate, dayDiff, dailyShare, toMin, fmt, parseIcs, ENERGY, weekReport, DAY_START, DAY_END };
