// Runs tests/gpu/index.html in a headless installed Chrome or Edge (no browser
// download). WebGL2 runs on SwiftShader, so timings are not representative.
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';

const candidates = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const executablePath = candidates.find((p) => existsSync(p));
if (!executablePath) {
  console.error('No Chrome/Edge found. Set CHROME_PATH to a Chromium-based browser.');
  process.exit(2);
}

const server = await createServer({ server: { port: 5199, strictPort: false, host: '127.0.0.1' }, logLevel: 'error' });
await server.listen();
const url = server.resolvedUrls.local[0] + 'tests/gpu/index.html' + (process.argv[2] || '');
const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
let code = 1;
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('page error:', e.message));
  await page.goto(url);
  await page.waitForFunction(() => window.__FOGSIGHT_RESULTS, null, { timeout: 600000, polling: 1000 });
  const r = await page.evaluate(() => window.__FOGSIGHT_RESULTS);
  console.log('renderer:', r.renderer);
  for (const t of r.results) console.log(`${t.pass ? 'PASS' : 'FAIL'}  ${t.name}\n      ${t.detail}`);
  const failed = r.results.filter((t) => !t.pass).length;
  console.log(`\n${r.results.length - failed}/${r.results.length} GPU checks passed`);
  code = failed ? 1 : 0;
} finally {
  await browser.close();
  await server.close();
}
process.exit(code);
