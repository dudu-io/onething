// 실제 Electron 창으로 끝까지 확인한다.
//   npm run test:e2e         빠른 검사 (약 40초)
//   npm run test:e2e:slow    2분 알림을 실제로 기다리는 검사까지 (약 3분)
//   NUDGE_EXE=dist/win-unpacked/Nudge.exe npm run test:e2e   빌드한 exe로 같은 검사를 돌린다
//   NUDGE_REAL_TOAST=1 npm run test:e2e   Windows 알림을 실제로 띄워 보는 검사까지 한다(기본은 안 띄움)
// 주의: 창이 뜨고, Ctrl+Shift+N 키 입력을 실제로 보낸다. Windows 전용이다.
const { ROOT, OUT, appCommand, sleep, evalIn, shot, launch, EL } = require('./lib');
const { execSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

if (process.platform !== 'win32') { console.log('e2e는 Windows 전용이라 건너뜀'); process.exit(0); }

const slow = process.argv[2] === 'slow';
const realToast = !!process.env.NUDGE_REAL_TOAST; // 기본은 알림을 기록만 하고 화면에는 안 띄운다
const results = [];
const check = (name, ok, detail = '') => { results.push([ok ? 'PASS' : 'FAIL', name, detail]); };

const pad = (n) => String(n).padStart(2, '0');
const icsTime = (ms) => { const d = new Date(ms); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`; };
const calEvent = (uid, startMs, mins) =>
  `BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:${icsTime(startMs)}\r\nDTEND:${icsTime(startMs + mins * 60000)}\r\nSUMMARY:${uid}\r\nEND:VEVENT\r\n`;
const minutesOf = (ms) => new Date(ms).getHours() * 60 + new Date(ms).getMinutes();

(async () => {
  const userData = path.join(OUT, 'userdata');
  fs.rmSync(userData, { recursive: true, force: true });

  // 앱은 하루를 9~22시로 보니까, 그 밖의 시각에 돌리면 할 일이 전부 내일로 가서 결과가 달라진다.
  // 그럴 땐 화면 시계만 오늘 14:00으로 옮겨서 검사한다(실제 컴퓨터 시계는 그대로).
  const real = new Date();
  const hour = real.getHours() + real.getMinutes() / 60;
  const offset = hour >= 9 && hour <= 19.5 ? 0 : new Date(real.getFullYear(), real.getMonth(), real.getDate(), 14, 0).getTime() - real.getTime();
  if (offset) console.log('지금은 9~19:30 밖이라 앱의 시계를 14:00으로 옮겨서 검사해요.\n');

  // 가짜 캘린더 서버: 지금 진행 중인 일정 하나, 70분 뒤 일정 하나 (서로 안 겹침)
  const now = Date.now() + offset;
  const feed = `BEGIN:VCALENDAR\r\n${calEvent('회의-곧', now + 70 * 60000, 60)}${calEvent('세미나-진행중', now - 10 * 60000, 60)}END:VCALENDAR`;
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/calendar'); r.end(feed); });
  await new Promise((r) => srv.listen(8099, '127.0.0.1', r));

  const app = await launch({ userData });
  const { page, main } = app;
  if (offset) {
    await evalIn(page, `(() => {
      const Real = Date; const off = ${offset};
      globalThis.Date = class extends Real {
        constructor(...a) { if (a.length) super(...a); else super(Real.now() + off); }
        static now() { return Real.now() + off; }
      };
      render(); return 1;
    })()`);
  }
  const click = (txt) => evalIn(page, `(() => { const b = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(txt)}); if (b) b.click(); return !!b; })()`);
  const has = (txt) => evalIn(page, `[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === ${JSON.stringify(txt)})`);
  const notes = async () => JSON.parse(await evalIn(main, 'JSON.stringify(globalThis.__notes)'));
  const visible = () => evalIn(main, `${EL}.BrowserWindow.getAllWindows()[0].isVisible()`);

  try {
    // 메인 프로세스에 감시를 건다: 알림 기록, 제미나이 호출만 가짜로 바꾼다(그 외 fetch는 진짜).
    await evalIn(main, `(() => {
      const { Notification } = ${EL};
      globalThis.__notes = [];
      const orig = Notification.prototype.show;
      Notification.prototype.show = function () {
        globalThis.__notes.push([this.title, this.body]);
        if (!${realToast}) return;
        this.on('failed', (e, err) => globalThis.__notes.push(['FAILED', String(err)]));
        this.on('show', () => { (globalThis.__shown ||= []).push(this.title); });
        return orig.apply(this, arguments);
      };
      globalThis.__fetches = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (url, opt) => {
        if (!String(url).includes('generativelanguage')) return realFetch(url, opt);
        globalThis.__fetches.push({ url: String(url), headers: opt.headers, body: String(opt.body) });
        const schema = String(opt.body).includes('responseSchema');
        const text = schema
          ? JSON.stringify([{ title: 'AI가 짠 일', fixed: '', prio: 3, min: 20, first: '파일 열기' }])
          : '패턴: 밤에 미뤄\\n원인: 막연함\\n행동: 첫 문장만 쓰기';
        return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) };
      };
      return 1;
    })()`);

    // ---------- 메인 프로세스 ----------
    check('알림 기능 지원', await evalIn(main, `${EL}.Notification.isSupported()`));
    const hotkey = await evalIn(main, `${EL}.globalShortcut.isRegistered('CommandOrControl+Shift+N')`);
    check('Ctrl+Shift+N 등록됨', hotkey);
    check('창 1개, alwaysOnTop', await evalIn(main, `(() => { const w = ${EL}.BrowserWindow.getAllWindows(); return w.length === 1 && w[0].isAlwaysOnTop(); })()`));

    // 트레이 아이콘 이미지: main.js의 함수를 그대로 실제 Electron에서 실행한다.
    const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8').match(/function trayIcon\(\) \{[\s\S]*?\n\}/)[0];
    const icon = await evalIn(main, `(() => { const { nativeImage } = ${EL}; ${src}; const i = trayIcon(); return { empty: i.isEmpty(), size: i.getSize(), png: i.toPNG().toString('base64') }; })()`);
    fs.writeFileSync(path.join(OUT, 'tray-icon.png'), Buffer.from(icon.png, 'base64'));
    check('트레이 아이콘 이미지가 비어 있지 않음', !icon.empty && icon.size.width > 0, JSON.stringify(icon.size));

    // ---------- 화면과 알림 ----------
    await shot(page, '1-empty');
    await evalIn(page, "$('memo').value = '자소서, 운동, 정산'; $('go').click(); 1");
    await sleep(700);
    const title = await evalIn(page, "document.querySelector('.now .title')?.textContent");
    check('메모 입력 → 지금 할 일 카드', title === '자소서', title);
    const n1 = await notes();
    check('현재 할 일 알림이 1번 간다', n1.length === 1 && n1[0][0] === '자소서', JSON.stringify(n1));
    if (realToast) {
      check('알림이 Windows에서 실패하지 않음', !n1.some((n) => n[0] === 'FAILED'), JSON.stringify(n1));
      await sleep(1500);
      const shown = JSON.parse(await evalIn(main, 'JSON.stringify(globalThis.__shown || [])'));
      check('Windows가 토스트를 실제로 표시했다고 알려온다 (show 이벤트)', shown.includes('자소서'), JSON.stringify(shown));
    }
    await evalIn(page, 'render(); render(); 1');
    check('다시 그려도 알림이 중복되지 않는다', (await notes()).length === 1);
    await shot(page, '2-tasks');

    // 푸터 레이아웃: 접힌 메뉴를 모두 펼쳤을 때
    await evalIn(page, "document.querySelectorAll('details').forEach((d) => { d.open = true; }); 1");
    await sleep(200);
    const lay = JSON.parse(await evalIn(page, "JSON.stringify({ inner: innerHeight, main: document.getElementById('main').clientHeight, footerBottom: document.querySelector('footer').getBoundingClientRect().bottom, memoTop: document.getElementById('memo').getBoundingClientRect().top })"));
    await shot(page, '3-footer-open');
    check('메뉴를 다 펼쳐도 할 일 영역이 150px 이상 남는다', lay.main >= 150, JSON.stringify(lay));
    check('메뉴를 다 펼쳐도 창 밖으로 안 넘친다', lay.footerBottom <= lay.inner + 1 && lay.memoTop >= 0, JSON.stringify(lay));
    await evalIn(page, "document.querySelectorAll('details').forEach((d) => { d.open = false; }); 1");

    // ---------- 2분 규칙 ----------
    await click('시작');
    const trial = await evalIn(page, "document.querySelector('.now .note')?.textContent");
    check('시작하면 "~까지만 해보자"가 보인다', /까지만 해보자/.test(trial || ''), trial);
    await evalIn(page, 'state.tasks.find((t) => t.startedAt).startedAt = Date.now() - 121000; render(); 1');
    check('2분 뒤 "이어서 할래/여기까지" 카드', (await has('이어서 할래')) && (await has('여기까지')));
    await shot(page, '4-two-min');
    await click('이어서 할래');
    const still = await has('이어서 할래');
    const flag = await evalIn(page, 'state.tasks.find((t) => t.startedAt)?.twoDone');
    check('"이어서 할래"를 누르면 질문이 사라지고 저장된다', !still && flag === true, `still=${still} twoDone=${flag}`);
    await click('미룰래'); // 다음 검사를 위해 정리

    // ---------- 미루기 3번 → 이유 처방 ----------
    for (const [reason, label] of [['lazy', '하기 싫어서'], ['busy', '시간이 없어서'], ['vague', '막연해서']]) {
      await evalIn(page, "state.tasks = []; state.log = []; $('memo').value = '정산'; $('go').click(); 1");
      await sleep(300);
      for (let i = 0; i < 3; i++) {
        await evalIn(page, 'state.tasks.forEach((t) => { if (!t.done) t.date = day(0); }); render(); 1');
        await click('미룰래');
      }
      const asked = await evalIn(page, "document.querySelector('.now .note')?.textContent");
      check(`3번 미루면 이유를 묻는다 (${reason})`, /세 번째/.test(asked || ''), asked);
      await click(label);
      await sleep(400);
      const s = JSON.parse(await evalIn(page, 'JSON.stringify(state.tasks.map((t) => ({ title: t.title, min: t.min, skips: t.skips, date: t.date })))'));
      const today = await evalIn(page, 'day(0)');
      if (reason === 'lazy') check('"하기 싫어서" → 5분짜리로 줄고 상태에 저장된다', s[0] && s[0].min === 5 && s[0].skips === 0, JSON.stringify(s));
      if (reason === 'busy') check('"시간이 없어서" → 다른 날로 옮겨지고 상태에 저장된다', s[0] && s[0].date > today && s[0].skips === 0, JSON.stringify(s));
      if (reason === 'vague') check('"막연해서" → 작은 단계로 쪼개진다', s.length >= 3 && s.every((x) => x.title.startsWith('정산')), JSON.stringify(s.map((x) => x.title)));
    }

    // ---------- 캘린더(ICS) ----------
    await evalIn(page, "state.tasks = []; state.log = []; $('memo').value = '운동, 정산, 청소'; $('go').click(); 1");
    await sleep(400);
    await evalIn(page, "$('ics').value = 'http://127.0.0.1:8099/cal.ics'; $('ics-go').click(); 1");
    await sleep(1200);
    const st = await evalIn(page, "$('ics-status').textContent");
    check('캘린더 가져오기 성공 메시지', /가져왔어/.test(st), st);
    const calTasks = JSON.parse(await evalIn(page, "JSON.stringify(state.tasks.filter((t) => t.icsKey).map((t) => t.title + '@' + t.fixed))"));
    check('캘린더 일정 2개가 들어온다', calTasks.length === 2, JSON.stringify(calTasks));
    const placed = JSON.parse(await evalIn(page, 'JSON.stringify(reschedule().map((t) => ({ title: t.title, start: t.start, min: t.min })))'));
    let overlap = null;
    for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i]; const b = placed[j];
      if (a.start < b.start + b.min && b.start < a.start + a.min) overlap = `${a.title}↔${b.title}`;
    }
    check('캘린더 일정과 다른 할 일이 시간대에서 겹치지 않는다', !overlap, overlap || JSON.stringify(placed));
    const sem = placed.find((p) => p.title.startsWith('세미나'));
    check('이미 시작한 캘린더 일정이 시작 시각 그대로 보인다', sem && Math.abs(sem.start - minutesOf(now - 10 * 60000)) <= 1, JSON.stringify(sem));
    const hasPostpone = await evalIn(page, "[...document.querySelectorAll('.now button')].some((b) => b.textContent === '미룰래') && /세미나|회의/.test(document.querySelector('.now .title')?.textContent || '')");
    check('캘린더 일정 카드에는 "미룰래"가 없다', !hasPostpone);
    await shot(page, '5-calendar');

    // ---------- 제미나이 연결 (제미나이 서버만 가짜) ----------
    await evalIn(page, "state.tasks = []; $('key').value = 'TESTKEY'; $('key').oninput(); $('memo').value = '뭐든 적기'; $('go').click(); 1");
    await sleep(700);
    const aiTask = await evalIn(page, "state.tasks.some((t) => t.title === 'AI가 짠 일')");
    const f1 = JSON.parse(await evalIn(main, 'JSON.stringify(globalThis.__fetches)'));
    check('plan: 렌더러 → 메인 → 제미나이 → 할 일 추가', aiTask && f1.length === 1 && f1[0].headers['x-goog-api-key'] === 'TESTKEY' && !f1[0].url.includes('TESTKEY'), JSON.stringify(f1[0] && f1[0].headers));
    await evalIn(page, "state.log = ['done','done','skip','skip','skip'].map((type, i) => ({ type, title: i > 1 ? '자소서' : 'x', d: day(0), h: 21 })); $('rep').open = true; $('rep').ontoggle(); 1");
    const repText = await evalIn(page, "$('rep-body').textContent");
    check('리포트 숫자가 화면에 보인다', /2개 끝냈고, 3번 미뤘어/.test(repText) && /자소서 3번/.test(repText), repText);
    await click('AI 한마디');
    await sleep(800);
    const repAi = await evalIn(page, "$('rep-body').textContent");
    const f2 = JSON.parse(await evalIn(main, 'JSON.stringify(globalThis.__fetches)'));
    check('say: AI 한마디가 리포트에 붙는다', /패턴: 밤에 미뤄/.test(repAi) && f2.length === 2 && !f2[1].body.includes('responseSchema'), repAi.slice(-60));
    await shot(page, '6-report');

    // ---------- 최소화 / 창 숨기기 / 단축키 / 두 번째 실행 ----------
    const isMin = () => evalIn(main, `${EL}.BrowserWindow.getAllWindows()[0].isMinimized()`);
    await evalIn(page, "document.getElementById('min').click(); 1");
    await sleep(500);
    check('최소화 버튼을 누르면 창이 최소화되고 앱은 살아 있다', (await isMin()) === true && app.proc.exitCode === null, `min=${await isMin()} exit=${app.proc.exitCode}`);
    // 단축키는 다른 프로그램이 쓰고 있을 수 있어서, 두 번째 실행(기존 창을 다시 보여 줌)으로 되살린다.
    const [cmd1, args1] = appCommand(`--user-data-dir=${userData}`);
    const again = spawn(cmd1, args1, { cwd: ROOT, stdio: 'ignore' });
    await Promise.race([new Promise((r) => again.on('exit', r)), sleep(15000)]);
    try { execSync(`taskkill /PID ${again.pid} /T /F`, { stdio: 'ignore' }); } catch {}
    await sleep(500);
    check('최소화한 창이 다시 실행하면 원래대로 나타난다', (await isMin()) === false && (await visible()), `min=${await isMin()} visible=${await visible()}`);
    await evalIn(page, "document.getElementById('close').click(); 1");
    await sleep(400);
    check('✕를 누르면 종료되지 않고 숨는다', (await visible()) === false && app.proc.exitCode === null);
    // 등록이 안 됐으면 키가 다른 앱으로 가니까 보내지 않는다.
    if (hotkey) execSync('powershell -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(\'^+n\')"', { stdio: 'ignore' });
    await sleep(1200);
    const focusId = await evalIn(page, 'document.activeElement && document.activeElement.id');
    check('Ctrl+Shift+N → 창이 나타나고 메모 칸에 포커스', (await visible()) && focusId === 'memo', `visible=${await visible()} focus=${focusId}`);
    await evalIn(page, "document.getElementById('close').click(); 1");
    await sleep(300);
    const [cmd2, args2] = appCommand(`--user-data-dir=${userData}`);
    const second = spawn(cmd2, args2, { cwd: ROOT, stdio: 'ignore' });
    const exited = await Promise.race([new Promise((r) => second.on('exit', () => r(true))), sleep(15000).then(() => false)]);
    if (!exited) { try { execSync(`taskkill /PID ${second.pid} /T /F`, { stdio: 'ignore' }); } catch {} }
    await sleep(500);
    const wins = await evalIn(main, `${EL}.BrowserWindow.getAllWindows().length`);
    check('두 번째 실행은 바로 끝나고, 기존 창이 다시 나타난다', exited && wins === 1 && (await visible()), `exited=${exited} wins=${wins}`);

    // ---------- 2분 알림을 실제 시간으로 ----------
    if (slow) {
      await evalIn(page, "state.tasks = []; state.ics = ''; $('memo').value = '느린 검사'; $('go').click(); 1");
      await sleep(500);
      const before = (await notes()).length;
      await click('시작');
      await sleep(125000);
      const after = await notes();
      check('시작 2분 뒤 알림이 실제로 온다', after.length === before + 1 && after.at(-1)[0] === '2분 지났어', JSON.stringify(after.at(-1)));
      check('2분 뒤 카드가 자동으로 바뀐다', await has('이어서 할래'));
    }

    check('렌더러에 JS 에러 없음', app.errors.length === 0, app.errors.join(' | ').slice(0, 300));
  } catch (e) {
    check('검사 스크립트 자체 오류', false, String(e.stack || e).slice(0, 400));
  } finally {
    for (const [s, n, d] of results) console.log(`${s}  ${n}${d && s === 'FAIL' ? `\n      → ${d}` : ''}`);
    const pass = results.filter((r) => r[0] === 'PASS').length;
    console.log(`\n${pass}/${results.length} 통과   (스크린샷: ${OUT})`);
    app.kill();
    srv.close();
    process.exit(pass === results.length ? 0 : 1);
  }
})();
