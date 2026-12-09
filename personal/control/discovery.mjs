import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { constants, watch } from 'node:fs';
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export class NativeDiscoveryError extends Error {
  constructor(code, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
    this.safeBeforeDispatch = true;
  }
}
const fail = (code, status) => {
  throw new NativeDiscoveryError(code, status);
};
const defaults = Object.freeze({
  maxFiles: 1000,
  maxTotalBytes: 64 * 1024 * 1024,
  maxFileBytes: 4 * 1024 * 1024,
  maxDirectories: 2000,
  maxEntries: 20000,
  maxDepth: 12,
  maxLineBytes: 1024 * 1024,
});
const SCAN_FILE_BYTES = 512 * 1024;
const ceilings = {
  maxFiles: 10000,
  maxTotalBytes: 512 * 1024 * 1024,
  maxFileBytes: 16 * 1024 * 1024,
  maxDirectories: 10000,
  maxEntries: 100000,
  maxDepth: 32,
  maxLineBytes: 2 * 1024 * 1024,
};
function limitsOf(input = {}) {
  const result = { ...defaults, ...input };
  for (const [key, value] of Object.entries(result)) {
    if (!(key in defaults) || !Number.isSafeInteger(value) || value < 1 || value > ceilings[key])
      fail('native_discovery_limits_invalid', 400);
  }
  return result;
}
const inside = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};
const idValue = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value) ? value : null;
const titleText = (value) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
const isoTime = (value) => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(timestamp) && Math.abs(timestamp) < 8.64e15
    ? new Date(timestamp).toISOString()
    : null;
};
const blockText = (value) => {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .filter(
      (part) =>
        part && ['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string',
    )
    .map((part) => part.text)
    .join('\n');
};
const skippedDirectories = new Set(['subagents', 'tool-results', 'node_modules', '.git']);
const credentialName = /(?:^|[._-])(?:credentials?|auth|tokens?)(?:[._-]|$)/i;

function diagnostics() {
  return {
    filesRead: 0,
    bytesRead: 0,
    directoriesVisited: 0,
    entriesVisited: 0,
    badLines: 0,
    oversizedLines: 0,
    skippedLinks: 0,
    truncated: false,
    issues: [],
  };
}
function issue(report, code, detail = {}) {
  if (report.issues.length < 200) report.issues.push({ code, ...detail });
}

/** Homes are explicit capabilities. Never obtain a home or credential from env. */
async function candidatesFor(provider, home, limits, report) {
  if (home === undefined || home === null) return [];
  if (typeof home !== 'string' || !path.isAbsolute(home)) fail('native_provider_home_must_be_absolute', 400);
  let homeReal, root;
  try {
    homeReal = await realpath(home);
    root = await realpath(path.join(homeReal, provider === 'claude' ? 'projects' : 'sessions'));
    if (!inside(homeReal, root)) {
      issue(report, 'transcript_root_outside_home', { provider });
      return [];
    }
    if (!(await stat(root)).isDirectory()) {
      issue(report, 'transcript_root_not_directory', { provider });
      return [];
    }
  } catch {
    issue(report, 'provider_history_missing', { provider });
    return [];
  }
  const found = [];
  const visit = async (directory, depth) => {
    if (
      depth > limits.maxDepth ||
      report.directoriesVisited >= limits.maxDirectories ||
      report.entriesVisited >= limits.maxEntries
    ) {
      report.truncated = true;
      issue(report, 'directory_scan_limit', { provider });
      return;
    }
    let handle;
    try {
      const actual = await realpath(directory);
      if (!inside(root, actual)) {
        report.skippedLinks++;
        issue(report, 'directory_outside_root', { provider });
        return;
      }
      report.directoriesVisited++;
      handle = await opendir(directory);
      for await (const entry of handle) {
        if (report.entriesVisited >= limits.maxEntries) {
          report.truncated = true;
          break;
        }
        report.entriesVisited++;
        if (entry.isSymbolicLink()) {
          report.skippedLinks++;
          continue;
        }
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!skippedDirectories.has(entry.name.toLowerCase())) await visit(file, depth + 1);
        } else if (
          entry.isFile() &&
          !credentialName.test(entry.name) &&
          (provider === 'claude' ? /\.jsonl$/i.test(entry.name) : /^rollout[^/\\]*\.jsonl$/i.test(entry.name))
        ) {
          if (found.length >= limits.maxFiles * 4) {
            report.truncated = true;
            continue;
          }
          try {
            const info = await lstat(file);
            if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) {
              report.skippedLinks++;
              continue;
            }
            found.push({ provider, homeReal, root, file, mtimeMs: info.mtimeMs, size: info.size });
          } catch {
            issue(report, 'transcript_unreadable', { provider });
          }
        }
      }
    } catch {
      issue(report, 'directory_unreadable', { provider });
    } finally {
      await handle?.close().catch(() => {});
    }
  };
  await visit(root, 0);
  return found;
}

