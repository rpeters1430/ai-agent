'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isOutdated, readPkgVersion, updateScript } = require('../tools');

test('isOutdated compares semver versions accurately', () => {
  assert.equal(isOutdated('1.0.0', '1.0.1'), true);
  assert.equal(isOutdated('1.2.0', '2.0.0'), true);
  assert.equal(isOutdated('1.0.0-beta.1', '1.0.0'), true);
  assert.equal(isOutdated('1.0.0', '1.0.0'), false);
  assert.equal(isOutdated('1.0.2', '1.0.1'), false);
  assert.equal(isOutdated('1.0.0', '1.0.0-beta.1'), false);
  assert.equal(isOutdated('', '1.0.0'), false);
  assert.equal(isOutdated('1.0.0', ''), false);
});

test('readPkgVersion reads package.json next to npm global bin without spawning CLI', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-test-'));
  try {
    const binDir = path.join(tmp, 'bin');
    const scopedPkgDir = path.join(tmp, 'lib', 'node_modules', '@anthropic-ai', 'claude-code');
    const unscopedPkgDir = path.join(tmp, 'lib', 'node_modules', 'cline');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scopedPkgDir, { recursive: true });
    fs.mkdirSync(unscopedPkgDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(binDir, 'cline'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(scopedPkgDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.5' }));
    fs.writeFileSync(path.join(unscopedPkgDir, 'package.json'), JSON.stringify({ name: 'cline', version: '1.4.0' }));

    assert.equal(await readPkgVersion(path.join(binDir, 'claude'), '@anthropic-ai/claude-code'), '2.1.5');
    assert.equal(await readPkgVersion(path.join(binDir, 'cline'), 'cline'), '1.4.0');
    assert.equal(await readPkgVersion(path.join(binDir, 'missing'), 'missing-pkg'), '');
    assert.equal(await readPkgVersion(path.join(binDir, 'agy'), ''), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('updateScript stages in /tmp, uses isolated per-tool prefixes, and batches parallel updates', () => {
  const script = updateScript(['claude', 'codex']);
  assert.match(script, /NPM_CONFIG_AUDIT=false/);
  assert.match(script, /NPM_CONFIG_CACHE=/);
  assert.match(script, /stage_root=/);
  assert.match(script, /npm install -g --no-audit --no-fund --prefer-offline --prefix "\$stage" "\$pkg@latest"/);
  assert.match(script, /update_npm_tool 'claude' '@anthropic-ai\/claude-code' & pids\+\=\(\$!\)/);
  assert.match(script, /update_npm_tool 'codex' '@openai\/codex' & pids\+\=\(\$!\)/);
  assert.doesNotMatch(script, /gemini-cli/);
  assert.match(script, /node -e /);
  assert.doesNotMatch(script, /claude --version/);
});

test('updateScript keeps --version check for non-npm installer tools', () => {
  const script = updateScript(['agy']);
  assert.match(script, /https:\/\/antigravity\.google\/cli\/install\.sh/);
  assert.match(script, /agy --version/);
  assert.doesNotMatch(script, /npm install -g/);
});
