import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { discoverNativeSessions, NativeDiscoveryAdapter, NativeDiscoveryError } from '../discovery.mjs';

const host = { id: 'synthetic-windows-host', name: 'Synthetic computer', platform: process.platform };
const jsonl = (rows) =>
  rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n';
const claude = (id, cwd, text = 'User question', at = '2026-12-01T01:00:00Z') => ({
  type: 'user',
  sessionId: id,
  cwd,
  timestamp: at,
  message: { role: 'user', content: text },
});
const codex = (id, cwd) => ({
  type: 'session_meta',
  timestamp: '2026-12-01T01:00:00Z',
  payload: { id, cwd, source: 'cli', thread_source: 'user' },
});
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'native-discovery-fixture-'));
  const claudeHome = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const project = path.join(root, 'actual-project');
  mkdirSync(path.join(claudeHome, 'projects', 'encoded'), { recursive: true });
  mkdirSync(path.join(codexHome, 'sessions', '2026', '12', '01'), { recursive: true });
  mkdirSync(project);
  const write = (provider, name, rows) => {
    const file =
      provider === 'claude'
        ? path.join(claudeHome, 'projects', 'encoded', name)
        : path.join(codexHome, 'sessions', '2026', '12', '01', name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, jsonl(rows));
    return file;
  };
  const adapter = (extra = {}) =>
    new NativeDiscoveryAdapter({ id: 'native-fixture', host, claudeHome, codexHome, ...extra });
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()));
    assert.ok(path.basename(root).startsWith('native-discovery-fixture-'));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, claudeHome, codexHome, project, write, adapter };
}
const rejectCode = (run, code) =>
  assert.rejects(
    run,
    (error) => error instanceof NativeDiscoveryError && error.code === code && error.safeBeforeDispatch,
  );

test('only explicitly supplied transcript roots are scanned; credentials and project source stay outside scope', async (t) => {
  const f = fixture(t);
  f.write('claude', 'claude-1.jsonl', [claude('claude-1', f.project)]);
  f.write('codex', 'rollout-codex-1.jsonl', [codex('codex-1', f.project)]);
  const traps = [
    path.join(f.claudeHome, '.credentials.json'),
    path.join(f.codexHome, 'auth.json'),
    path.join(f.claudeHome, 'history.jsonl'),
    path.join(f.project, 'source.jsonl'),
  ];
  for (const trap of traps) writeFileSync(trap, jsonl([claude('secret-trap', f.project)]));
  f.write('claude', 'credentials.jsonl', [claude('credential-trap', f.project)]);
  f.write('codex', 'other.jsonl', [codex('wrong-file-trap', f.project)]);
  const digests = traps.map((file) => createHash('sha256').update(readFileSync(file)).digest('hex'));
  const result = await discoverNativeSessions(f);
  assert.deepEqual(result.sessions.map((s) => s.localId).sort(), ['claude:claude-1', 'codex:codex-1']);
  assert.equal(result.projects.length, 1);
  assert.equal(result.diagnostics.filesRead, 2);
  assert.deepEqual(
    traps.map((file) => createHash('sha256').update(readFileSync(file)).digest('hex')),
    digests,
  );
  const original = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = f.claudeHome;
  try {
    assert.equal((await discoverNativeSessions()).sessions.length, 0);
  } finally {
    if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = original;
  }
});