/** Validate the actual file again at every read, including selected-history reads. */
async function readBounded(source, allowance) {
  const actualRoot = await realpath(source.root);
  if (actualRoot !== source.root || !inside(source.homeReal, actualRoot)) fail('native_source_changed', 403);
  const info = await lstat(source.file);
  const actual = await realpath(source.file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1 || !inside(source.root, actual))
    fail('native_source_outside_root', 403);
  const file = await open(source.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await file.stat();
    if (
      !current.isFile() ||
      current.nlink > 1 ||
      current.dev !== info.dev ||
      current.ino !== info.ino ||
      !inside(source.root, await realpath(source.file))
    )
      fail('native_source_changed', 403);
    const bytes = Math.min(current.size, allowance);
    const partial = current.size > bytes;
    const read = async (length, position) => {
      const buffer = Buffer.alloc(length);
      let used = 0;
      while (used < length) {
        const result = await file.read(buffer, used, length - used, position + used);
        if (!result.bytesRead) break;
        used += result.bytesRead;
      }
      return { buffer: buffer.subarray(0, used), offset: position };
    };
    if (!partial) {
      const section = await read(bytes, 0);
      return {
        sections: [section],
        bytesRead: section.buffer.length,
        partial: false,
        mtime: isoTime(current.mtimeMs),
      };
    }
    // Header identifies the session; the remaining budget retains a contiguous
    // recent history tail. We never pretend the missing middle was loaded.
    const headBytes = Math.min(64 * 1024, Math.floor(bytes / 4));
    const tailBytes = bytes - headBytes;
    const sections = [await read(headBytes, 0), await read(tailBytes, current.size - tailBytes)];
    return {
      sections,
      bytesRead: sections.reduce((sum, section) => sum + section.buffer.length, 0),
      partial: true,
      mtime: isoTime(current.mtimeMs),
    };
  } finally {
    await file.close();
  }
}

function recordsOf(read, limits, report) {
  const records = [];
  for (let sectionIndex = 0; sectionIndex < read.sections.length; sectionIndex++) {
    const { buffer, offset } = read.sections[sectionIndex];
    let start = 0;
    // A tail may start in the middle of UTF-8/JSON. Drop that incomplete line.
    if (offset > 0) {
      const first = buffer.indexOf(10);
      if (first === -1) continue;
      start = first + 1;
    }
    while (start < buffer.length) {
      const newline = buffer.indexOf(10, start);
      if (newline === -1 && read.partial && sectionIndex === 0) break;
      const end = newline === -1 ? buffer.length : newline;
      if (end - start > limits.maxLineBytes) report.oversizedLines++;
      else {
        const line = buffer
          .subarray(start, end)
          .toString('utf8')
          .trim()
          .replace(/^\uFEFF/, '');
        if (line) {
          try {
            const data = JSON.parse(line);
            if (data && typeof data === 'object' && !Array.isArray(data))
              records.push({
                data,
                offset: offset + start,
                tail: !read.partial || sectionIndex === read.sections.length - 1,
              });
          } catch {
            report.badLines++;
          }
        }
      }
      if (newline === -1) break;
      start = newline + 1;
    }
  }
  return records;
}

