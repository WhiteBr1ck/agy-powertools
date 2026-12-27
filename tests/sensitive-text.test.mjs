import test from 'node:test';
import assert from 'node:assert/strict';

import { redactSensitiveText } from '../lib/sensitive-text.mjs';

test('redactSensitiveText scrubs additional token formats without treating normal pass or pwd text as secrets', () => {
  const tokens = [
    ['sk_live_', 'abcdefghijklmnop'],
    ['rk_live_', 'abcdefghijklmnop'],
    ['glpat-', 'abcdefghijklmnop'],
    ['hf_', 'abcdefghijklmnop'],
    ['npm_', 'abcdefghijklmnop'],
    ['pypi-', 'abcdefghijklmnop'],
    ['SG.', 'abcdefghijklmnop'],
    ['gsk_', 'abcdefghijklmnop']
  ];
  for (const [prefix, suffix] of tokens) {
    const token = `${prefix}${suffix}`;
    const redacted = redactSensitiveText(`value ${token} end`);
    assert.equal(redacted, 'value [REDACTED_SECRET] end', prefix);
  }

  const normalText = [
    'Make sure all checks pass: lint, tests',
    'pwd: /repo/app',
    'pass: true',
    'mysql -u root -p appdb'
  ].join('\n');
  assert.equal(redactSensitiveText(normalText), normalText);
});