test('Claude metadata prefers manual title and history keeps user, assistant, tool and terminal distinct', async (t) => {
  const f = fixture(t);
  f.write('claude', 'claude-roles.jsonl', [
    claude('claude-roles', f.project, 'First question'),
    {
      type: 'assistant',
      sessionId: 'claude-roles',
      timestamp: '2026-12-01T01:01:00Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'internal reasoning' },
          { type: 'text', text: 'Assistant answer' },
          { type: 'tool_use', name: 'Read', input: { secret: 'not rendered' } },
        ],
      },
    },
    {
      type: 'user',
      sessionId: 'claude-roles',
      message: { role: 'user', content: [{ type: 'tool_result', content: 'Tool output' }] },
    },
    {
      type: 'user',
      sessionId: 'claude-roles',
      message: { role: 'user', content: '<local-command-stdout>Terminal output</local-command-stdout>' },
    },
    { type: 'custom-title', sessionId: 'claude-roles', customTitle: 'Manually named' },
    { type: 'ai-title', sessionId: 'claude-roles', aiTitle: 'Automatic title' },
    {
      type: 'last-prompt',
      sessionId: 'claude-roles',
      lastPrompt: 'Last prompt',
      timestamp: '2026-12-01T02:00:00Z',
    },
  ]);
  const adapter = f.adapter();
  t.after(() => adapter.close());
  const snapshot = await adapter.snapshot();
  assert.equal(snapshot.sessions[0].title, 'Manually named');
  assert.equal(snapshot.sessions[0].lastActivity, '2026-12-01T02:00:00.000Z');
  assert.equal(snapshot.sessions[0].state, 'unknown');
  assert.equal(snapshot.sessions[0].discovery.cwdStatus, 'present');
  const history = await adapter.history('claude:claude-roles');
  assert.deepEqual(
    history.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'tool', 'terminal'],
  );
  assert.ok(!JSON.stringify(history).includes('internal reasoning'));
  assert.ok(!JSON.stringify(history).includes('not rendered'));
});

test('Codex uses actual user events, canonical assistant messages and tool outputs, avoiding echo duplicates', async (t) => {
  const f = fixture(t);
  f.write('codex', 'rollout-codex-roles.jsonl', [
    codex('codex-roles', f.project),
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'INTERNAL SYSTEM PROMPT' }],
      },
    },
    {
      type: 'event_msg',
      payload: { type: 'user_message', kind: 'notification', message: 'Not a user prompt' },
    },
    {
      type: 'event_msg',
      timestamp: '2026-12-01T01:00:01Z',
      payload: { type: 'user_message', message: 'Real user prompt' },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        channel: 'analysis',
        content: [{ type: 'output_text', text: 'Internal analysis' }],
      },
    },
    { type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'Hidden reasoning' }] } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Final answer' } },
    {
      type: 'response_item',
      timestamp: '2026-12-01T01:00:02Z',
      payload: {
        type: 'message',
        role: 'assistant',
        channel: 'final',
        content: [{ type: 'output_text', text: 'Final answer' }],
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'shell',
        call_id: 'tool-1',
        arguments: 'sensitive unused arguments',
      },
    },
    {
      type: 'event_msg',
      payload: { type: 'exec_command_end', call_id: 'tool-1', stdout: 'duplicate tool output' },
    },
    {
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'tool-1', output: 'Tool output' },
    },
    {
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: { type: 'UserMessage', content: [{ type: 'input_text', text: 'Follow-up user prompt' }] },
      },
    },
  ]);
  const adapter = f.adapter();
  t.after(() => adapter.close());
  const snapshot = await adapter.snapshot();
  assert.equal(snapshot.sessions[0].title, 'Real user prompt');
  assert.equal(snapshot.sessions[0].nativeThreadId, 'codex-roles');
  const history = await adapter.history('codex:codex-roles');
  assert.deepEqual(
    history.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'tool', 'user'],
  );
  for (const hidden of [
    'INTERNAL',
    'Not a user',
    'Internal analysis',
    'Hidden reasoning',
    'duplicate tool',
    'sensitive unused',
  ])
    assert.ok(!JSON.stringify(history).includes(hidden));
});

test('subagent/tool-result directories and Codex subagent rollouts are excluded', async (t) => {
  const f = fixture(t);
  f.write('claude', 'subagents/child.jsonl', [claude('child', f.project)]);
  f.write('claude', 'tool-results/result.jsonl', [claude('tool-child', f.project)]);
  f.write('codex', 'rollout-child.jsonl', [
    { ...codex('child', f.project), payload: { id: 'child', cwd: f.project, thread_source: 'subagent' } },
  ]);
  f.write('codex', 'rollout-child2.jsonl', [
    { ...codex('child2', f.project), payload: { id: 'child2', cwd: f.project, source: { subagent: {} } } },
  ]);
  assert.equal((await discoverNativeSessions(f)).sessions.length, 0);
});

