import test from 'node:test';
import assert from 'node:assert/strict';
import { quotaPanel, quotaResult } from '../lib/usage.mjs';
import { isUsageCommand } from '../public/usage.js';
import { cliCommands } from '../public/cli-tools.js';

const footer = '  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close';
const panel = (...lines) => quotaPanel(['Antigravity CLI 1.5.20', 'outside panel', '└ Models & Quota', ...lines, footer, 'plan · Gemini']);

test('reads only the agy quota panel and preserves a missing limit as absent', () => {
  const p = panel(' Account: local-account', 'GEMINI MODELS', '  Models within this group: Gemini 3.8 Flash',
    ' Weekly Limit Remaining', '    [██░] 12.34%', '  Refreshes in 1d 2h 3m',
    'CLAUDE AND GPT MODELS', ' Models within this group: Claude, GPT', ' Weekly Limit Remaining', '  [░░] 0.00%',
    ' Five Hour Limit Remaining', '  [██] 100.00%', '  Quota available', '  │Within each group, models share limits.');
  const r = quotaResult(p);
  assert.equal(r.account, 'local-account');
  assert.deepEqual(r.groups.map(g => g.limits), [
    [{ label: 'Weekly Limit Remaining', remaining: '12.34%', status: 'Refreshes in 1d 2h 3m' }],
    [{ label: 'Weekly Limit Remaining', remaining: '0.00%' }, { label: 'Five Hour Limit Remaining', remaining: '100.00%', status: 'Quota available' }],
  ]);
  assert.deepEqual(r.notes, []);
  assert.ok(Date.parse(r.checkedAt));
});

test('requires a delimited native panel and preserves actual errors or unknown output', () => {
  assert.equal(quotaPanel(['> /usage  View model quota usage', footer]), null);
  assert.equal(quotaPanel(['└ Models & Quota', 'Account: example']), null);
  const r = quotaResult(panel('Account: example', 'Unable to fetch quota: offline', 'Try again later.'));
  assert.deepEqual(r.groups, []);
  assert.deepEqual(r.notes, ['Unable to fetch quota: offline', 'Try again later.']);
  assert.deepEqual(quotaResult(panel()).groups, []);
});

test('usage and quota resolve to one local palette operation in any chat state', () => {
  for (const command of ['/usage', ' /quota  ', '/QUOTA', '/usage extra']) assert.ok(isUsageCommand(command));
  for (const text of ['/usage-report', '/quotas', 'how about /usage?', '/us']) assert.ok(!isUsageCommand(text));
  for (const state of [{}, { threadId: 'busy', thread: { busy: true, native: true } }]) {
    const matches = cliCommands({ get: () => state }).filter(c => c.id === 'cli-slash-usage');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].group, '工作台');
    assert.match(matches[0].label, /\/quota/);
    assert.notEqual(matches[0].enabled?.(), false);
  }
});