function metadataOf(provider, records, fallbackTime) {
  const ids = new Set();
  let nativeId, cwd, customTitle, aiTitle, lastPrompt, firstUser, assistantTitle, lastActivity;
  let subagent = false;
  for (const { data } of records) {
    const payload = data.payload;
    if (provider === 'claude') {
      const id = idValue(data.sessionId);
      if (id && data.isSidechain !== true) {
        ids.add(id);
        nativeId ??= id;
      }
      if (id && id === nativeId && typeof data.cwd === 'string') cwd = data.cwd;
      if (id && id !== nativeId) continue;
      if (data.isSidechain === true) continue;
      if (data.type === 'custom-title') customTitle = titleText(data.customTitle) || customTitle;
      if (data.type === 'ai-title') aiTitle = titleText(data.aiTitle) || aiTitle;
      if (data.type === 'last-prompt') lastPrompt = titleText(data.lastPrompt) || lastPrompt;
      if (data.type === 'user' && !data.isMeta && data.message?.role === 'user')
        firstUser ||= titleText(blockText(data.message.content));
    } else {
      if (data.type === 'session_meta') {
        const id = idValue(payload?.id);
        if (id) {
          ids.add(id);
          nativeId ??= id;
        }
        if (typeof payload?.cwd === 'string') cwd = payload.cwd;
        if (
          payload?.thread_source === 'subagent' ||
          (payload?.source && typeof payload.source === 'object' && 'subagent' in payload.source)
        )
          subagent = true;
      }
      if (!cwd && data.type === 'turn_context' && typeof payload?.cwd === 'string') cwd = payload.cwd;
      if (
        data.type === 'event_msg' &&
        payload?.type === 'user_message' &&
        (!payload.kind || payload.kind === 'plain')
      )
        firstUser ||= titleText(payload.message);
      if (
        data.type === 'event_msg' &&
        payload?.type === 'item_completed' &&
        payload.item?.type === 'UserMessage'
      )
        firstUser ||= titleText(blockText(payload.item.content));
      if (
        data.type === 'response_item' &&
        payload?.type === 'message' &&
        payload.role === 'assistant' &&
        payload.channel !== 'analysis'
      )
        assistantTitle = titleText(blockText(payload.content)) || assistantTitle;
    }
    const timestamp = isoTime(data.timestamp);
    if (timestamp && (!lastActivity || timestamp > lastActivity)) lastActivity = timestamp;
  }
  return {
    nativeId,
    cwd,
    title:
      customTitle || aiTitle || lastPrompt || firstUser || assistantTitle || `Untitled ${provider} session`,
    lastActivity: lastActivity ?? fallbackTime,
    timeSource: lastActivity ? 'transcript' : 'file-mtime',
    mixedIds: ids.size > 1,
    subagent,
  };
}