test('valid Windows cwd remains visible when missing and groups case-insensitive cross-provider paths', async (t) => {
  const f = fixture(t);
  const windowsPath = `Z:\\nonexistent-${randomUUID()}\\Project`;
  f.write('claude', 'windows.jsonl', [claude('win-claude', windowsPath)]);
  f.write('codex', 'rollout-windows.jsonl', [
    codex('win-codex', windowsPath.toLowerCase().replaceAll('\\', '/')),
  ]);
  f.write('claude', 'no-cwd.jsonl', [claude('unknown-cwd', undefined)]);
  f.write('claude', 'relative.jsonl', [claude('relative-cwd', 'relative/project')]);
  f.write('claude', 'unc.jsonl', [claude('unc-cwd', '\\\\unprobed-server\\share\\project')]);
  const result = await discoverNativeSessions(f);
  const a = result.sessions.find((s) => s.localId === 'claude:win-claude');
  const b = result.sessions.find((s) => s.localId === 'codex:win-codex');
  assert.equal(a.projectLocalId, b.projectLocalId);
  assert.equal(a.discovery.cwdStatus, 'missing');
  assert.equal(a.cwd, windowsPath);
  assert.equal(
    result.sessions.find((s) => s.localId === 'claude:unknown-cwd').discovery.cwdStatus,
    'unknown',
  );
  assert.equal(
    result.sessions.find((s) => s.localId === 'claude:relative-cwd').discovery.cwdStatus,
    'invalid',
  );
  assert.equal(
    result.sessions.find((s) => s.localId === 'claude:unc-cwd').discovery.cwdReason,
    'network_path_not_probed',
  );
});

test('bad and oversized lines are tolerated without losing valid session metadata', async (t) => {
  const f = fixture(t);
  f.write('claude', 'damaged.jsonl', [
    '{broken',
    'x'.repeat(2048),
    claude('damaged', f.project),
    { type: 'assistant', sessionId: 'damaged', message: { role: 'assistant', content: 'Still readable' } },
  ]);
  const result = await discoverNativeSessions({ ...f, limits: { maxLineBytes: 1024 } });
  assert.equal(result.sessions.length, 1);
  assert.equal(result.diagnostics.badLines, 1);
  assert.equal(result.diagnostics.oversizedLines, 1);
});

test('duplicate native IDs are deduplicated and differing cwd is explicitly conflicted', async (t) => {
  const f = fixture(t);
  f.write('claude', 'copy-1.jsonl', [claude('duplicate', f.project, 'First', '2026-01-01T00:00:00Z')]);
  f.write('claude', 'copy-2.jsonl', [claude('duplicate', f.project, 'Second', '2026-02-01T00:00:00Z')]);
  f.write('claude', 'copy-3.jsonl', [
    claude('duplicate', path.join(f.root, 'another-project'), 'Third', '2026-03-01T00:00:00Z'),
  ]);
  const result = await discoverNativeSessions(f);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].localId, 'claude:duplicate');
  assert.equal(result.sessions[0].title, 'Third');
  assert.equal(result.sessions[0].discovery.conflict, 'duplicate_native_id_different_cwd');
  assert.equal(result.sessions[0].discovery.sourceFiles.length, 3);
  assert.equal(result.sessions[0].canControl, false);
});

