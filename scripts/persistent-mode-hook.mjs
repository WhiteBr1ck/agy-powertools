import { evaluatePersistentStop } from '../lib/persistent-mode.mjs';

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  let result = {};
  try {
    const payload = JSON.parse(raw || '{}');
    result = evaluatePersistentStop(payload) || {};
  } catch {
    result = {};
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
});