async function projectPath(value, provider, nativeId) {
  if (typeof value !== 'string' || !value.trim())
    return {
      path: `unknown://${provider}/${nativeId}`,
      key: `unknown:${provider}:${nativeId}`,
      status: 'unknown',
      reason: 'cwd_not_recorded',
    };
  if (value.length > 4096 || /[\x00-\x1f]/.test(value) || /^\\\\[?.]\\/.test(value))
    return {
      path: value.slice(0, 4096),
      key: `invalid:${provider}:${nativeId}`,
      status: 'invalid',
      reason: 'cwd_invalid',
    };
  const windows = /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
  const posix = value.startsWith('/');
  if (!windows && !posix)
    return {
      path: value,
      key: `invalid:${provider}:${nativeId}`,
      status: 'invalid',
      reason: 'cwd_not_absolute',
    };
  const normalized = windows ? path.win32.normalize(value) : path.posix.normalize(value);
  const key = windows ? normalized.replaceAll('\\', '/').toLowerCase().replace(/\/$/, '') : normalized;
  if (windows && normalized.startsWith('\\\\'))
    return { path: normalized, key, status: 'unknown', reason: 'network_path_not_probed' };
  if (windows !== (process.platform === 'win32'))
    return { path: normalized, key, status: 'missing', reason: 'different_platform' };
  try {
    return {
      path: normalized,
      key,
      status: (await stat(normalized)).isDirectory() ? 'present' : 'invalid',
      reason: 'directory_checked',
    };
  } catch {
    return { path: normalized, key, status: 'missing', reason: 'directory_not_found' };
  }
}

async function scan(config) {
  const limits = limitsOf(config.limits);
  const report = diagnostics();
  const candidates = [];
  for (const [provider, home] of [
    ['claude', config.claudeHome],
    ['codex', config.codexHome],
  ])
    candidates.push(...(await candidatesFor(provider, home, limits, report)));
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  const byId = new Map();
  for (const source of candidates) {
    if (report.filesRead >= limits.maxFiles || report.bytesRead >= limits.maxTotalBytes) {
      report.truncated = true;
      issue(report, 'file_or_byte_limit');
      break;
    }
    try {
      // The scan needs only identity (head) and recent activity/title (tail); full history is
      // read on demand. A small per-file share keeps a few huge active transcripts from using
      // up the scan budget and hiding older sessions.
      const read = await readBounded(
        source,
        Math.min(SCAN_FILE_BYTES, limits.maxFileBytes, limits.maxTotalBytes - report.bytesRead),
      );
      report.filesRead++;
      report.bytesRead += read.bytesRead;
      const records = recordsOf(read, limits, report);
      const metadata = metadataOf(source.provider, records, read.mtime);
      // Reading only part of a file during the scan is normal; history is cut only when the
      // file is larger than what a history read can load.
      const historyCut = read.partial && (source.size ?? Infinity) > limits.maxFileBytes;
      if (historyCut) {
        report.truncated = true;
        issue(report, 'transcript_byte_limit', { provider: source.provider });
      }
      if (!metadata.nativeId || metadata.subagent) continue;
      const cwd = await projectPath(metadata.cwd, source.provider, metadata.nativeId);
      const localId = `${source.provider}:${metadata.nativeId}`;
      const projectLocalId = `native-project:${createHash('sha256').update(cwd.key).digest('hex').slice(0, 24)}`;
      const candidate = {
        source,
        metadata,
        cwd,
        projectLocalId,
        duplicateSources: [source.file],
        conflict: metadata.mixedIds ? 'mixed_native_ids_in_file' : null,
        truncated: historyCut,
      };
      const previous = byId.get(localId);
      if (!previous) byId.set(localId, candidate);
      else {
        const sources = [...previous.duplicateSources, source.file];
        const conflict =
          previous.conflict ||
          candidate.conflict ||
          (previous.cwd.key !== cwd.key ? 'duplicate_native_id_different_cwd' : null);
        const preferred =
          (metadata.lastActivity ?? '') > (previous.metadata.lastActivity ?? '') ? candidate : previous;
        preferred.duplicateSources = sources;
        preferred.conflict = conflict;
        byId.set(localId, preferred);
        issue(report, conflict ? 'duplicate_native_id_conflict' : 'duplicate_native_id', { localId });
      }
    } catch {
      issue(report, 'transcript_read_rejected', { provider: source.provider });
    }
  }
  const projects = new Map();
  const sessions = [];
  const sources = new Map();
  for (const [localId, item] of byId) {
    const { source, metadata, cwd, projectLocalId } = item;
    const windows = /^[A-Za-z]:/.test(cwd.path) || cwd.path.startsWith('\\\\');
    projects.set(projectLocalId, {
      localId: projectLocalId,
      name:
        cwd.status === 'unknown' && cwd.reason === 'cwd_not_recorded'
          ? 'Unknown project'
          : (windows ? path.win32.basename(cwd.path) : path.posix.basename(cwd.path)) || cwd.path,
      path: cwd.path,
      readOnly: true,
      cwdStatus: cwd.status,
    });
    sessions.push({
      localId,
      projectLocalId,
      title: metadata.title,
      provider: source.provider,
      nativeSessionId: metadata.nativeId,
      nativeThreadId: source.provider === 'codex' ? metadata.nativeId : null,
      nativeJobId: null,
      cwd: metadata.cwd ?? null,
      state: item.conflict ? 'needs-reconcile' : 'unknown',
      rawStatus: 'history_only',
      availability: 'unknown',
      canControl: false,
      archived: false,
      lastActivity: metadata.lastActivity,
      updatedAt: metadata.lastActivity,
      discovery: {
        sourceFile: source.file,
        sourceFiles: item.duplicateSources,
        historyTruncated: item.truncated,
        cwdStatus: cwd.status,
        cwdReason: cwd.reason,
        conflict: item.conflict,
        lastActivitySource: metadata.timeSource,
      },
    });
    sources.set(localId, item);
  }
  sessions.sort(
    (a, b) =>
      (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '') || a.localId.localeCompare(b.localId),
  );
  return { projects: [...projects.values()], sessions, diagnostics: report, sources, limits };
}

