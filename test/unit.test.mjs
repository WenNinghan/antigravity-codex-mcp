import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import {
  loadJobDetail, loadJobIndex, markStaleRunningJobsInterrupted, saveJobRecord, writeJsonAtomic,
} from '../src/ledger.mjs';
import {
  getRoutingSettings, resolveEffectiveModelConfig, updateRoutingSettings,
} from '../src/models-catalog.mjs';
import { getCodexInfo } from '../src/codex-locator.mjs';

const tempParent = process.env.CODEX_TEMP_DIR || os.tmpdir();
fs.mkdirSync(tempParent, { recursive: true });
const savedEnv = new Map(
  ['CODEX_ANCHOR_DIR', 'CODEX_BIN', 'CODEX_HOME'].map(key => [key, process.env[key]]),
);
let root;
let anchor;

before(() => {
  root = fs.mkdtempSync(path.join(tempParent, `codex-mcp-unit-test-${process.pid}-`));
  process.env.CODEX_ANCHOR_DIR = root;
});

beforeEach(() => {
  anchor = fs.mkdtempSync(path.join(root, 'case-'));
  process.env.CODEX_ANCHOR_DIR = anchor;
  process.env.CODEX_HOME = path.join(anchor, 'home');
  fs.mkdirSync(process.env.CODEX_HOME);
});

after(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const runFile = (...parts) => path.join(anchor, '_runs', ...parts);
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('atomic writes create parent directories and replace the entire JSON document', () => {
  const file = path.join(anchor, 'nested', 'record.json');
  writeJsonAtomic(file, { title: '第一版', items: [1, 2, 3] });
  assert.deepEqual(readJson(file), { title: '第一版', items: [1, 2, 3] });
  writeJsonAtomic(file, { items: [] });
  assert.deepEqual(readJson(file), { items: [] });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['record.json']);
});

test('atomic writes clean up their temporary file when rename fails', t => {
  const file = path.join(anchor, 'record.json');
  writeJsonAtomic(file, { revision: 1 });
  const error = Object.assign(new Error('rename failed'), { code: 'EIO' });
  t.mock.method(fs, 'renameSync', () => { throw error; });
  assert.throws(() => writeJsonAtomic(file, { revision: 2 }), error);
  assert.deepEqual(readJson(file), { revision: 1 });
  assert.deepEqual(fs.readdirSync(anchor).sort(), ['home', 'record.json']);
});

test('ledger readers handle missing, malformed and non-array index data', () => {
  assert.deepEqual(loadJobIndex(), []);
  assert.equal(loadJobDetail('missing'), null);
  assert.equal(loadJobDetail(null), null);
  fs.mkdirSync(runFile('jobs'), { recursive: true });
  fs.writeFileSync(runFile('index.json'), '{');
  fs.writeFileSync(runFile('jobs', 'broken.json'), '{');
  assert.deepEqual(loadJobIndex(), []);
  assert.equal(loadJobDetail('broken'), null);
  writeJsonAtomic(runFile('index.json'), {});
  assert.deepEqual(loadJobIndex(), []);
});

test('saving jobs retains full details and upserts newest-first summaries', () => {
  const old = { job_id: 'old', kind: 'exec', started_at_ms: 1, status: 'running' };
  const newer = { job_id: 'new', kind: 'exec', started_at_ms: 2, status: 'running' };
  saveJobRecord(old);
  saveJobRecord(newer);
  const updated = {
    ...old, status: 'completed', last_message: '  first\nsecond  ',
    recent_events: ['started', 'finished'],
  };
  const summary = saveJobRecord(updated);
  assert.deepEqual(loadJobDetail('old'), updated);
  assert.deepEqual(loadJobDetail('new'), newer);
  const index = loadJobIndex();
  assert.deepEqual(index.map(row => row.job_id), ['new', 'old']);
  assert.deepEqual(index[1], summary);
  assert.equal(summary.status, 'completed');
  assert.equal(summary.latest_event, 'finished');
  assert.equal(summary.last_message_preview, 'first second');
});

test('restart recovery updates stale index and detail records and preserves other jobs', () => {
  const start = Date.now() - 5000;
  const records = ['stale', 'active', 'completed', 'failed'].map(job_id => ({
    job_id, kind: 'exec', status: ['stale', 'active'].includes(job_id) ? 'running' : job_id,
    started_at_ms: start,
  }));
  const beforeRows = records.map(record => saveJobRecord(record));
  const active = new Set(['active']);
  const earliest = Date.now();
  markStaleRunningJobsInterrupted(active);
  const latest = Date.now();
  const index = readJson(runFile('index.json'));
  assert.equal(index.length, records.length);
  for (const [i, record] of records.entries()) {
    const row = index.find(item => item.job_id === record.job_id);
    const detail = readJson(runFile('jobs', record.job_id + '.json'));
    if (record.job_id === 'stale') {
      assert.ok(row.finished_at_ms >= earliest && row.finished_at_ms <= latest);
      assert.equal(row.elapsed_sec, Number(((row.finished_at_ms - start) / 1000).toFixed(2)));
      assert.match(row.error, /restart|exited/i);
      for (const item of [row, detail]) {
        assert.equal(item.status, 'interrupted');
        assert.equal(item.finished_at_ms, row.finished_at_ms);
        assert.equal(item.elapsed_sec, row.elapsed_sec);
        assert.equal(item.error, row.error);
      }
    } else {
      assert.deepEqual(row, beforeRows[i]);
      assert.deepEqual(detail, record);
    }
  }
  markStaleRunningJobsInterrupted(active);
  assert.deepEqual(loadJobIndex(), index);
});

