import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const themeSource = readFileSync(new URL('../lib/native-theme.js', import.meta.url), 'utf8');

test('native-theme mounts Claude/Morandi styles, syncs Windows TitleBarOverlay on dark toggle, and restores cleanly on default/dispose', () => {
  const attrs = new Map();
  const styles = [];
  const overlayCalls = [];
  const curtainCalls = [];
  const observers = [];
  let dark = false;

  const head = {
    append(el) {
      el.isConnected = true;
      styles.push(el);
    }
  };
  const body = {
    classList: {
      contains(cls) {
        return dark && cls === 'dark';
      }
    }
  };
  const document = {
    head,
    body,
    documentElement: {
      setAttribute(k, v) { attrs.set(k, v); },
      removeAttribute(k) { attrs.delete(k); },
      getAttribute(k) { return attrs.get(k) ?? null; }
    },
    createElement(tag) {
      assert.equal(tag, 'style');
      return {
        dataset: {},
        textContent: '',
        isConnected: false,
        remove() { this.isConnected = false; }
      };
    }
  };

  const ctx = vm.createContext({
    document,
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    __agyPlatform: 'win32',
    electronNative: {
      setTitleBarOverlay(opts) { overlayCalls.push(opts); },
      wcvBrowser: { setThemeColor(hex) { curtainCalls.push(hex); } }
    },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this); }
      observe() {}
      disconnect() { this.disconnected = true; }
    }
  });
  ctx.window = ctx;
  ctx.top = ctx;

  vm.runInContext(themeSource, ctx);
  const api = ctx.__agyThemePresets;
  assert.ok(api);

  // 1. Default preset is a zero-DOM no-op
  api.sync({ enabled: true, preset: 'default' });
  assert.equal(styles.length, 0);
  assert.equal(attrs.has('data-agy-theme-preset'), false);
  assert.equal(overlayCalls.length, 0);

  // 2. Activating 'claude' mounts style, sets preset + os, and syncs light TitleBarOverlay
  api.sync({ enabled: true, preset: 'claude' });
  assert.equal(styles.length, 1);
  assert.equal(styles[0].isConnected, true);
  assert.match(styles[0].textContent, /Anthropic Serif/);
  assert.equal(attrs.get('data-agy-theme-preset'), 'claude');
  assert.equal(attrs.get('data-agy-os'), 'win32');
  assert.deepEqual({ ...overlayCalls.at(-1) }, { color: '#F7F5F0', symbolColor: '#1F1E1D' });
  assert.equal(curtainCalls.at(-1), '#FCFCFB');

  // 3. Toggling body.dark triggers claude-warm overlay colors
  dark = true;
  observers[0].cb();
  assert.deepEqual({ ...overlayCalls.at(-1) }, { color: '#1B1A18', symbolColor: '#F3F0E4' });
  assert.equal(curtainCalls.at(-1), '#242320');

  // 4. Switching to 'morandi' updates preset & overlay without creating duplicate style tags
  api.sync({ enabled: true, preset: 'morandi' });
  assert.equal(styles.filter(s => s.isConnected).length, 1);
  assert.equal(attrs.get('data-agy-theme-preset'), 'morandi');
  assert.deepEqual({ ...overlayCalls.at(-1) }, { color: '#101417', symbolColor: '#E4E8E9' });

  // 5. Switching back to 'default' removes style/attributes and restores native dark overlay
  api.sync({ enabled: true, preset: 'default' });
  assert.equal(styles[0].isConnected, false);
  assert.equal(attrs.has('data-agy-theme-preset'), false);
  assert.equal(attrs.has('data-agy-os'), false);
  assert.deepEqual({ ...overlayCalls.at(-1) }, { color: '#131313', symbolColor: '#FAFAFA' });
});
