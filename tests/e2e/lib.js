// 실제 Electron 앱을 격리된 userData로 띄우고 CDP(크롬 디버그 프로토콜)로 렌더러와 메인을 조작한다.
// Windows 전용이다(taskkill 사용). Node 22+ (전역 WebSocket) 필요.
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(os.tmpdir(), 'nudge-e2e'); // 스크린샷, 앱 로그, 임시 userData
fs.mkdirSync(OUT, { recursive: true });
const ELECTRON = require('electron'); // electron 패키지는 실행 파일 경로를 내보낸다
// 설치 전 빌드 결과(dist/win-unpacked/Nudge.exe)를 시험하려면 NUDGE_EXE에 그 경로를 준다.
const EXE = process.env.NUDGE_EXE;
const appCommand = (...flags) => (EXE ? [EXE, flags] : [ELECTRON, ['.', ...flags]]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pend = new Map();
    const handlers = {};
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pend.has(d.id)) {
        const { ok, bad } = pend.get(d.id);
        pend.delete(d.id);
        if (d.error) bad(new Error(d.error.message)); else ok(d.result);
      } else if (d.method && handlers[d.method]) handlers[d.method].forEach((f) => f(d.params));
    };
    ws.onopen = () => resolve({
      send: (method, params = {}) => new Promise((ok, bad) => { pend.set(++id, { ok, bad }); ws.send(JSON.stringify({ id, method, params })); }),
      on: (method, fn) => { (handlers[method] ||= []).push(fn); },
    });
    ws.onerror = reject;
  });
}

setInterval(() => {}, 1000); // 연결이 끊겨도 스크립트가 조용히 끝나지 않게 한다

async function evalIn(c, expression) {
  const r = await Promise.race([
    c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
    sleep(8000).then(() => { throw new Error('evalIn 시간 초과 (연결이 끊겼을 수 있음)'); }),
  ]);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

async function shot(page, name) {
  const r = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  return file;
}

async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch {}
    if (Date.now() > end) throw new Error('waitFor timeout');
    await sleep(200);
  }
}

// 렌더러(page)와 메인(main)에 각각 붙는다. userData를 따로 쓰니 내 실제 데이터는 건드리지 않는다.
async function launch({ userData, port = 9333, inspect = 9334 }) {
  const log = fs.openSync(path.join(OUT, `app-${port}.log`), 'w');
  const [cmd, args] = appCommand(`--user-data-dir=${userData}`, `--remote-debugging-port=${port}`, `--inspect=${inspect}`);
  const proc = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', log, log] });
  const list = (p) => fetch(`http://127.0.0.1:${p}/json`).then((r) => r.json());
  const pageT = await waitFor(async () => (await list(port)).find((t) => t.type === 'page' && t.url.includes('index.html')));
  const mainT = await waitFor(async () => (await list(inspect))[0]);
  const page = await connect(pageT.webSocketDebuggerUrl);
  const main = await connect(mainT.webSocketDebuggerUrl);
  const errors = [];
  await page.send('Runtime.enable');
  page.on('Runtime.exceptionThrown', (e) => errors.push(e.exceptionDetails.exception?.description || e.exceptionDetails.text));
  page.on('Runtime.consoleAPICalled', (e) => { if (e.type === 'error') errors.push(e.args.map((a) => a.value || a.description).join(' ')); });
  await waitFor(() => evalIn(page, "document.readyState === 'complete' && typeof render === 'function'"));
  const kill = () => { try { execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: 'ignore' }); } catch {} };
  return { proc, page, main, errors, kill };
}

// 메인 프로세스에서 electron 모듈을 꺼내는 식
const EL = "process.mainModule.require('electron')";

module.exports = { ROOT, OUT, appCommand, sleep, evalIn, shot, waitFor, launch, EL };