test('symlink/junction escapes are not scanned and replacing a selected source is rejected', async (t) => {
  const f = fixture(t);
  const outside = path.join(f.root, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'escape.jsonl'), jsonl([claude('escaped', f.project)]));
  symlinkSync(
    outside,
    path.join(f.claudeHome, 'projects', 'escape'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const selected = f.write('claude', 'safe.jsonl', [claude('safe', f.project)]);
  const adapter = f.adapter();
  t.after(() => adapter.close());
  assert.deepEqual(
    (await adapter.snapshot()).sessions.map((s) => s.localId),
    ['claude:safe'],
  );
  rmSync(selected);
  assert.equal(path.dirname(selected), path.join(f.claudeHome, 'projects', 'encoded'));
  rmdirSync(path.dirname(selected));
  writeFileSync(path.join(outside, 'safe.jsonl'), jsonl([claude('escaped', f.project)]));
  symlinkSync(outside, path.dirname(selected), process.platform === 'win32' ? 'junction' : 'dir');
  await rejectCode(() => adapter.history('claude:safe'), 'native_source_outside_root');
});

test('a provider projects root redirected outside the explicit home fails closed', async (t) => {
  const f = fixture(t);
  const alternateHome = path.join(f.root, 'alternate');
  mkdirSync(alternateHome);
  symlinkSync(
    path.join(f.claudeHome, 'projects'),
    path.join(alternateHome, 'projects'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const result = await discoverNativeSessions({ claudeHome: alternateHome });
  assert.equal(result.sessions.length, 0);
  assert.ok(result.diagnostics.issues.some((i) => i.code === 'transcript_root_outside_home'));
});

test('file and byte limits are explicit; history is a bounded contiguous tail with backward pagination', async (t) => {
  const f = fixture(t);
  const rows = [codex('large', f.project)];
  for (let i = 0; i < 80; i++)
    rows.push({
      type: 'event_msg',
      timestamp: `2026-12-01T01:00:${String(i % 60).padStart(2, '0')}Z`,
      payload: { type: 'user_message', message: `${i}:` + 'x'.repeat(90) },
    });
  f.write('codex', 'rollout-large.jsonl', rows);
  const adapter = f.adapter({ limits: { maxFileBytes: 2048, maxTotalBytes: 2048 } });
  t.after(() => adapter.close());
  const snapshot = await adapter.snapshot();
  assert.ok(snapshot.diagnostics.bytesRead <= 2048);
  assert.equal(snapshot.diagnostics.truncated, true);
  assert.equal(snapshot.sessions[0].discovery.historyTruncated, true);
  const latest = await adapter.history('codex:large', { limit: 2 });
  assert.equal(latest.truncated, true);
  assert.ok(latest.diagnostics.bytesRead <= 2048);
  assert.deepEqual(
    latest.messages.map((m) => m.text.split(':')[0]),
    ['78', '79'],
  );
  assert.equal(latest.nextOffset, 2);
  const earlier = await adapter.history('codex:large', { limit: 2, offset: 2 });
  assert.deepEqual(
    earlier.messages.map((m) => m.text.split(':')[0]),
    ['76', '77'],
  );
  f.write('claude', 'another.jsonl', [claude('another', f.project)]);
  const limited = await discoverNativeSessions({ ...f, limits: { maxFiles: 1 } });
  assert.equal(limited.diagnostics.filesRead, 1);
  assert.equal(limited.diagnostics.truncated, true);
});

test('selected-history reads do not rescan other transcripts and detect changed native identity', async (t) => {
  const f = fixture(t);
  const selected = f.write('claude', 'selected.jsonl', [claude('selected', f.project)]);
  const other = f.write('claude', 'other.jsonl', [claude('other', f.project)]);
  const adapter = f.adapter();
  t.after(() => adapter.close());
  await adapter.snapshot();
  rmSync(other);
  assert.equal((await adapter.history('claude:selected')).messages.length, 1);
  writeFileSync(selected, jsonl([claude('replacement', f.project)]));
  await rejectCode(() => adapter.history('claude:selected'), 'native_history_identity_changed');
});

test('an oversized unrecognized transcript still reports truncation within the read budget', async (t) => {
  const f = fixture(t);
  f.write('codex', 'rollout-unrecognized.jsonl', ['x'.repeat(10000)]);
  const result = await discoverNativeSessions({ ...f, limits: { maxFileBytes: 512 } });
  assert.equal(result.sessions.length, 0);
  assert.equal(result.diagnostics.truncated, true);
  assert.ok(result.diagnostics.bytesRead <= 512);
  assert.ok(result.diagnostics.issues.some((issue) => issue.code === 'transcript_byte_limit'));
});

test('mixed identities, absent history roots, malformed limits and write attempts fail safely', async (t) => {
  const f = fixture(t);
  f.write('claude', 'mixed.jsonl', [claude('one', f.project), claude('two', f.project)]);
  const adapter = f.adapter();
  t.after(() => adapter.close());
  const snapshot = await adapter.snapshot();
  assert.equal(snapshot.executor.type, 'native-discovery');
  assert.equal(snapshot.executor.writable, false);
  assert.ok(snapshot.sessions.every((s) => s.availability === 'unknown' && !s.canControl));
  assert.equal(snapshot.sessions[0].discovery.conflict, 'mixed_native_ids_in_file');
  await rejectCode(() => adapter.history('claude:one'), 'native_history_identity_conflict');
  for (const fn of [
    () => adapter.dispatch('claude:one', {}),
    () => adapter.createProject({}),
    () => adapter.createSession({}),
  ])
    await rejectCode(fn, 'native_discovery_read_only');
  await rejectCode(() => adapter.history('claude:one', { limit: 0 }), 'native_history_page_invalid');
  await rejectCode(
    () => discoverNativeSessions({ claudeHome: 'relative' }),
    'native_provider_home_must_be_absolute',
  );
  await rejectCode(
    () => discoverNativeSessions({ limits: { maxFiles: 0 } }),
    'native_discovery_limits_invalid',
  );
  const absent = await discoverNativeSessions({ claudeHome: path.join(f.root, 'absent') });
  assert.equal(absent.diagnostics.issues[0].code, 'provider_history_missing');
});

test('watching is event driven, scoped to allowed JSONL roots and closed explicitly', async (t) => {
  const f = fixture(t);
  const adapter = f.adapter();
  t.after(() => adapter.close());
  const result = await adapter.startWatching();
  assert.equal(result.watchedRoots.length, 2);
  const changed = new Promise((done, reject) => {
    const timeout = setTimeout(() => reject(new Error('No fixture watch event')), 2500);
    adapter.once('change', () => {
      clearTimeout(timeout);
      done();
    });
  });
  f.write('codex', 'rollout-watch.jsonl', [codex('watched', f.project)]);
  await changed;
  const snapshot = await adapter.snapshot();
  assert.equal(snapshot.sessions[0].localId, 'codex:watched');
  assert.deepEqual(snapshot.executor.discovery.roots, { claude: f.claudeHome, codex: f.codexHome });
  const historyChanged = new Promise((done, reject) => {
    const timeout = setTimeout(() => reject(new Error('No selected history event')), 2500);
    adapter.once('session_event', (event) => {
      clearTimeout(timeout);
      done(event);
    });
  });
  appendFileSync(
    path.join(f.codexHome, 'sessions', '2026', '12', '01', 'rollout-watch.jsonl'),
    jsonl([{ type: 'event_msg', payload: { type: 'user_message', message: 'Appended input' } }]),
  );
  assert.deepEqual(await historyChanged, { localId: 'codex:watched', kind: 'history_changed', data: {} });
  assert.equal((await adapter.history('codex:watched')).messages[0].text, 'Appended input');
  adapter.close();
  assert.equal(adapter.watchers.size, 0);
  await rejectCode(() => adapter.startWatching(), 'native_discovery_closed');
});

test('manual snapshot attaches previously enabled watching when a missing history directory is created', async (t) => {
  const f = fixture(t);
  const home = path.join(f.root, 'created-later');
  const adapter = f.adapter({ claudeHome: home, codexHome: undefined });
  t.after(() => adapter.close());
  const initial = await adapter.startWatching();
  assert.equal(initial.watchedRoots.length, 0);
  assert.equal(initial.diagnostics[0].code, 'watch_history_missing');
  mkdirSync(path.join(home, 'projects'), { recursive: true });
  await adapter.snapshot();
  assert.equal(adapter.watchers.size, 1);
  await adapter.snapshot();
  assert.equal(adapter.watchers.size, 1);
});

test('a few huge active transcripts do not use up the scan budget and hide older sessions', async (t) => {
  const f = fixture(t);
  const filler = 'x'.repeat(900);
  // Three large, recently active sessions (1.5 MB each) and one small, older session.
  for (const n of [1, 2, 3]) {
    const rows = [claude('big-' + n, f.project, 'Big session ' + n, '2026-12-08T01:00:00Z')];
    for (let i = 0; i < 1600; i++)
      rows.push({ type: 'assistant', sessionId: 'big-' + n, message: { role: 'assistant', content: filler } });
    f.write('claude', `big-${n}.jsonl`, rows);
  }
  const old = f.write('claude', 'old.jsonl', [claude('old-session', f.project, 'Older question')]);
  const past = new Date('2026-12-01T00:00:00Z');
  const { utimesSync } = await import('node:fs');
  utimesSync(old, past, past);
  const adapter = f.adapter({ limits: { maxTotalBytes: 2 * 1024 * 1024 } });
  t.after(() => adapter.close());
  const snapshot = await adapter.snapshot();
  assert.ok(snapshot.sessions.some((s) => s.localId === 'claude:old-session'), 'older session still discovered');
  const big = snapshot.sessions.find((s) => s.localId === 'claude:big-1');
  assert.equal(big.discovery?.historyTruncated ?? false, false, 'partial scan alone is not reported as cut history');
});