export async function discoverNativeSessions(config = {}) {
  const { projects, sessions, diagnostics } = await scan(config);
  return { projects, sessions, diagnostics };
}

function historyMessages(provider, nativeId, records) {
  const result = [];
  const rows = records.filter((row) => row.tail);
  const canonicalAssistant =
    provider === 'codex' &&
    rows.some(
      ({ data }) =>
        data.type === 'response_item' &&
        data.payload?.type === 'message' &&
        data.payload.role === 'assistant' &&
        data.payload.channel !== 'analysis',
    );
  const canonicalTools = new Set(
    rows
      .filter(
        ({ data }) =>
          data.type === 'response_item' &&
          ['function_call_output', 'custom_tool_call_output'].includes(data.payload?.type),
      )
      .map(({ data }) => data.payload.call_id),
  );
  const add = (row, role, content, suffix = '') => {
    if (typeof content !== 'string' || !content.trim()) return;
    result.push({
      id: `${provider}:${nativeId}:${row.offset}${suffix}`,
      role,
      text: content,
      timestamp: isoTime(row.data.timestamp),
    });
  };
  for (const row of rows) {
    const data = row.data;
    const payload = data.payload;
    if (provider === 'claude') {
      if (data.sessionId && data.sessionId !== nativeId) continue;
      if (data.isSidechain || data.isMeta) continue;
      if (
        data.type === 'attachment' &&
        data.attachment?.type === 'queued_command' &&
        (!data.attachment.commandMode || data.attachment.commandMode === 'prompt')
      )
        add(row, 'user', data.attachment.prompt);
      if (!['user', 'assistant'].includes(data.type) || data.message?.role !== data.type) continue;
      const content = data.message.content;
      if (typeof content === 'string') {
        const terminal = content.match(
          /^\s*<local-command-(?:stdout|stderr)>([\s\S]*)<\/local-command-(?:stdout|stderr)>\s*$/,
        );
        add(row, terminal ? 'terminal' : data.type, terminal ? terminal[1] : content);
      } else if (Array.isArray(content)) {
        content.forEach((block, index) => {
          if (block?.type === 'text') add(row, data.type, block.text, `:${index}`);
          if (block?.type === 'tool_result') add(row, 'tool', blockText(block.content), `:${index}`);
          if (block?.type === 'tool_use')
            add(row, 'tool', `Tool request: ${String(block.name ?? 'unknown')}`, `:${index}`);
        });
      }
    } else if (data.type === 'event_msg') {
      if (payload?.type === 'user_message' && (!payload.kind || payload.kind === 'plain'))
        add(row, 'user', payload.message);
      if (payload?.type === 'item_completed' && payload.item?.type === 'UserMessage')
        add(row, 'user', blockText(payload.item.content));
      if (payload?.type === 'agent_message' && !canonicalAssistant) add(row, 'assistant', payload.message);
      if (payload?.type === 'exec_command_end' && !canonicalTools.has(payload.call_id))
        add(row, 'tool', payload.aggregated_output ?? payload.stdout ?? payload.stderr);
    } else if (data.type === 'response_item') {
      if (payload?.type === 'message' && payload.role === 'assistant' && payload.channel !== 'analysis')
        add(row, 'assistant', blockText(payload.content));
      if (['function_call_output', 'custom_tool_call_output'].includes(payload?.type))
        add(row, 'tool', blockText(payload.output));
      if (['function_call', 'custom_tool_call'].includes(payload?.type))
        add(row, 'tool', `Tool request: ${String(payload.name ?? 'unknown')}`);
      // Wire user/system messages and reasoning are not user conversation turns.
    }
  }
  return result;
}

