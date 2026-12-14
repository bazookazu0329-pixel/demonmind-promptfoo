import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = fileURLToPath(new URL('.', import.meta.url));
const dist = resolve(here, '../../dist');
const profile = resolve(process.env.DM_EVAL_PROFILE || join(here, '.cache/chromium'));
const results = resolve(process.env.DM_EVAL_RESULTS || join(here, 'results'));
const port = Number(process.env.DM_EVAL_PORT || 18939);
const appOrigin = `http://127.0.0.1:${port}`;
const publicOrigin = process.env.DM_EVAL_PUBLIC_SITE === '1' ? 'https://demonmind.com' : null;
const token = randomBytes(24).toString('hex');
const testTopic = 'Harbor Lantern';
const article = 'https://en.wikipedia.org/wiki/Harbor_Lantern';
const intro = 'The Harbor Lantern is a demonstration instrument built by a coastal engineering lab.';
const details = [
  'A sealed copper housing protects the lamp from spray, while a removable reflector directs its light out to sea.',
  'The reflector can be cleaned through a hinged service panel on the back of the housing.',
];
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.woff': 'font/woff', '.wav': 'audio/wav',
};

let browser, page, appServer, bridge, child, running = false;
const timeout = Number(process.env.DM_EVAL_TURN_TIMEOUT_MS || 240000);
function interrupt() {
  child?.kill();
  void browser?.close().catch(() => {});
}
process.once('SIGINT',interrupt);
process.once('SIGTERM',interrupt);
const listen = (server, port) => new Promise((done, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => done(server));
});
function sendJSON(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function servePublicFrontend(request, response, url) {
  const { pathname, search } = url;
  const isPage = pathname === '/' || pathname === '/workspace';
  const isAsset = (pathname.startsWith('/hud/') || pathname.startsWith('/engine/')) &&
    !/%(?:2e|2f|5c|25)/i.test(pathname);
  if ((!isPage && !isAsset && pathname !== '/manifest.webmanifest') ||
      (request.method !== 'GET' && request.method !== 'HEAD')) {
    response.writeHead(404).end();
    return;
  }

  try {
    const upstream = await fetch(publicOrigin + (isPage ? '/workspace' : pathname) + search, {
      method: request.method, redirect: 'error', signal: AbortSignal.timeout(30000),
    });
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    if (!upstream.ok || isPage !== contentType.startsWith('text/html')) {
      throw Error(`Unexpected frontend response (${upstream.status}, ${contentType})`);
    }
    const body = request.method === 'HEAD' ? undefined : Buffer.from(await upstream.arrayBuffer());
    response.writeHead(200, {
      'Content-Type': contentType,
      ...(isPage ? { 'Document-Isolation-Policy': 'isolate-and-credentialless' } : {}),
    }).end(body);
  } catch (error) {
    console.error(`Public frontend ${pathname}: ${error.message}`);
    response.writeHead(502).end();
  }
}

async function serveApp(request, response) {
  const url = new URL(request.url, appOrigin);
  const { pathname } = url;
  if (pathname === '/api/account/session') {
    sendJSON(response, 200, { user: null });
    return;
  }
  if (publicOrigin) return servePublicFrontend(request, response, url);
  const file = resolve(dist, '.' + (pathname === '/' || pathname === '/workspace' ? '/index.html' : pathname));
  if (!file.startsWith(dist + sep)) {
    response.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(file);
    response.writeHead(200, {
      'Content-Type': mime[extname(file)] || 'application/octet-stream',
      ...(file === join(dist, 'index.html') ? { 'Document-Isolation-Policy': 'isolate-and-credentialless' } : {}),
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch (error) {
    response.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
  }
}

async function routeBrowser(route) {
  const url = new URL(route.request().url());
  if (url.origin === appOrigin) return route.continue();
  if (url.hostname === 'en.wikipedia.org' && url.pathname === '/w/api.php' &&
      url.searchParams.get('titles') === testTopic) {
    const extract = url.searchParams.has('exintro') ? intro : [intro, ...details].join('\n');
    return route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: { query: { pages: [{ title: testTopic, fullurl: article, extract }] } },
    });
  }
  const modelHosts = ['huggingface.co', 'hf.co', 'xethub.hf.co'];
  if (url.protocol === 'https:' && modelHosts.some(host => url.hostname === host || url.hostname.endsWith('.'+host))) {
    return route.continue();
  }
  return route.abort();
}

async function ask(turns) {
  if (!Array.isArray(turns) || !turns.length || turns.length > 5 ||
      turns.some(turn => typeof turn !== 'string' || !turn.trim() || turn.length > 5000)) {
    throw Error('Expected one to five nonempty prompt strings.');
  }
  const previous = await page.locator('#conversation-select').inputValue();
  await page.locator('#conversation-new').evaluate(button => button.click());
  await page.waitForFunction(id => {
    const select = document.querySelector('#conversation-select');
    return select.value && select.value !== id && !document.querySelector('#log li.user');
  }, previous);
  const records = [];
  for (const text of turns) {
    // Some completed tasks open Studio. Each test prompt still starts in chat.
    await page.evaluate(() => {
      if (location.hash !== '#console') location.hash = 'console';
    });
    const count = await page.locator('#log > li').count();
    const started = performance.now();
    await page.locator('#message').fill(text);
    await page.locator('#chat').evaluate(form => form.requestSubmit());
    await page.waitForFunction(count => {
      const last = document.querySelector('#log > li:last-child');
      return document.querySelectorAll('#log > li').length >= count + 2 &&
        (last?.classList.contains('assistant') || last?.classList.contains('error')) &&
        !document.querySelector('#send').disabled;
    }, count, { timeout });
    const last = page.locator('#log > li').last();
    if (await last.evaluate(node => node.classList.contains('error'))) {
      throw Error(await last.innerText());
    }
    records.push({
      output: await last.locator('.reply-body').innerText(),
      status: await page.locator('#status').innerText(),
      sources: await last.locator('.source-credit a').evaluateAll(links => links.map(link => link.href)),
      latencyMs: Math.round(performance.now() - started),
    });
  }
  return { output: records.at(-1).output, metadata: { turns: records } };
}

async function serveEvaluation(request, response) {
  if (request.method !== 'POST' || request.url !== '/evaluate' || request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(404).end();
    return;
  }
  if (running) {
    sendJSON(response, 409, { error: 'This runner evaluates one case at a time.' });
    return;
  }
  running = true;
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 100000) throw Error('Test request too large.');
    }
    sendJSON(response, 200, await ask(JSON.parse(body).turns));
  } catch (error) {
    sendJSON(response, 500, { error: error.message });
  } finally {
    running = false;
  }
}

