// Records the BotBadge demo page as a video plus stills of the key moments.
const { chromium } = require('playwright-core');
const path = require('path');
const fs = require('fs');
const dir = __dirname;
const page_url = 'file:///' + path.join(dir, '..', 'botbadge-demo.html').replace(/\\/g, '/');
const out = path.join(dir, 'out');
fs.mkdirSync(out, { recursive: true });

(async () => {
  const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  // Video: 1280x720, dark theme.
  // Frames come from Chrome's screencast (each with a timestamp); ffmpeg stitches them afterwards.
  const frames = path.join(out, 'frames');
  fs.rmSync(frames, { recursive: true, force: true }); fs.mkdirSync(frames);
  const vctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, colorScheme: 'dark' });
  const v = await vctx.newPage();
  await v.goto(page_url, { waitUntil: 'networkidle' });
  await v.evaluate(() => document.querySelector('.term').scrollIntoView({ block: 'center' }));
  const cdp = await vctx.newCDPSession(v);
  const list = [];
  cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
    const f = path.join(frames, `f${String(list.length).padStart(5, '0')}.jpg`);
    fs.writeFileSync(f, Buffer.from(data, 'base64'));
    list.push({ f: path.basename(f), t: metadata.timestamp });
    try { await cdp.send('Page.screencastFrameAck', { sessionId }); } catch {}
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });
  await v.waitForTimeout(1200);
  await v.click('#play');
  await v.waitForFunction(() => document.querySelectorAll('#screen .caret').length === 1 && document.getElementById('screen').textContent.includes('refused'), null, { timeout: 60000 });
  await v.waitForTimeout(2500);
  await cdp.send('Page.stopScreencast');
  await vctx.close();
  // ffmpeg concat list with each frame's real duration.
  const lines = [];
  for (let i = 0; i < list.length; i++) {
    const d = i + 1 < list.length ? Math.max(0.001, list[i + 1].t - list[i].t) : 1;
    lines.push(`file 'frames/${list[i].f}'`, `duration ${d.toFixed(3)}`);
  }
  lines.push(`file 'frames/${list[list.length - 1].f}'`);
  fs.writeFileSync(path.join(out, 'frames.txt'), lines.join('\n') + '\n');
  console.log('frames', list.length);

  // Stills at 2x: each key moment, dark and one light hero.
  const sctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  const s = await sctx.newPage();
  await s.goto(page_url, { waitUntil: 'networkidle' });
  const term = s.locator('.term');
  await s.click('#play');
  const shots = [['setup', 'Relay Release Engineer'], ['commit', 'Engine: Codex'], ['pause', 'refused: Relay']];
  for (const [name, text] of shots) {
    await s.waitForFunction(t => document.getElementById('screen').textContent.includes(t), text, { timeout: 60000 });
    await s.waitForTimeout(700);
    await term.screenshot({ path: path.join(out, `still-${name}.png`) });
  }
  await sctx.close();
  const lctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const l = await lctx.newPage();
  await l.goto(page_url, { waitUntil: 'networkidle' });
  await l.waitForTimeout(800);
  await l.screenshot({ path: path.join(out, 'still-overview-light.png') });
  await lctx.close();
  await browser.close();
  console.log(fs.readdirSync(out).join('\n'));
})().catch(e => { console.error(e); process.exit(1); });
