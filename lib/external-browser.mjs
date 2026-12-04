import { execFile, spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { EXTERNAL_BROWSER_DEFAULTS, EXTERNAL_BROWSER_DRIVERS, EXTERNAL_BROWSER_PERMISSIONS, isValidExternalBrowserCdpUrl } from './settings.mjs';

export { EXTERNAL_BROWSER_DEFAULTS, EXTERNAL_BROWSER_DRIVERS, EXTERNAL_BROWSER_PERMISSIONS, isValidExternalBrowserCdpUrl };
export const EXTERNAL_BROWSER_ACTIONS = Object.freeze(['click', 'fill', 'press', 'scroll', 'wait']);

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const SPACE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const TEXT_LIMIT = 24_000;
const COMMAND_TIMEOUT = 45_000;

function parseUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || value.trim() !== value || CONTROL_CHARS.test(value) || value.includes('\\')) return null;
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url : null;
}

export function isValidExternalBrowserPageUrl(value) {
  const url = parseUrl(value);
  return Boolean(url && /^https?:\/\//i.test(value) && ['http:', 'https:'].includes(url.protocol));
}

export function readExternalBrowserSettings(dataDir) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return {
    externalBrowserEnabled: raw?.externalBrowserEnabled === true,
    externalBrowserDriver: EXTERNAL_BROWSER_DRIVERS.includes(raw?.externalBrowserDriver) ? raw.externalBrowserDriver : 'auto',
    externalBrowserPermission: raw?.externalBrowserPermission === 'interactive' ? 'interactive' : 'read-only',
    externalBrowserDefaultRule: raw?.externalBrowserDefaultRule === true,
    externalBrowserExposeToSubagents: raw?.externalBrowserExposeToSubagents === true,
    externalBrowserCdpUrl: isValidExternalBrowserCdpUrl(raw?.externalBrowserCdpUrl) ? raw.externalBrowserCdpUrl : ''
  };
}

export function externalBrowserExposedToSubagents(settings) {
  return settings.externalBrowserEnabled === true && settings.externalBrowserExposeToSubagents === true;
}

function executableExists(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return false;
    throw error;
  }
}

export function detectExternalBrowsers({
  platform = process.platform, env = process.env, home = homedir(),
  existsFn = executableExists, execFn = spawnSync, cdpUrl = ''
} = {}) {
  const windows = platform === 'win32';
  const pathJoin = windows ? win32.join : join;
  const absolute = windows ? win32.isAbsolute : isAbsolute;
  function locate(names, paths = []) {
    for (const name of names) {
      const result = execFn(windows ? 'where.exe' : 'which', [name], {
        encoding: 'utf8', env, shell: false, windowsHide: true, timeout: 1000
      });
      const found = result.status === 0 && result.stdout?.split(/\r?\n/).map(line => line.trim())
        .find(path => absolute(path) && (!windows || /\.exe$/i.test(path)) && existsFn(path));
      if (found) return found;
    }
    return paths.find(existsFn) || null;
  }

  const app = '/Applications/ego lite.app';
  const egoPath = platform === 'darwin'
    ? locate(['ego-browser'], [join(home, '.local', 'bin', 'ego-browser'), join(app, 'Contents', 'Frameworks', 'ego Framework.framework', 'Helpers', 'ego-browser')])
    : null;
  const chromeUsePath = locate([windows ? 'chrome-use.exe' : 'chrome-use'], [
    pathJoin(home, '.local', 'bin', windows ? 'chrome-use.exe' : 'chrome-use')
  ]);
  const macBrowserApps = ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'];
  const winBrowserApps = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe',
    'BraveSoftware/Brave-Browser/Application/brave.exe', 'Chromium/Application/chrome.exe'];
  const linuxNames = ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable',
    'brave-browser', 'brave-browser-stable', 'chromium', 'chromium-browser'];
  let chromiumPath;
  if (platform === 'darwin') {
    chromiumPath = locate(['chrome', 'chromium'], ['/Applications', join(home, 'Applications')].flatMap(root =>
      macBrowserApps.map(name => join(root, name + '.app', 'Contents', 'MacOS', name))));
  } else if (windows) {
    const roots = new Set([env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA,
      pathJoin(home, 'AppData', 'Local')].filter(Boolean));
    chromiumPath = locate(['chrome.exe', 'msedge.exe', 'brave.exe', 'chromium.exe'],
      [...roots].flatMap(root => winBrowserApps.map(name => pathJoin(root, name))));
  } else {
    chromiumPath = locate(linuxNames, ['/usr/bin', '/usr/local/bin', '/snap/bin'].flatMap(root =>
      linuxNames.map(name => join(root, name))));
  }

  const customEndpoint = Boolean(cdpUrl && isValidExternalBrowserCdpUrl(cdpUrl));
  return {
    'ego-browser': { available: Boolean(egoPath), installed: Boolean(egoPath || (platform === 'darwin' && existsFn(app))), executable: egoPath },
    'chrome-use': { available: Boolean(chromeUsePath), installed: Boolean(chromeUsePath), executable: chromeUsePath },
    'chromium-cdp': { available: Boolean(chromiumPath || customEndpoint), installed: Boolean(chromiumPath), executable: chromiumPath, customEndpoint }
  };
}