try {
  await mkdir(results, { recursive: true });
  browser = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.DM_EVAL_CHROMIUM || undefined,
    headless: true, serviceWorkers: 'block',
    viewport: { width: 1440, height: 900 },
  });
  const restoredPages = browser.pages();
  page = await browser.newPage();
  await Promise.all(restoredPages.map(restored => restored.close()));
  appServer = await listen(createServer(serveApp), port);
  await page.addInitScript(mode => {
    localStorage.setItem('jarvis.chatMode', mode);
    localStorage.setItem('demonmind.settings', JSON.stringify({ personality: 'Direct', onlineSources: true }));
    localStorage.removeItem('jarvis.speak');
  }, process.env.DM_EVAL_CHAT_MODE || 'demonmind-v1');
  await page.route('**/*', routeBrowser);
  await page.goto(appOrigin + '/#console');
  console.log('Opening DemonMind in Chromium. First setup may need to download the model.');
  await page.waitForFunction(expected => {
    const model = document.querySelector('#model-name')?.textContent.trim();
    return document.body.dataset.ready === 'yes' && model && (!expected || model === expected) &&
      document.querySelector('#ai-progress').textContent.includes(model + ' ready') &&
      document.querySelector('#conversation-select').value;
  }, process.env.DM_EVAL_EXPECTED_MODEL || null, { timeout: Number(process.env.DM_EVAL_STARTUP_TIMEOUT_MS || 900000) });
  console.log('Loaded', await page.locator('#model-name').innerText(), await page.locator('#inference').innerText());
  bridge = await listen(createServer(serveEvaluation), 0);
  const cli = join(here, 'node_modules/promptfoo/package.json');
  const packageConfig = JSON.parse(await readFile(cli, 'utf8'));
  const bin = typeof packageConfig.bin === 'string' ? packageConfig.bin : packageConfig.bin.promptfoo;
  const output = join(results, new Date().toISOString().replaceAll(':', '-') + '.json');
  const args = [
    resolve(cli, '..', bin), 'eval', '--config', 'promptfooconfig.yaml',
    '--max-concurrency', '1', '--no-cache', '--output', output, ...process.argv.slice(2),
  ];
  process.exitCode = await new Promise((done, reject) => {
    child = spawn(process.execPath, args, {
      cwd: here, stdio: 'inherit',
      env: {
        ...process.env, PROMPTFOO_DISABLE_TELEMETRY: '1', PROMPTFOO_DISABLE_UPDATE: '1',
        PROMPTFOO_REQUEST_TIMEOUT_MS: String(timeout * 5 + 30000),
        DM_EVAL_ENDPOINT: `http://127.0.0.1:${bridge.address().port}/evaluate`, DM_EVAL_TOKEN: token,
      },
    });
    child.once('error', reject);
    child.once('exit', code => done(code ?? 1));
  });
  console.log('Promptfoo report: ' + output);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill();
  bridge?.close();
  appServer?.close();
  await browser?.close();
}
