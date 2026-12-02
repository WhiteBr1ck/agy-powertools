import { fileURLToPath } from 'node:url';
import { isSameModulePath, runProxyRouterCli } from '../lib/proxy-router.mjs';

export * from '../lib/proxy-router.mjs';

const cliPath = fileURLToPath(import.meta.url);
if (isSameModulePath(process.argv[1], cliPath)) {
  runProxyRouterCli(process.argv.slice(2)).then(code => {
    if (code) process.exitCode = code;
  }).catch(err => {
    console.error(JSON.stringify({ ok: false, error: err?.message || 'proxy-router-error' }));
    process.exitCode = 1;
  });
}