function runCommand(command, args, { input, env, signal, timeout = COMMAND_TIMEOUT, combineStderr = false } = {}) {
  return new Promise((resolveCommand, reject) => {
    const child = execFile(command, args, {
      env, signal, timeout, shell: false, windowsHide: true, maxBuffer: 1024 * 1024
    }, (error, stdout, stderr) => {
      // execFile's error message can include arguments. Keep those and form values out of errors.
      if (error) {
        const lastLine = text => String(text || '').trim().split('\n').at(-1)?.slice(0, 300) || '';
        const timedOut = error.code === 'ABORT_ERR' || error.name === 'AbortError' || error.name === 'TimeoutError' || error.killed;
        const message = lastLine(stderr)
          || lastLine(stdout)
          || (timedOut ? 'Browser CLI command timed out' : '')
          || (error.signal ? `Browser CLI killed (${error.signal})` : '')
          || (error.code ? `Browser CLI command failed (${error.code})` : '')
          || 'Browser CLI command failed';
        reject(new Error(message));
      } else {
        resolveCommand((combineStderr ? [stdout, stderr].filter(Boolean).join('\n') : stdout).trim());
      }
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin.end(input);
  });
}

// The installed Ego SDK keeps a stable task space name and p1 label across stdin invocations.
const EGO_SCRIPT = String.raw`
const { operation, name, args } = input;
const report = result => {
  const line = "AGY_BROWSER_RESULT " + JSON.stringify(result);
  if (typeof cliLog === "function") cliLog(line);
  else console.log(line);
};
if (operation === "test") {
  await listTaskSpaces();
  report({});
} else if (typeof taskSpace !== "function") {
  if (operation === "closeSpace") {
    const result = await completeTaskSpace(name, { keep: false });
    if (!result.done) throw new Error("Ego Lite did not close the task space");
    report({});
  } else {
    await useOrCreateTaskSpace(name);
    if (operation === "open") await openOrReuseTab(args.url, { wait: true });
    const { url, title } = await pageInfo();
    if (!/^https?:\/\//i.test(url)) throw new Error("Browser page must use HTTP or HTTPS");
    const result = { url };
    if (operation === "snapshot") {
      result.title = title;
      result.text = String(await snapshotText()).slice(0, 24000);
    }
    if (operation === "screenshot") await screenshot({ path: args.path });
    if (operation === "act") {
      const { action, target, value, key, deltaY, timeoutMs } = args;
      if (action === "click") await click(target);
      if (action === "fill") await fill(target, value);
      if (action === "press") {
        if (target) await focus(target);
        await press(key);
      }
      if (action === "scroll") await scroll(deltaY);
      if (action === "wait") {
        if (target) await waitForSelector(target, { timeout: timeoutMs });
        else await waitForTimeout(timeoutMs);
      }
    }
    report(result);
  }
} else {
  const task = await taskSpace(name);
  if (operation === "closeSpace") {
    await task.finish({ keep: [] });
    report({});
  } else {
    const page = task.page("p1");
    if (operation === "open") await page.goto(args.url);
    const url = await page.url();
    if (!/^https?:\/\//i.test(url)) throw new Error("Browser page must use HTTP or HTTPS");
    const result = { url };
    if (operation === "snapshot") {
      result.title = await page.title();
      result.text = String(await page.snapshot()).slice(0, 24000);
    }
    if (operation === "screenshot") await page.screenshot({ path: args.path });
    if (operation === "act") {
      const { action, target, value, key, deltaY, timeoutMs } = args;
      if (action === "click") await page.click(target);
      if (action === "fill") await page.fill(target, value);
      if (action === "press") {
        if (target) await page.press(target, key);
        else await page.keyboard.press(key);
      }
      if (action === "scroll") await page.mouse.wheel(0, deltaY);
      if (action === "wait") {
        if (target) await page.waitForSelector(target, { timeout: timeoutMs });
        else await page.waitForTimeout(timeoutMs);
      }
    }
    report(result);
  }
}
`;

async function egoOperation(run, executable, operation, entry, args, options) {
  const input = { operation, name: entry.name, args };
  const output = await run(executable, ['nodejs'], { ...options, combineStderr: true, input: `const input = ${JSON.stringify(input)};\n${EGO_SCRIPT}` });
  const marker = 'AGY_BROWSER_RESULT ';
  const result = output.split('\n').findLast(line => line.startsWith(marker));
  if (!result) throw new Error('Ego Lite returned no browser result');
  return JSON.parse(result.slice(marker.length));
}

async function chromeUseOperation(run, executable, operation, entry, args, options) {
  const command = async (argv, input) => {
    const raw = await run(executable, ['--session', entry.name, '--json', ...argv], { ...options, input });
    const result = JSON.parse(raw);
    if (result.success !== true) throw new Error(String(result.error || 'chrome-use command failed').slice(0, 300));
    return result.data;
  };
  if (operation === 'closeSpace') {
    await command(['close']);
    return {};
  }
  if (operation === 'test') {
    await command(['open', 'about:blank']);
    await command(['close']);
    return {};
  }
  if (operation === 'open') await command(['open', args.url]);
  const { url } = await command(['get', 'url']);
  if (!isValidExternalBrowserPageUrl(url)) throw new Error('Browser page must use HTTP or HTTPS');
  if (operation === 'snapshot') {
    const { title } = await command(['get', 'title']);
    const { snapshot } = await command(['snapshot', '-c']);
    return { url, title, text: String(snapshot).slice(0, TEXT_LIMIT) };
  }
  if (operation === 'screenshot') await command(['screenshot', args.path]);
  if (operation === 'act') {
    const { action, target, value, key, deltaY, timeoutMs } = args;
    if (action === 'click') await command(['click', target]);
    if (action === 'fill') await command(['fill', target, '--stdin'], value);
    if (action === 'press') await command(['press', key, ...(target ? ['--selector', target] : [])]);
    if (action === 'scroll') await command(['scroll', deltaY < 0 ? 'up' : 'down', String(Math.abs(deltaY))]);
    if (action === 'wait') await command(target
      ? ['wait', target, '--timeout', String(timeoutMs)]
      : ['wait', String(timeoutMs)]);
  }
  return { url };
}

function browserError(code, error) {
  return { ok: false, code, error };
}

function actionParameters(input) {
  const { action, ref, selector, value, key, deltaY = 600, timeoutMs } = input;
  const target = ref ?? selector;
  if (!EXTERNAL_BROWSER_ACTIONS.includes(action)) throw new Error('Unsupported browser action');
  if (target !== undefined && (typeof target !== 'string' || !target.trim() ||
      target.length > 1024 || CONTROL_CHARS.test(target) || /^\s*-/.test(target))) {
    throw new Error('Invalid browser element reference or selector');
  }
  if (['click', 'fill'].includes(action) && target === undefined) throw new Error('An element reference or selector is required');
  if (action === 'fill' && (typeof value !== 'string' || value.length > TEXT_LIMIT || value.includes('\0'))) {
    throw new Error('A text value of up to 24000 characters is required');
  }
  if (action === 'press' && (typeof key !== 'string' || !/^(?:(?:Alt|Control|Meta|Shift)\+){0,4}(?:[a-zA-Z0-9]|Enter|Tab|Escape|Backspace|Delete|Space|Home|End|PageUp|PageDown|Arrow(?:Left|Right|Up|Down))$/.test(key))) {
    throw new Error('Unsupported browser key');
  }
  if (action === 'scroll' && (!Number.isInteger(deltaY) || Math.abs(deltaY) > 10_000)) throw new Error('Invalid scroll distance');
  if (action === 'wait' && timeoutMs !== undefined &&
      (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000)) throw new Error('Invalid browser wait time');
  return { action, target, value, key, deltaY, timeoutMs: timeoutMs ?? (target ? 5000 : 1000) };
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('Browser storage must be a real directory');
  return path;
}

function cdpEndpoint(value) {
  if (!value || !isValidExternalBrowserCdpUrl(value)) throw new Error('CDP requires a loopback address');
  const url = new URL(value);
  const browserPath = url.protocol.startsWith('ws') && url.pathname !== '/' ? url.pathname : '';
  if (url.protocol === 'ws:') url.protocol = 'http:';
  if (url.protocol === 'wss:') url.protocol = 'https:';
  return { origin: url.origin, browserPath };
}

function socketAddress(endpoint, advertised, expectedPath) {
  const url = typeof advertised === 'string' && URL.parse(advertised);
  if (!url || !['ws:', 'wss:'].includes(url.protocol) || !isValidExternalBrowserCdpUrl(advertised) ||
      url.pathname !== expectedPath || url.search) throw new Error('Invalid loopback CDP WebSocket endpoint');
  const origin = cdpEndpoint(advertised).origin;
  if (origin !== endpoint.origin) throw new Error('CDP WebSocket must use the configured loopback endpoint');
  return endpoint.origin.replace(/^http/, 'ws') + expectedPath;
}

async function withCdp(WebSocketImpl, address, signal, callback) {
  const socket = new WebSocketImpl(address);
  const pending = new Map();
  let nextId = 0;
  const fail = message => {
    for (const { reject } of pending.values()) reject(new Error(message));
    pending.clear();
  };
  const onDisconnect = () => fail('Chromium CDP connection closed');
  socket.addEventListener('error', onDisconnect);
  socket.addEventListener('close', onDisconnect);
  socket.addEventListener('message', event => {
    let response;
    try {
      response = JSON.parse(event.data);
    } catch {
      fail('Chromium CDP returned malformed JSON');
      socket.close();
      return;
    }
    const request = pending.get(response?.id);
    if (!request) return;
    pending.delete(response.id);
    if (response.error) request.reject(new Error(response.error.message));
    else request.resolve(response.result);
  });
  const abort = () => socket.close();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await new Promise((resolveConnection, reject) => {
      socket.addEventListener('open', resolveConnection, { once: true });
      socket.addEventListener('close', () => reject(new Error('Cannot connect to Chromium CDP')), { once: true });
      socket.addEventListener('error', () => reject(new Error('Cannot connect to Chromium CDP')), { once: true });
      if (signal.aborted) abort();
    });
    return await callback((method, params = {}) => new Promise((resolveResponse, reject) => {
      if (socket.readyState !== 1 || signal.aborted) return reject(new Error('Chromium CDP connection closed'));
      const id = ++nextId;
      pending.set(id, { resolve: resolveResponse, reject });
      socket.send(JSON.stringify({ id, method, params }));
    }));
  } finally {
    signal.removeEventListener('abort', abort);
    socket.close();
  }
}

function pageSnapshot() {
  const elements = [];
  const controls = document.querySelectorAll('a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [contenteditable="true"]');
  for (const element of controls) {
    if (!element.getClientRects().length) continue;
    const parts = [];
    for (let node = element; node.parentElement; node = node.parentElement) {
      if (node.id) {
        const id = '#' + CSS.escape(node.id);
        if (document.querySelectorAll(id).length === 1) {
          parts.unshift(id);
          break;
        }
      }
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (sibling.localName === node.localName) index++;
      }
      parts.unshift(CSS.escape(node.localName) + ':nth-of-type(' + index + ')');
    }
    const label = element.getAttribute('aria-label') || element.innerText || element.getAttribute('placeholder') ||
      element.getAttribute('name') || element.localName;
    elements.push({ ref: parts.join(' > '), label: label.trim().slice(0, 160) });
    if (elements.length >= 60) break;
  }
  return { title: document.title.slice(0, 512), url: location.href, text: (document.body?.innerText || '').slice(0, 24000), elements };
}

