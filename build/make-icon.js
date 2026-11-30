// 앱 아이콘(build/icon.png)을 코드로 그린다: 화면 배경색의 둥근 사각형 위에 파란 원. 의존성 없음.
//   node build/make-icon.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const N = 512;
const BG = [0x16, 0x18, 0x1d];
const BLUE = [0x5b, 0x9c, 0xf5];
const S = 4; // 가장자리를 부드럽게 하려고 한 픽셀을 4x4로 샘플링

const inRoundRect = (x, y, r) => {
  const cx = Math.min(Math.max(x, r), N - r);
  const cy = Math.min(Math.max(y, r), N - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
const inCircle = (x, y, r) => (x - N / 2) ** 2 + (y - N / 2) ** 2 <= r * r;

const raw = Buffer.alloc((N * 4 + 1) * N);
for (let y = 0; y < N; y++) {
  raw[y * (N * 4 + 1)] = 0; // 필터 없음
  for (let x = 0; x < N; x++) {
    let bg = 0;
    let fg = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const px = x + (sx + 0.5) / S;
      const py = y + (sy + 0.5) / S;
      if (inRoundRect(px, py, 112)) { bg++; if (inCircle(px, py, 150)) fg++; }
    }
    const cover = bg / (S * S);
    const mix = bg ? fg / bg : 0;
    const o = y * (N * 4 + 1) + 1 + x * 4;
    for (let c = 0; c < 3; c++) raw[o + c] = Math.round(BG[c] * (1 - mix) + BLUE[c] * mix);
    raw[o + 3] = Math.round(cover * 255);
  }
}

const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([len, body, crc]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6; // 8비트 RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
]);
fs.writeFileSync(path.join(__dirname, 'icon.png'), png);
console.log(`build/icon.png ${N}x${N}, ${png.length} bytes`);
