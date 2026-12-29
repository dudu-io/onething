const { app, BrowserWindow, ipcMain, Notification, Tray, Menu, globalShortcut, nativeImage, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models';
const MODELS = ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite']; // 앞에서부터 시도

const PROMPT = (text) => `아래 메모에서 할 일을 뽑아 JSON 배열로 돌려줘.
- title: 할 일 이름 (시각 표현은 빼고)
- fixed: 시각이 정해진 일정이면 24시간제 "HH:MM", 아니면 빈 문자열
- prio: 중요도 1~3 (3이 가장 중요)
- min: 걸리는 시간(분). 짧게 잡지 말고 넉넉하게
- first: 2분 안에 시작할 수 있는 첫 동작 한 문장
메모: ${text}`;

const SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      title: { type: 'STRING' },
      fixed: { type: 'STRING' },
      prio: { type: 'INTEGER' },
      min: { type: 'INTEGER' },
      first: { type: 'STRING' },
    },
    required: ['title', 'fixed', 'prio', 'min', 'first'],
  },
};

// 렌더러는 CORS 때문에 직접 못 부르므로 메인에서 호출한다. 검증은 렌더러(normalize)가 한다.
async function gemini(key, text, generationConfig) {
  // 모델은 구글이 거두거나, 새 계정에는 열어 주지 않기도 한다(404). 그러면 다음 모델로 넘어간다.
  const signal = AbortSignal.timeout(20000); // 멈추면 렌더러가 규칙형으로 넘어가도록 끊는다. 두 모델을 합쳐 20초다.
  let res;
  for (const model of MODELS) {
    res = await fetch(`${GEMINI}/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig }),
      signal,
    });
    if (res.status !== 404) break;
  }
  if (!res.ok) throw new Error(`Gemini ${res.status}`);
  const json = await res.json();
  // 안전 필터에 걸리면 candidates가 비어 온다.
  const out = json.candidates?.[0]?.content?.parts?.[0]?.text;
  if (typeof out !== 'string') throw new Error(`Gemini 응답 없음${json.promptFeedback?.blockReason ? ` (${json.promptFeedback.blockReason})` : ''}`);
  return out;
}
ipcMain.handle('plan', async (_e, { text, key }) =>
  JSON.parse(await gemini(key, PROMPT(text), { responseMimeType: 'application/json', responseSchema: SCHEMA })));
// 리포트 한마디처럼 자유 문장이 필요할 때.
ipcMain.handle('say', (_e, { prompt, key }) => gemini(key, String(prompt).slice(0, 4000), {}));

// API 키는 localStorage 대신 OS 암호화(Windows는 DPAPI)로 userData에 둔다.
const keyFile = () => path.join(app.getPath('userData'), 'gemini.key');
ipcMain.handle('key:load', () => {
  try { return safeStorage.decryptString(fs.readFileSync(keyFile())); } catch { return ''; }
});
ipcMain.handle('key:save', (_e, key) => {
  const k = String(key || '').trim();
  if (!k) { fs.rmSync(keyFile(), { force: true }); return true; }
  if (!safeStorage.isEncryptionAvailable()) return false;
  fs.writeFileSync(keyFile(), safeStorage.encryptString(k));
  return true;
});

// 구글 캘린더의 "비공개 iCal 주소"를 읽는다. 렌더러는 CSP/CORS로 못 부르니 메인에서 받는다.
ipcMain.handle('ics', async (_e, url) => {
  const u = String(url).trim().replace(/^webcal:/i, 'https:');
  if (!/^https?:\/\//i.test(u)) throw new Error('http(s) 주소가 아니야');
  const res = await fetch(u, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
});

let win;
let tray; // 지역 변수로 두면 GC되어 트레이 아이콘이 사라진다.
let quitting = false;

const show = () => { if (win.isMinimized()) win.restore(); win.show(); win.focus(); };

// 트레이 아이콘은 파일 없이 코드로 그린다(파란 원). Windows 비트맵은 BGRA.
function trayIcon() {
  const n = 32;
  const buf = Buffer.alloc(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if ((x - 15.5) ** 2 + (y - 15.5) ** 2 > 14 ** 2) continue;
    buf.set([0xf5, 0x9c, 0x5b, 0xff], (y * n + x) * 4);
  }
  return nativeImage.createFromBitmap(buf, { width: n, height: n, scaleFactor: 2 });
}

// 렌더러가 보낸 알림을 띄우고, 누르면 창을 앞으로 가져온다.
ipcMain.on('notify', (_e, { title, body }) => {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: String(title).slice(0, 80), body: String(body).slice(0, 160) });
  n.on('click', show);
  n.show();
});

// 렌더러의 window.close()는 창을 닫는 게 아니라 부숴서 앱이 통째로 끝난다. 숨기기는 메인에서 한다.
ipcMain.on('hide', () => win && win.hide());
ipcMain.on('minimize', () => win && win.minimize()); // 작업 표시줄로 내린다(트레이로 숨기는 ✕와 다름)

// 두 번째 실행은 새 창을 만들지 않고 기존 창을 연다.
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => win && show());

  app.whenReady().then(() => {
    app.setAppUserModelId(app.isPackaged ? 'com.nudge.app' : process.execPath); // Windows 알림에 필요

    win = new BrowserWindow({
      width: 340,
      height: 600,
      frame: false,
      alwaysOnTop: true,
      backgroundColor: '#EEEEEF',
      webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
    });
    win.loadFile('index.html');
    // 닫기는 트레이로 숨기기다. 종료는 트레이 메뉴에서만.
    // 로그오프·재부팅 때도 막으면 Windows가 "앱이 종료를 막고 있다"고 하므로 그땐 보낸다.
    win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
    win.on('session-end', () => { quitting = true; });
    app.on('before-quit', () => { quitting = true; });

    tray = new Tray(trayIcon());
    tray.setToolTip('Nudge');
    tray.on('click', () => (win.isVisible() ? win.hide() : show()));
    const menu = [{ label: '열기', click: show }];
    // 개발 중엔 로그인 항목이 electron.exe만 가리켜서 패키징된 앱에서만 켠다.
    if (app.isPackaged) {
      menu.push({
        label: '로그인 시 자동 실행', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin,
        click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked }),
      });
    }
    menu.push({ label: '종료', click: () => { quitting = true; app.quit(); } });
    tray.setContextMenu(Menu.buildFromTemplate(menu));

    // 어디서든 메모 던지기.
    if (!globalShortcut.register('CommandOrControl+Shift+N', () => { show(); win.webContents.send('capture'); })) {
      console.warn('Ctrl+Shift+N 단축키가 이미 쓰이고 있어요.');
    }
  });

  app.on('will-quit', () => globalShortcut.unregisterAll());
}