function pageAction({ action, target, value, deltaY, timeoutMs }) {
  if (action === 'wait') {
    return new Promise((resolveWait, reject) => {
      const deadline = Date.now() + timeoutMs;
      const check = () => {
        try {
          if (document.querySelector(target)) resolveWait(true);
          else if (Date.now() >= deadline) reject(new Error('Timed out waiting for the browser element'));
          else setTimeout(check, 50);
        } catch (error) {
          reject(error);
        }
      };
      check();
    });
  }
  if (action === 'scroll') {
    window.scrollBy(0, deltaY);
    return true;
  }
  const element = document.querySelector(target);
  if (!element) throw new Error('Browser element not found');
  if (action === 'click') element.click();
  if (action === 'press') element.focus();
  if (action === 'fill') {
    element.focus();
    if (element.isContentEditable) {
      element.textContent = value;
    } else {
      const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
    }
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return true;
}

async function evaluatePage(send, fn, input) {
  const { frameTree } = await send('Page.getFrameTree');
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'agy-browser' });
  const result = await send('Runtime.evaluate', {
    contextId: executionContextId,
    expression: `(${fn})(${JSON.stringify(input) ?? ''})`,
    returnByValue: true, awaitPromise: true
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0] || 'Browser page operation failed');
  return result.result.value;
}

