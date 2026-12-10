import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutoEffortJudge, parseEffortChoice } from '../lib/auto-effort.mjs';

test('parseEffortChoice matches longest effort first and rejects junk', () => {
  const efforts = ['low', 'medium', 'high', 'xhigh', 'minimal'];
  assert.equal(parseEffortChoice('xhigh', efforts), 'xhigh');
  assert.equal(parseEffortChoice('Pick: high.', efforts), 'high');
  assert.equal(parseEffortChoice('minimal', efforts), 'minimal');
  assert.equal(parseEffortChoice('low', efforts), 'low');
  assert.equal(parseEffortChoice('<think>Current effort is xhigh, trivial so pick low.</think>\nlow', efforts), 'low');
  assert.equal(parseEffortChoice('Not high, pick low', efforts), 'low');
  assert.equal(parseEffortChoice('not sure about this', efforts), '');
  assert.equal(parseEffortChoice('', efforts), '');
});

test('createAutoEffortJudge skips when efforts < 2 or message is empty', async () => {
  const judge = createAutoEffortJudge({ complete: async () => 'high' });
  const r1 = await judge.judge({
    message: 'hello',
    availableEfforts: ['medium'],
    aiConfig: { provider: 'openai', model: 'm', apiKey: 'k' }
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.skipped, true);

  const r2 = await judge.judge({
    message: '   ',
    availableEfforts: ['low', 'high'],
    aiConfig: { provider: 'openai', model: 'm', apiKey: 'k' }
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.skipped, true);
});

test('createAutoEffortJudge returns parsed effort and handles empty fake response', async () => {
  const okJudge = createAutoEffortJudge({ complete: async () => 'xhigh' });
  const r1 = await okJudge.judge({
    message: 'Debug this cross-module memory leak',
    availableEfforts: ['low', 'medium', 'high', 'xhigh'],
    currentEffort: 'medium',
    aiConfig: { provider: 'openai', model: 'deepseek-flash', apiKey: 'k' }
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.effort, 'xhigh');

  const emptyJudge = createAutoEffortJudge({ complete: async () => '' });
  const r2 = await emptyJudge.judge({
    message: 'hi',
    availableEfforts: ['low', 'high'],
    aiConfig: { provider: 'openai', model: 'deepseek-flash', apiKey: 'k' }
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.effort, '');
});

test('createAutoEffortJudge forwards redacted context summary from turns', async () => {
  let capturedPrompt = '';
  const judge = createAutoEffortJudge({
    complete: async ({ prompt }) => {
      capturedPrompt = prompt;
      return 'high';
    }
  });
  const res = await judge.judge({
    message: 'go ahead',
    turns: [{ user: 'Refactor the auth module', assistant: 'I have a 3-file plan ready.' }],
    availableEfforts: ['low', 'medium', 'high'],
    currentEffort: 'medium',
    aiConfig: { provider: 'openai', model: 'deepseek-flash', apiKey: 'sk-secret-key-123' }
  });
  assert.equal(res.ok, true);
  assert.equal(res.effort, 'high');
  assert.match(capturedPrompt, /Refactor the auth module/);
  assert.equal(capturedPrompt.includes('sk-secret-key-123'), false);
});
