// Renderiza o vídeo "Agenda de eventos ABEE-MT 2026" quadro a quadro.
// Uso: node render.js <pasta-de-saída-dos-quadros>
// Depois: ffmpeg -framerate 30 -i <pasta>/%05d.jpg -c:v libx264 -preset slow -crf 26 \
//   -pix_fmt yuv420p -profile:v high -level 4.0 -movflags +faststart -an agenda-abee-mt-2026.mp4
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const FPS = 30, WORKERS = 4;
const OUT = path.resolve(process.argv[2] || 'frames') + path.sep;
fs.mkdirSync(OUT, { recursive: true });
const PAGE = 'file://' + path.join(__dirname, 'index.html');
(async () => {
  const b = await chromium.launch();
  const pages = [];
  for (let w = 0; w < WORKERS; w++) {
    const p = await b.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
    await p.goto(PAGE);
    await p.evaluate(() => document.fonts.ready);
    await p.waitForTimeout(600);
    pages.push(p);
  }
  const total = await pages[0].evaluate(() => TOTAL);
  const N = Math.floor(total * FPS);
  console.log('frames', N, 'duração (s)', total);
  let next = 0;
  async function worker(p) {
    while (true) {
      const i = next++;
      if (i >= N) return;
      await p.evaluate(t => render(t), i / FPS);
      await p.screenshot({ path: OUT + String(i).padStart(5, '0') + '.jpg', type: 'jpeg', quality: 92 });
    }
  }
  await Promise.all(pages.map(worker));
  await b.close();
  console.log('pronto');
})();
