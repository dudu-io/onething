// main.js의 IPC 처리기를 가짜 electron과 가짜 fetch로 확인한다. Electron 없이 돈다.
const Module = require('module');
const path = require('path');
const http = require('http');
const assert = require('assert');

const handlers = {};
const shown = [];
class FakeNotification {
  static isSupported() { return true; }
  constructor(opts) { this.opts = opts; }
  on() {}
  show() { shown.push(this.opts); }
}
const fakeElectron = {
  app: { requestSingleInstanceLock: () => true, on() {}, whenReady: () => new Promise(() => {}) },
  BrowserWindow: class {}, Tray: class {}, Menu: {}, globalShortcut: {}, nativeImage: {},
  Notification: FakeNotification,
  ipcMain: { handle: (n, f) => { handlers[n] = f; }, on: (n, f) => { handlers[n] = f; } },
};
const load = Module._load;
Module._load = (request, ...rest) => (request === 'electron' ? fakeElectron : load(request, ...rest));
require(path.join(__dirname, '..', 'main.js'));

const calls = [];
let reply = '[]';
let ok = true;
let notFound = 0; // 앞의 N번 요청은 404(모델 없음)로 답한다
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opt) => {
  if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, opt); // 캘린더 시험용 로컬 서버
  calls.push({ url, headers: opt.headers, body: JSON.parse(opt.body) });
  if (notFound-- > 0) return { ok: false, status: 404, json: async () => ({}) };
  return { ok, status: 429, json: async () => ({ candidates: [{ content: { parts: [{ text: reply }] } }] }) };
};

(async () => {
  assert.deepStrictEqual(Object.keys(handlers).sort(), ['hide', 'ics', 'minimize', 'notify', 'plan', 'say']);

  // plan: JSON 형식으로 요청하고 결과를 파싱한다. 키는 헤더로만 간다.
  reply = '[{"title":"자소서"}]';
  assert.deepStrictEqual(await handlers.plan(null, { text: '자소서', key: 'K1' }), [{ title: '자소서' }]);
  assert.strictEqual(calls[0].headers['x-goog-api-key'], 'K1');
  assert.strictEqual(calls[0].body.generationConfig.responseMimeType, 'application/json');
  assert.ok(calls[0].body.contents[0].parts[0].text.includes('자소서'));

  // say: 자유 문장. 프롬프트는 4000자로 자른다.
  reply = '세 줄 요약';
  assert.strictEqual(await handlers.say(null, { prompt: 'x'.repeat(5000), key: 'K2' }), '세 줄 요약');
  assert.deepStrictEqual(calls[1].body.generationConfig, {});
  assert.strictEqual(calls[1].body.contents[0].parts[0].text.length, 4000);
  assert.ok(!String(calls[1].url).includes('K2'));

  // 첫 모델이 404면 다음 모델로 다시 시도한다
  reply = '두번째 모델';
  notFound = 1;
  const before = calls.length;
  assert.strictEqual(await handlers.say(null, { prompt: 'x', key: 'K3' }), '두번째 모델');
  assert.deepStrictEqual(calls.slice(before).map((c) => c.url.match(/models\/([^:]+):/)[1]), ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite']);

  ok = false;
  await assert.rejects(handlers.say(null, { prompt: 'x', key: 'K' }), /Gemini 429/);
  await assert.rejects(handlers.plan(null, { text: 'x', key: 'K' }), /Gemini 429/);

  // notify: 제목·본문 길이를 제한해서 알림을 띄운다
  handlers.notify(null, { title: 't'.repeat(200), body: 'b'.repeat(500) });
  assert.deepStrictEqual([shown[0].title.length, shown[0].body.length], [80, 160]);

  // hide: 창이 아직 없어도 죽지 않는다
  handlers.hide();
  handlers.minimize();

  // ics: http(s)만 받고, 응답 코드가 나쁘면 에러
  const srv = http.createServer((q, r) => { if (q.url === '/ok') r.end('BEGIN:VCALENDAR'); else { r.statusCode = 404; r.end(); } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  assert.strictEqual(await handlers.ics(null, `${base}/ok`), 'BEGIN:VCALENDAR');
  await assert.rejects(handlers.ics(null, `${base}/x`), /HTTP 404/);
  await assert.rejects(handlers.ics(null, 'file:///etc/passwd'), /http\(s\)/);
  srv.close();

  console.log('ipc ok');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