async function pressCdpKey(send, input) {
  const keys = input.split('+');
  const key = keys.pop();
  const modifierBits = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
  const modifiers = keys.reduce((bits, name) => bits | modifierBits[name], 0);
  const codes = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, PageUp: 33, PageDown: 34,
    End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 };
  const windowsVirtualKeyCode = codes[key] ?? key.toUpperCase().charCodeAt(0);
  const params = { key: key === 'Space' ? ' ' : key, modifiers, windowsVirtualKeyCode };
  const text = modifiers & 7 ? '' : key === 'Space' ? ' ' : key === 'Enter' ? '\r' : key.length === 1 ? key : '';
  await send('Input.dispatchKeyEvent', { ...params, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text } : {}) });
  await send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
}

export function createExternalBrowserService({
  dataDir, readSettings = () => readExternalBrowserSettings(dataDir), detect = detectExternalBrowsers,
  run = runCommand, spawnFn = spawn, fetcher = fetch, WebSocketImpl = globalThis.WebSocket,
  subagent = false, home, platform, env = process.env
}) {
  const profileDir = resolve(dataDir, 'browser-profile');
  const namespace = randomUUID().replaceAll('-', '').slice(0, 16);
  const spaces = new Map();
  const operations = new Map();
  let launching;
  function getConfiguration() {
    const settings = readSettings();
    const enabled = settings.externalBrowserEnabled === true && (!subagent || externalBrowserExposedToSubagents(settings));
    return { settings, enabled };
  }

  function getDetection(settings) {
    const detected = detect({ cdpUrl: settings.externalBrowserCdpUrl, home, platform, env });
    const driver = settings.externalBrowserDriver === 'auto'
      ? (settings.externalBrowserCdpUrl ? 'chromium-cdp' : Object.keys(detected).find(key => detected[key].available) ?? null)
      : settings.externalBrowserDriver;
    return { detected, driver };
  }

  async function cdpHttp(endpoint, path, signal, method = 'GET') {
    const response = await fetcher(new URL(path, endpoint.origin), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
      redirect: 'error', method
    });
    if (!response.ok) throw new Error(`Chromium CDP returned HTTP ${response.status}`);
    return response;
  }

  async function verifyEndpoint(endpoint, signal) {
    const version = await (await cdpHttp(endpoint, '/json/version', signal)).json();
    const path = endpoint.browserPath || URL.parse(version.webSocketDebuggerUrl)?.pathname;
    if (!path || !/^\/devtools\/browser\/[\w-]+$/.test(path)) throw new Error('Invalid Chromium browser CDP endpoint');
    return socketAddress(endpoint, version.webSocketDebuggerUrl, path);
  }

  async function runningProfile(signal) {
    let marker;
    try {
      marker = readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const [port, browserPath] = marker.trim().split(/\r?\n/);
    if (!/^\d{1,5}$/.test(port) || Number(port) === 0 || Number(port) > 65535 ||
        !/^\/devtools\/browser\/[\w-]+$/.test(browserPath)) return null;
    const endpoint = { origin: `http://127.0.0.1:${port}`, browserPath };
    try {
      await verifyEndpoint(endpoint, signal);
      return endpoint;
    } catch {
      // A stopped Chromium can leave its endpoint file behind.
      signal.throwIfAborted();
      return null;
    }
  }

  async function startProfile(executable, visible, signal) {
    privateDirectory(profileDir);
    const child = spawnFn(executable, [
      `--user-data-dir=${profileDir}`, '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0', '--no-first-run', ...(visible ? ['--new-window', 'about:blank'] : ['--no-startup-window'])
    ], { shell: false, detached: true, stdio: 'ignore', env, windowsHide: false });
    await new Promise((resolveSpawn, reject) => {
      child.once('spawn', resolveSpawn);
      child.once('error', reject);
    });
    child.unref();
    for (let i = 0; i < 40; i++) {
      const endpoint = await runningProfile(signal);
      if (endpoint) return endpoint;
      await delay(200, undefined, { signal });
    }
    throw new Error('Dedicated Chromium did not start its CDP endpoint');
  }

  async function getEndpoint(settings, executable, signal) {
    if (settings.externalBrowserCdpUrl) return cdpEndpoint(settings.externalBrowserCdpUrl);
    if (!executable) throw new Error('No Chromium browser was detected');
    privateDirectory(profileDir);
    const existing = await runningProfile(signal);
    if (existing) return existing;
    launching ??= startProfile(executable, false, signal).finally(() => { launching = null; });
    return launching;
  }

  async function cdpOperation(operation, entry, args, settings, executable, signal) {
    if (operation === 'closeSpace' && !entry.targetId) return {};
    const endpoint = entry.endpoint ?? await getEndpoint(settings, executable, signal);
    if (operation === 'test') {
      const socket = await verifyEndpoint(endpoint, signal);
      await withCdp(WebSocketImpl, socket, signal, send => send('Browser.getVersion'));
      return {};
    }
    if (operation === 'open' && !entry.targetId) {
      // Verify the endpoint before creating a tab, then use a blank page for safe initialization.
      await verifyEndpoint(endpoint, signal);
      const target = await (await cdpHttp(endpoint, '/json/new?about%3Ablank', signal, 'PUT')).json();
      if (typeof target.id !== 'string' || !/^[\w-]+$/.test(target.id)) throw new Error('Invalid Chromium tab ID');
      entry.targetId = target.id;
      entry.endpoint = endpoint;
    }
    const targets = await (await cdpHttp(endpoint, '/json/list', signal)).json();
    const target = targets.find(item => item.id === entry.targetId && item.type === 'page');
    if (operation === 'closeSpace') {
      if (target) await cdpHttp(endpoint, '/json/close/' + entry.targetId, signal);
      return {};
    }
    if (!target) throw new Error('The Chromium task tab is no longer open');
    if (operation !== 'open' && !isValidExternalBrowserPageUrl(target.url)) throw new Error('Browser page must use HTTP or HTTPS');
    const socket = socketAddress(endpoint, target.webSocketDebuggerUrl, '/devtools/page/' + target.id);
    return withCdp(WebSocketImpl, socket, signal, async send => {
      if (operation === 'open') {
        const navigation = await send('Page.navigate', { url: args.url });
        if (navigation.errorText || navigation.isDownload) throw new Error(navigation.errorText || 'Browser URL opened a download');
        return { url: args.url };
      }
      if (operation === 'snapshot') return evaluatePage(send, pageSnapshot);
      if (operation === 'screenshot') {
        const result = await send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(args.path, Buffer.from(result.data, 'base64'), { flag: 'wx', mode: 0o600 });
      }
      if (operation === 'act') {
        if (args.action === 'wait' && !args.target) await delay(args.timeoutMs, undefined, { signal });
        else if (args.action !== 'press' || args.target) await evaluatePage(send, pageAction, args);
        if (args.action === 'press') await pressCdpKey(send, args.key);
      }
      return {};
    });
  }

  async function status(_input, { scope = '' } = {}) {
    const { enabled, settings } = getConfiguration();
    if (subagent && !enabled) return browserError('browser-disabled', 'External browser access is disabled');
    return { ok: true, enabled, ...getDetection(settings), permission: settings.externalBrowserPermission,
      spaces: [...spaces.values()].filter(entry => entry.scope === scope).map(({ space, driver }) => ({ space, driver })) };
  }

  async function testConnection() {
    const { enabled, settings } = getConfiguration();
    if (!enabled) return browserError('browser-disabled', 'External browser access is disabled');
    const detection = getDetection(settings);
    try {
      const { driver, detected } = detection;
      if (!driver || !detected[driver]?.available) throw new Error('No configured browser driver is available');
      const entry = { name: `agy-test-${randomUUID()}`, driver, executable: detected[driver].executable };
      await invoke('test', entry, {}, settings);
      return { ok: true, ...detection };
    } catch (error) {
      return { ...browserError('browser-connection-failed', error.message), ...detection };
    }
  }

  async function launchProfileForLogin() {
    const { enabled, settings } = getConfiguration();
    if (!enabled || subagent) return browserError('browser-disabled', 'External browser login is disabled');
    const { driver, detected } = getDetection(settings);
    const executable = detected['chromium-cdp'].executable;
    if (driver !== 'chromium-cdp' || !executable) return browserError('browser-unavailable', 'No local Chromium driver is selected');
    try {
      const signal = AbortSignal.timeout(COMMAND_TIMEOUT);
      await startProfile(executable, true, signal);
      return { ok: true, profileDir };
    } catch (error) {
      return browserError('browser-launch-failed', error.message);
    }
  }

  function invoke(operation, entry, args, settings, parentSignal) {
    const timeout = AbortSignal.timeout(COMMAND_TIMEOUT);
    const signal = parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout;
    signal.throwIfAborted();
    if (entry.driver === 'ego-browser') return egoOperation(run, entry.executable, operation, entry, args, { env, signal });
    if (entry.driver === 'chrome-use') return chromeUseOperation(run, entry.executable, operation, entry, args, { env, signal });
    return cdpOperation(operation, entry, args, settings, entry.executable, signal);
  }

  async function operate(operation, input = {}, { signal, scope = '' } = {}) {
    const { space = 'default' } = input;
    const initial = getConfiguration();
    if (!initial.enabled) return browserError('browser-disabled', 'External browser access is disabled');
    if (operation === 'act' && initial.settings.externalBrowserPermission !== 'interactive') {
      return browserError('browser-read-only', 'Browser actions require interactive permission');
    }
    if (typeof space !== 'string' || !SPACE_NAME.test(space)) return browserError('browser-invalid-space', 'Invalid browser space name');
    const id = scope + '/' + space;
    const previous = operations.get(id);
    const current = (previous ?? Promise.resolve()).then(async () => {
      const { enabled, settings } = getConfiguration();
      if (!enabled) return browserError('browser-disabled', 'External browser access is disabled');
      if (operation === 'act' && settings.externalBrowserPermission !== 'interactive') {
        return browserError('browser-read-only', 'Browser actions require interactive permission');
      }
      let entry = spaces.get(id);
      let screenshotDir;
      try {
        let args = {};
        if (operation === 'open') {
          if (!isValidExternalBrowserPageUrl(input.url)) return browserError('browser-invalid-url', 'An HTTP or HTTPS page URL is required');
          args = { url: new URL(input.url).href };
          if (!entry) {
            const { driver, detected } = getDetection(settings);
            if (!driver || !detected[driver]?.available) return browserError('browser-unavailable', 'No configured browser driver is available');
            const hash = createHash('sha256').update(id).digest('hex').slice(0, 20);
            entry = { name: `agy-${namespace}-${hash}`, space, scope, driver, executable: detected[driver].executable };
            spaces.set(id, entry);
          }
        } else if (!entry) {
          return operation === 'closeSpace' ? { ok: true, space }
            : browserError('browser-space-not-found', 'Open a browser page in this space first');
        }
        if (operation === 'act') {
          try {
            args = actionParameters(input);
          } catch (error) {
            return browserError('browser-invalid-action', error.message);
          }
        }
        if (operation === 'screenshot') {
          screenshotDir = mkdtempSync(join(privateDirectory(resolve(dataDir, 'browser-screenshots')), 'capture-'));
          args = { path: join(screenshotDir, 'page.png') };
        }
        const result = await invoke(operation, entry, args, settings, signal);
        if (args.path) {
          const file = lstatSync(args.path);
          if (!file.isFile() || !file.size) throw new Error('Browser did not produce a screenshot');
        }
        if (result.url !== undefined && !isValidExternalBrowserPageUrl(result.url)) throw new Error('Browser page must use HTTP or HTTPS');
        if (operation === 'closeSpace') spaces.delete(id);
        return { ok: true, space, driver: entry.driver, ...result, ...(args.path ? { path: args.path } : {}) };
      } catch (error) {
        if (screenshotDir) rmSync(screenshotDir, { recursive: true, force: true });
        return browserError('browser-operation-failed', error.message);
      }
    });
    operations.set(id, current);
    try {
      return await current;
    } finally {
      if (operations.get(id) === current) operations.delete(id);
    }
  }

  return {
    status, testConnection, launchProfileForLogin,
    open: (input, options) => operate('open', input, options),
    snapshot: (input, options) => operate('snapshot', input, options),
    screenshot: (input, options) => operate('screenshot', input, options),
    act: (input, options) => operate('act', input, options),
    closeSpace: (input, options) => operate('closeSpace', input, options)
  };
}

