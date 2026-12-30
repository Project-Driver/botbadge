// Remakes every picture in docs/images and docs/listing. Usage: pnpm build && node tools/pictures/make.mjs
// Needs Linux, Node 22 or newer and Google Chrome or Chromium (set CHROME to its path if it is somewhere unusual).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reports, session } from './content.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const docs = path.join(here, '../../docs');
const words = await reports();
const jobs = [
  ['images/hero.webp', 'hero'],
  ['images/social-preview.png', 'social'],
  ['images/terminal.png', 'terminal', session()],
  ['listing/feature-card-965x482.png', 'feature'],
  ['listing/logo-400.png', 'logo'],
  ...Object.entries(words).map(([which, report]) => [`listing/report-${which}.png`, 'report', { which, ...report }]),
];

const profile = mkdtempSync(path.join(os.tmpdir(), 'botbadge-chrome-'));
const chrome = spawn(process.env.CHROME ?? 'google-chrome', ['--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
try {
  const address = await new Promise((resolve, reject) => {
    let log = '';
    chrome.once('error', reject);
    chrome.once('exit', () => reject(new Error(`Chrome stopped: ${log}`)));
    chrome.stderr.on('data', (d) => { log += d; const m = /ws:\/\/([^/]+)\//.exec(log); if (m) resolve(m[1]); });
  });
  const [tab] = (await (await fetch(`http://${address}/json/list`)).json()).filter((t) => t.type === 'page');
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve) => { socket.onopen = resolve; });
  const waiting = new Map();
  const loaded = new Promise((resolve) => {
    socket.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.method === 'Page.loadEventFired') resolve();
      if (m.id) { const { ok, fail } = waiting.get(m.id); m.error || m.result.exceptionDetails ? fail(new Error(JSON.stringify(m.error ?? m.result.exceptionDetails))) : ok(m.result); }
    };
  });
  let id = 0;
  const send = (method, params = {}) => new Promise((ok, fail) => { waiting.set(++id, { ok, fail }); socket.send(JSON.stringify({ id, method, params })); });

  await send('Page.enable');
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  await send('Page.navigate', { url: `file://${here}/pictures.html` });
  await loaded;
  for (const [file, name, data] of jobs) {
    const { result: { value } } = await send('Runtime.evaluate', { expression: `show(${JSON.stringify(name)}, ${JSON.stringify(data ?? null)})`, awaitPromise: true, returnByValue: true });
    const { width, height, problems, text } = value;
    if (problems.length) throw new Error(`${file}: ${problems.join('; ')}`);
    // Every value the check wrote must be in the picture.
    if (name === 'report') for (const m of data.summary.matchAll(/^\| ([^|]+) \| (.+) \|$/gm)) {
      for (const part of [m[1], m[2].replaceAll('`', '')]) if (!/^-+$/.test(part) && !text.includes(part)) throw new Error(`${file}: "${part}" is missing`);
    }
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const { data: image } = await send('Page.captureScreenshot', { ...(file.endsWith('.webp') ? { format: 'webp', quality: 95 } : { format: 'png' }), clip: { x: 0, y: 0, width, height, scale: 1 } });
    const bytes = Buffer.from(image, 'base64');
    writeFileSync(path.join(docs, file), bytes);
    console.log(`${file}  ${width}x${height}  ${Math.round(bytes.length / 1024)} KB`);
  }
  chrome.removeAllListeners('exit');
  const closed = new Promise((resolve) => chrome.once('exit', resolve));
  send('Browser.close').catch(() => {});
  await closed;
} finally {
  chrome.removeAllListeners('exit');
  chrome.kill();
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