test('routing initializes on disk, merges partial updates and resets default fields', () => {
  const defaults = getRoutingSettings();
  assert.equal(defaults.defaultModel, null);
  assert.equal(defaults.defaultReasoningEffort, null);
  assert.deepEqual(readJson(runFile('routing.json')), defaults);
  assert.ok(defaults.presets.fast.model);
  const patch = updateRoutingSettings({
    defaultModel: ' route ', defaultReasoningEffort: ' high ',
    presets: { fast: { model: ' custom ' } },
  });
  assert.deepEqual(patch, {
    defaultModel: 'route', defaultReasoningEffort: 'high',
    presets: { ...defaults.presets, fast: { ...defaults.presets.fast, model: 'custom' } },
  });
  assert.deepEqual(getRoutingSettings(), patch);
  updateRoutingSettings({ reset: true });
  assert.deepEqual(getRoutingSettings(), { ...defaults, presets: patch.presets });
});

test('invalid routing updates leave the persisted settings intact', () => {
  const initial = getRoutingSettings();
  assert.throws(() => updateRoutingSettings({ defaultReasoningEffort: 'bad' }), /Invalid reasoning effort/);
  assert.throws(() => updateRoutingSettings({
    defaultModel: 'unsaved', presets: { fast: { reasoning_effort: 'bad' } },
  }), /Invalid preset reasoning effort/);
  assert.deepEqual(readJson(runFile('routing.json')), initial);
});

test('model and effort independently resolve explicit, preset, routing and config precedence', () => {
  function check(input, model, effort, cliModel, cliEffort, preset = null) {
    assert.deepEqual(resolveEffectiveModelConfig(input), {
      effectiveModel: model, effectiveReasoningEffort: effort,
      cliModelArg: cliModel, cliEffortArg: cliEffort, presetUsed: preset,
    });
  }
  check({}, 'default', 'default', null, null);
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'),
    'model = "config"\nmodel_reasoning_effort = "low"\n[profile]\nmodel = "ignored"\n');
  check({}, 'config', 'low', null, null);
  updateRoutingSettings({ defaultModel: 'route' });
  check({}, 'route', 'low', 'route', null);
  updateRoutingSettings({
    defaultReasoningEffort: 'medium',
    presets: { custom: { model: 'preset', reasoning_effort: 'high' }, partial: { reasoning_effort: 'max' } },
  });
  check({}, 'route', 'medium', 'route', 'medium');
  check({ preset: 'partial' }, 'route', 'max', 'route', 'max', 'partial');
  check({ preset: 'custom' }, 'preset', 'high', 'preset', 'high', 'custom');
  check({ preset: 'custom', model: 'explicit' }, 'explicit', 'high', 'explicit', 'high', 'custom');
  check({ preset: 'custom', reasoning_effort: 'ultra' }, 'preset', 'ultra', 'preset', 'ultra', 'custom');
});

test('resolution rejects unknown presets and invalid explicit reasoning effort', () => {
  assert.throws(() => resolveEffectiveModelConfig({ preset: 'missing' }), /Unknown preset "missing"/);
  assert.throws(() => resolveEffectiveModelConfig({ reasoning_effort: 'bad' }), /Invalid reasoning_effort "bad"/);
});

// Exercise the real locator while limiting discovery to fixture files and scripted probes.
function withLocatorFixture(t, verify) {
  const binary = path.join(anchor, 'codex.exe');
  fs.writeFileSync(binary, '');
  const probes = [];
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', file => file === binary && exists(file));
  t.mock.method(childProcess, 'execFileSync', (file, args) => {
    probes.push([file, args]);
    if (file === 'where.exe') return binary + '\r\n';
    if (file === 'powershell.exe') return '';
    if (file === binary && args.length === 1 && args[0] === '--version') return 'codex-cli 1.2.3\n';
    throw new Error('Unexpected discovery command');
  });
  syncBuiltinESMExports();
  try {
    verify(binary, probes);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

test('locator reports the configured binary and trimmed version', t => {
  withLocatorFixture(t, (binary, probes) => {
    process.env.CODEX_BIN = binary;
    assert.deepEqual(getCodexInfo({ forceRefresh: true }), {
      found: true, path: binary, version: 'codex-cli 1.2.3', source: 'CODEX_BIN',
      codexHome: process.env.CODEX_HOME,
    });
    assert.deepEqual(probes, [[binary, ['--version']]]);
  });
});

test('forced refresh falls back to PATH when the configured binary is missing', t => {
  withLocatorFixture(t, binary => {
    process.env.CODEX_BIN = binary;
    assert.equal(getCodexInfo({ forceRefresh: true }).source, 'CODEX_BIN');
    process.env.CODEX_BIN = path.join(anchor, 'missing.exe');
    assert.deepEqual(getCodexInfo({ forceRefresh: true }), {
      found: true, path: binary, version: 'codex-cli 1.2.3', source: 'PATH',
      codexHome: process.env.CODEX_HOME,
    });
  });
});