const space = { type: 'string', description: 'Task space name. Omit for the default space.' };
const objectSchema = (properties = {}, required = []) => ({
  type: 'object', properties, additionalProperties: false, ...(required.length ? { required } : {})
});
const browserTools = [
  ['browser_status', 'status', 'Check the selected external browser, permission, and task spaces.', objectSchema()],
  ['browser_open', 'open', 'Open an HTTP or HTTPS URL in an isolated browser task space.', objectSchema({
    space, url: { type: 'string' }
  }, ['url'])],
  ['browser_snapshot', 'snapshot', 'Read the title, URL, and compact contents of a browser page.', objectSchema({ space })],
  ['browser_screenshot', 'screenshot', 'Save a PNG of the browser page and return its local path.', objectSchema({ space })],
  ['browser_act', 'act', 'Interact with a browser page when interactive browser permission is enabled. Pause for human login, CAPTCHA, or payment.', objectSchema({
    space, action: { type: 'string', enum: EXTERNAL_BROWSER_ACTIONS },
    ref: { type: 'string' }, selector: { type: 'string' }, value: { type: 'string' }, key: { type: 'string' },
    deltaY: { type: 'integer' }, timeoutMs: { type: 'integer' }
  }, ['action'])],
  ['browser_close_space', 'closeSpace', 'Close the browser task space and its managed page.', objectSchema({ space })]
];
export const EXTERNAL_BROWSER_TOOLS = Object.freeze(browserTools.map(([name, , description, inputSchema]) =>
  ({ name, description, inputSchema })));
const browserMethods = new Map(browserTools.map(([name, method]) => [name, method]));

export function executeExternalBrowserTool(service, name, input, options) {
  const method = browserMethods.get(name);
  if (!method) return browserError('browser-unknown-tool', 'Unknown browser tool');
  return service[method](input && typeof input === 'object' && !Array.isArray(input) ? input : {}, options);
}