export class NativeDiscoveryAdapter extends EventEmitter {
  constructor(config) {
    super();
    if (!config || typeof config.id !== 'string' || !config.id || !config.host?.id)
      fail('native_discovery_config_invalid', 400);
    this.id = config.id;
    this.host = { ...config.host };
    this.type = 'native-discovery';
    this.name = 'Existing Claude / Codex history';
    this.writable = false;
    this.config = { claudeHome: config.claudeHome, codexHome: config.codexHome, limits: config.limits };
    this.sources = new Map();
    this.closed = false;
    this.scanTask = null;
    this.watchers = new Map();
    this.watchDiagnostics = [];
    this.watchingEnabled = false;
  }
  notifyChanged() {
    if (!this.closed) this.emit('change');
  }
  async startWatching() {
    if (this.closed) fail('native_discovery_closed', 503);
    this.watchingEnabled = true;
    const issues = [];
    const activeRoots = new Set();
    for (const [provider, home] of [
      ['claude', this.config.claudeHome],
      ['codex', this.config.codexHome],
    ]) {
      if (home === undefined || home === null) continue;
      if (typeof home !== 'string' || !path.isAbsolute(home))
        fail('native_provider_home_must_be_absolute', 400);
      try {
        const homeReal = await realpath(home);
        const root = await realpath(path.join(homeReal, provider === 'claude' ? 'projects' : 'sessions'));
        if (!inside(homeReal, root) || !(await stat(root)).isDirectory()) {
          issues.push({ code: 'watch_root_rejected', provider });
          continue;
        }
        activeRoots.add(root);
        if (this.watchers.has(root)) continue;
        const watcher = watch(root, { recursive: true, persistent: false }, (_event, filename) => {
          if (this.closed || !filename) return;
          const name = String(filename);
          const parts = name.split(/[\\/]/);
          const base = parts.at(-1);
          if (
            parts.some((part) => skippedDirectories.has(part.toLowerCase())) ||
            credentialName.test(base) ||
            (provider === 'claude' ? !/\.jsonl$/i.test(base) : !/^rollout[^/\\]*\.jsonl$/i.test(base))
          )
            return;
          const file = path.resolve(root, name);
          if (!inside(root, file)) return;
          void (async () => {
            try {
              if ((await realpath(root)) !== root || !inside(root, await realpath(path.dirname(file))))
                return;
              try {
                const info = await lstat(file);
                if (
                  !info.isFile() ||
                  info.isSymbolicLink() ||
                  info.nlink > 1 ||
                  !inside(root, await realpath(file))
                )
                  return;
              } catch (error) {
                if (error.code !== 'ENOENT') return;
              }
              this.notifyChanged();
              const key = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
              for (const [localId, item] of this.sources) {
                if (item.duplicateSources.some((source) => key(source) === key(file)))
                  this.emit('session_event', { localId, kind: 'history_changed', data: {} });
              }
            } catch {
              /* Removed/inaccessible paths are handled by explicit refresh. */
            }
          })();
        });
        watcher.on('error', () => {
          if (
            !this.watchDiagnostics.some(
              (issue) => issue.code === 'watch_unavailable' && issue.provider === provider,
            )
          )
            this.watchDiagnostics.push({ code: 'watch_unavailable', provider });
          watcher.close();
          this.watchers.delete(root);
        });
        this.watchers.set(root, watcher);
      } catch {
        issues.push({ code: 'watch_history_missing', provider });
      }
    }
    for (const [root, watcher] of this.watchers)
      if (!activeRoots.has(root)) {
        watcher.close();
        this.watchers.delete(root);
      }
    this.watchDiagnostics = issues;
    return { watchedRoots: [...this.watchers.keys()], diagnostics: issues };
  }
  async snapshot() {
    if (this.closed) fail('native_discovery_closed', 503);
    if (this.watchingEnabled) await this.startWatching();
    this.scanTask ??= scan(this.config);
    try {
      const result = await this.scanTask;
      this.sources = result.sources;
      this.limits = result.limits;
      const report = { ...result.diagnostics, watchIssues: [...this.watchDiagnostics] };
      return {
        host: this.host,
        executor: {
          id: this.id,
          hostId: this.host.id,
          name: this.name,
          type: this.type,
          availability: 'online',
          writable: false,
          discovery: {
            roots: { claude: this.config.claudeHome ?? null, codex: this.config.codexHome ?? null },
            limits: result.limits,
            diagnostics: report,
          },
        },
        projects: result.projects,
        sessions: result.sessions,
        diagnostics: report,
      };
    } finally {
      this.scanTask = null;
    }
  }
  async history(localId, { offset = 0, limit = 100 } = {}) {
    if (this.closed) fail('native_discovery_closed', 503);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 200
    )
      fail('native_history_page_invalid', 400);
    if (!this.sources.size) await this.snapshot();
    const item = this.sources.get(localId);
    if (!item) fail('native_session_not_discovered', 404);
    if (item.metadata.mixedIds) fail('native_history_identity_conflict', 409);
    let read;
    try {
      read = await readBounded(item.source, Math.min(this.limits.maxFileBytes, this.limits.maxTotalBytes));
    } catch (error) {
      if (error instanceof NativeDiscoveryError) throw error;
      fail('native_history_unavailable', 404);
    }
    const report = diagnostics();
    const records = recordsOf(read, this.limits, report);
    const metadata = metadataOf(item.source.provider, records, read.mtime);
    if (metadata.nativeId !== item.metadata.nativeId || metadata.mixedIds || metadata.subagent)
      fail('native_history_identity_changed', 409);
    const messages = historyMessages(item.source.provider, item.metadata.nativeId, records);
    const end = Math.max(0, messages.length - offset);
    const start = Math.max(0, end - limit);
    return {
      messages: messages.slice(start, end),
      nextOffset: start > 0 ? offset + limit : null,
      truncated: read.partial,
      source: 'native-transcript-read-only',
      diagnostics: {
        bytesRead: read.bytesRead,
        badLines: report.badLines,
        oversizedLines: report.oversizedLines,
      },
    };
  }
  async createProject() {
    fail('native_discovery_read_only', 403);
  }
  async createSession() {
    fail('native_discovery_read_only', 403);
  }
  async dispatch() {
    fail('native_discovery_read_only', 403);
  }
  close() {
    this.closed = true;
    this.sources.clear();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }
}
