(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const notificationLink = new URL(location.href).searchParams;
  let nativeNotificationTarget = notificationLink.has('native')
    ? { provider: notificationLink.get('provider'), id: notificationLink.get('native') }
    : null;
  let restoreConversation = !notificationLink.has('session') && !nativeNotificationTarget;
  const expandedActivity = new Set();
  function rememberSession(id) {
    try {
      if (id) localStorage.setItem('personal-workbench:last-session', id);
    } catch {}
  }
  const state = {
    client: null,
    csrf: null,
    loaded: false,
    connected: false,
    snapshot: { hosts: [], executors: [], projects: [], sessions: [] },
    selectedId: new URL(location.href).searchParams.get('session') || '',
    lease: null,
    busy: false,
    renewing: false,
    messages: [],
    nextOffset: null,
    historyLoading: false,
    historyError: '',
    historyTruncated: false,
    historyVersion: 0,
    stream: '',
    approvals: new Map(),
    drafts: new Map(),
    uncertain: new Map(),
    creating: { project: false, session: false },
    creationUnknown: { project: false, session: false },
    claiming: false,
    claimTarget: null,
    claimUnknown: new Set(),
    // Mobile feedback: the message being sent, run timing, and receipt reconciliation.
    pending: new Map(),
    runStarted: new Map(),
    finished: new Map(),
    lastStates: new Map(),
    reconciling: new Set(),
    manualRelease: new Set(),
    acquireError: '',
  };
  const baseTitle = document.title;
  // Photos waiting to be sent, per session: { mediaType, data (base64), preview (data URL) }.
  const attachments = new Map();
  function attachmentsFor(id = state.selectedId) {
    return attachments.get(id) ?? [];
  }
  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('这张图片无法读取'));
      reader.readAsDataURL(file);
    });
  }
  // Shrink phone photos (often 3–5 MB) to ≤1600px JPEG before upload.
  async function compressImage(file) {
    const source = await readAsDataUrl(file);
    const image = await new Promise((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error('这张图片无法读取'));
      node.src = source;
    });
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth || 1, image.naturalHeight || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const preview = canvas.toDataURL('image/jpeg', 0.82);
    return { mediaType: 'image/jpeg', data: preview.slice(preview.indexOf(',') + 1), preview };
  }
  function renderAttachments() {
    const list = $('image-previews');
    const items = attachmentsFor();
    list.replaceChildren();
    list.hidden = !items.length;
    items.forEach((item, index) => {
      const figure = element('figure', 'image-preview');
      const img = element('img');
      img.src = item.preview;
      img.alt = `待发送图片 ${index + 1}`;
      const remove = element('button', 'image-remove', '×');
      remove.type = 'button';
      remove.setAttribute('aria-label', '移除这张图片');
      remove.addEventListener('click', () => {
        const next = attachmentsFor().filter((_, i) => i !== index);
        if (next.length) attachments.set(state.selectedId, next);
        else attachments.delete(state.selectedId);
        renderAttachments();
        renderControls();
      });
      figure.append(img, remove);
      list.append(figure);
    });
  }
  async function addImages(files) {
    const id = state.selectedId;
    const room = 4 - attachmentsFor(id).length;
    const chosen = [...files].filter((file) => file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name));
    if (chosen.length > room) toast('一次最多发送 4 张图片');
    for (const file of chosen.slice(0, Math.max(0, room))) {
      try {
        const item = await compressImage(file);
        attachments.set(id, [...attachmentsFor(id), item]);
      } catch (error) {
        toast(error.message || '这张图片无法读取');
      }
    }
    if (id === state.selectedId) {
      renderAttachments();
      renderControls();
    }
  }
  // A session's own last choice wins; a session never used from Faye starts with the owner's
  // most recent choice anywhere, instead of silently falling back to "default".
  function storedPermission(id) {
    try {
      return (
        localStorage.getItem('personal-workbench:permission:' + id) ||
        localStorage.getItem('personal-workbench:permission:last') ||
        ''
      );
    } catch {
      return '';
    }
  }
  function storePermission(id, mode) {
    try {
      if (id && mode) {
        localStorage.setItem('personal-workbench:permission:' + id, mode);
        localStorage.setItem('personal-workbench:permission:last', mode);
      }
    } catch {}
  }
  function normalizedText(value) {
    return String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function duration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  }
  function noteState(id, next) {
    const previous = state.lastStates.get(id);
    state.lastStates.set(id, next);
    if (runningStates.has(next)) {
      // A run already in progress when the page opened has an unknown start (0 = no timer).
      if (!state.runStarted.has(id)) state.runStarted.set(id, previous === undefined ? 0 : Date.now());
      state.finished.delete(id);
    } else if (previous && runningStates.has(previous)) finishRun(id, next);
  }
  function finishRun(id, result) {
    const started = state.runStarted.get(id);
    const previous = state.finished.get(id);
    state.runStarted.delete(id);
    if (!started && previous && Date.now() - previous.at < 10000) {
      previous.result = result;
      return;
    }
    state.finished.set(id, { at: Date.now(), result, took: started ? Date.now() - started : null });
    const pending = state.pending.get(id);
    if (pending && pending.status !== 'unknown' && pending.status !== 'sending') state.pending.delete(id);
    if (id === state.selectedId && document.visibilityState === 'hidden' && /^[^✓!]/.test(document.title))
      document.title = (result === 'completed' ? '✓ 已完成 · ' : '! 需要查看 · ') + document.title;
  }
  const states = {
    idle: '就绪',
    running: '执行中',
    busy: '执行中',
    starting: '启动中',
    'waiting-for-approval': '等待审批',
    completed: '本轮完成',
    failed: '执行失败',
    interrupted: '已停止',
    offline: '离线',
    'needs-reconcile': '需要核对',
    'awaiting-receipt': '等待回执',
    waiting: '等待处理',
    unknown: '状态未知',
  };
  const runningStates = new Set([
    'running',
    'busy',
    'starting',
    'waiting-for-approval',
    'awaiting-receipt',
    'waiting',
  ]);
  let events = null;
  let toastTimer = null;
  let historyTimer = null;
  let messageFrame = null;
  let bootstrapPromise = null;
  let pageActive = true;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }
  function text(id, value) {
    $(id).textContent = value ?? '';
  }
  function notice(id, message) {
    text(id, message);
    $(id).hidden = !message;
    if (id === 'operation-notice') syncOperationPanel();
  }
  function syncOperationPanel() {
    const id = state.selectedId;
    const pendingUnknown = state.pending.get(id)?.status === 'unknown';
    const needsAction = (state.uncertain.has(id) || pendingUnknown) && !state.reconciling.has(id);
    $('operation-actions').hidden = !needsAction;
    $('reconcile-refresh').hidden = !state.uncertain.has(id);
    $('restore-draft').hidden = !pendingUnknown;
    $('operation-panel').hidden = $('operation-notice').hidden && $('operation-actions').hidden;
  }
  function toast(message) {
    clearTimeout(toastTimer);
    notice('toast', message);
    toastTimer = setTimeout(() => {
      $('toast').hidden = true;
    }, 4500);
  }
  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }
  function selected() {
    return state.snapshot.sessions.find((session) => session.id === state.selectedId);
  }
  function approvalsFor(id = state.selectedId) {
    if (!state.approvals.has(id)) state.approvals.set(id, new Map());
    return state.approvals.get(id);
  }
  function hostFor(item) {
    return state.snapshot.hosts.find((host) => host.id === item?.hostId);
  }
  function projectFor(session) {
    return state.snapshot.projects.find((project) => project.id === session?.projectId);
  }
  function executorFor(item) {
    return state.snapshot.executors.find((executor) => executor.id === item?.executorId);
  }
  function isDiscovered(session = selected()) {
    return executorFor(session)?.type === 'native-discovery';
  }
  function isReadOnlyDiscovery(session = selected()) {
    return isDiscovered(session) && session?.execution?.attached !== true;
  }
  function hasOwnedNativeRun(session = selected()) {
    return isDiscovered(session) && session?.execution?.ownedRun === true;
  }
  function canAttach(session = selected()) {
    return Boolean(
      session?.execution?.enabled === true &&
      session.execution.attached === false &&
      session.execution.canAttach === true,
    );
  }
  function permissionModes(session = selected()) {
    if (session?.provider === 'codex' && !isDiscovered(session)) return ['acceptEdits'];
    const modes = session?.supportedPermissionModes ?? ['default', 'plan', 'acceptEdits'];
    return Array.isArray(modes)
      ? [...new Set(modes.filter((mode) => ['default', 'plan', 'acceptEdits', 'auto'].includes(mode)))]
      : [];
  }
  function permissionKey(session = selected()) {
    return JSON.stringify([session?.provider, isDiscovered(session), permissionModes(session)]);
  }
  function discoveryExecutors() {
    return state.snapshot.executors.filter((executor) => executor.type === 'native-discovery');
  }
  function discoveryOnly() {
    return (
      discoveryExecutors().length > 0 &&
      state.snapshot.executors.every((executor) => executor.type === 'native-discovery')
    );
  }
  function unavailable(value) {
    return value === false || ['offline', 'unavailable', 'disabled'].includes(value);
  }
  function providerName(value) {
    return value === 'claude' ? 'Claude' : value === 'codex' ? 'Codex' : value || '未知提供方';
  }
  function statusName(session) {
    return states[session?.state] || session?.state || '状态未知';
  }
  function expiry(value) {
    return typeof value === 'number' ? (value < 100000000000 ? value * 1000 : value) : Date.parse(value);
  }
  function dateLabel(value) {
    const timestamp = expiry(value);
    if (!Number.isFinite(timestamp)) return '';
    const date = new Date(timestamp);
    const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    const today = new Date();
    if (date.toDateString() === today.toDateString()) return time;
    const yesterday = new Date(today.getTime() - 86400000);
    if (date.toDateString() === yesterday.toDateString()) return '昨天 ' + time;
    return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) + ' ' + time;
  }
  function canOperate(session = selected()) {
    const lease = state.lease;
    return Boolean(
      session &&
      (!isReadOnlyDiscovery(session) || hasOwnedNativeRun(session)) &&
      state.connected &&
      session.canControl === true &&
      !session.archived &&
      !session.conflict &&
      session.availability === 'online' &&
      lease?.sessionId === session.id &&
      lease.epoch === session.executorEpoch &&
      expiry(lease.expiresAt) > Date.now() &&
      session.controller?.clientId === state.client?.id,
    );
  }
  function readableError(error) {
    if (error.unknown) return '请求已发出，但没有收到明确回执。请刷新并核对结果；系统不会自动重发。';
    if (error.status === 401 || error.status === 403) return '访问或控制权限已失效，请刷新页面后重新确认。';
    if (error.status === 409) return '会话状态或控制权已变化，请刷新后重新确认。';
    const messages = {
      controlled_by_another_client: '其他设备正在控制此会话，请先在该设备释放。',
      input_control_required: '当前控制权已失效，请重新获取控制。',
      stale_executor_epoch: '执行器已变化，请刷新后重新获取控制。',
      native_session_conflict: '原生会话存在归属冲突，请先核对。',
      session_not_controllable: '此会话当前仅可查看，暂时不能控制。',
      executor_not_writable: '所选执行器当前不可写，请选择在线执行器。',
      project_not_writable: '此项目为只读，不能新建会话。',
      invalid_directory_name: '文件夹名称请使用字母、数字、点、下划线或连字符，并以字母或数字开头。',
      explicit_permission_mode_required: '请明确选择本次权限模式。',
      session_not_found: '没有找到此会话，请刷新全局目录。',
    };
    return messages[error.message] || error.message || '操作失败，请稍后重试。';
  }
  async function api(path, body, options = {}) {
    const mutating = body !== undefined;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    let response;
    try {
      response = await fetch(path, {
        method: mutating ? 'POST' : 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        ...(mutating
          ? {
              headers: { 'Content-Type': 'application/json', 'X-Control-CSRF': state.csrf },
              body: JSON.stringify(body),
            }
          : {}),
        ...options,
      });
    } catch {
      clearTimeout(timeout);
      throw Object.assign(new Error('无法连接 Faye，请检查网络。'), { unknown: mutating });
    }
    let data;
    try {
      data = await response.json();
    } catch {
      clearTimeout(timeout);
      throw Object.assign(new Error('Faye 返回了无法识别的响应，请刷新页面。'), {
        status: response.status,
        unknown: mutating && (response.ok || response.status >= 500),
      });
    }
    clearTimeout(timeout);
    if (!response.ok) {
      const message = typeof data.error === 'string' ? data.error : data.error?.message || data.message;
      throw Object.assign(
        new Error(typeof message === 'string' ? message.slice(0, 240) : 'Faye 未接受此操作。'),
        { status: response.status, unknown: mutating && response.status >= 500 },
      );
    }
    return data;
  }
  function setConnection(connected, label) {
    state.connected = connected;
    $('connection-dot').className = 'connection-dot ' + (connected ? 'online' : 'offline');
    $('header-connection').className = 'connection-dot ' + (connected ? 'online' : 'offline');
    $('header-connection').title = connected ? '已连接' : '连接中断，正在重连';
    text('connection-label', label || (connected ? '已连接' : '连接中断，正在重连'));
    renderControls();
    renderCreationButtons();
    renderClaimDialog();
  }
  function applySnapshot(snapshot) {
    if (!snapshot) return;
    for (const key of ['hosts', 'executors', 'projects', 'sessions']) {
      state.snapshot[key] = Array.isArray(snapshot[key]) ? snapshot[key] : [];
    }
    for (const session of state.snapshot.sessions) {
      noteState(session.id, session.state);
      if (Array.isArray(session.pendingApprovals))
        state.approvals.set(
          session.id,
          new Map(
            session.pendingApprovals.filter((item) => item.requestId).map((item) => [item.requestId, item]),
          ),
        );
    }
    const session = selected();
    if (state.lease) {
      const leasedSession = state.snapshot.sessions.find((item) => item.id === state.lease.sessionId);
      if (
        !leasedSession ||
        leasedSession.executorEpoch !== state.lease.epoch ||
        leasedSession.controller?.clientId !== state.client?.id
      ) {
        state.lease = null;
      } else if (leasedSession.controller.expiresAt)
        state.lease.expiresAt = leasedSession.controller.expiresAt;
    }
    renderDirectory();
    renderDiscovery();
    renderSession();
    renderCreationButtons();
    renderClaimDialog();
    if (session) updateMetadata(session);
    if (nativeNotificationTarget && !state.selectedId) {
      const matches = state.snapshot.sessions.filter(
        (item) =>
          item.provider === nativeNotificationTarget.provider &&
          (item.nativeSessionId === nativeNotificationTarget.id ||
            item.nativeThreadId === nativeNotificationTarget.id),
      );
      if (matches.length === 1) {
        nativeNotificationTarget = null;
        void selectSession(matches[0].id);
      }
    }
    if (restoreConversation && state.snapshot.sessions.length) {
      restoreConversation = false;
      let previous;
      try {
        previous = localStorage.getItem('personal-workbench:last-session');
      } catch {}
      const target =
        state.snapshot.sessions.find((item) => item.id === previous) ||
        [...state.snapshot.sessions].sort(
          (a, b) =>
            (expiry(b.lastActivity || b.updatedAt) || 0) - (expiry(a.lastActivity || a.updatedAt) || 0),
        )[0];
      void selectSession(target.id, 'replace');
    }
  }

  function renderDiscovery() {
    const executors = discoveryExecutors();
    const panel = $('discovery-panel');
    panel.hidden = !executors.length;
    const report = $('discovery-report');
    report.replaceChildren();
    if (!executors.length) return;
    const labels = {
      provider_history_missing: '历史目录不存在或无法读取',
      transcript_root_outside_home: '历史目录超出已配置范围，已跳过',
      transcript_root_not_directory: '历史来源不是文件夹',
      directory_scan_limit: '达到目录扫描上限',
      directory_outside_root: '目录超出扫描范围，已跳过',
      directory_unreadable: '部分目录无法读取',
      transcript_unreadable: '部分历史文件无法读取',
      transcript_read_rejected: '部分历史文件未通过读取检查',
      file_or_byte_limit: '达到文件数量或读取量上限',
      transcript_byte_limit: '较大历史文件仅读取部分内容',
      duplicate_native_id: '发现重复原生会话，已合并',
      duplicate_native_id_conflict: '重复原生会话存在冲突，需要核对',
      watch_unavailable: '自动监听不可用，可手动刷新',
      watch_error: '自动监听中断，可手动刷新',
      watch_root_rejected: '监听目录未通过范围检查，可核对配置后刷新',
      watch_history_missing: '历史目录尚不存在，创建后请刷新以开启监听',
    };
    let limited = false;
    let hasIssues = false;
    const count = (value) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
    for (const executor of executors) {
      const discovery = executor.discovery || {};
      const diagnostics = discovery.diagnostics || {};
      limited ||= diagnostics.truncated === true;
      const section = element('section', 'discovery-source');
      section.append(element('strong', '', hostFor(executor)?.name || executor.name || '本机历史'));
      const roots = discovery.roots || {};
      const list = element('dl', 'discovery-roots');
      for (const provider of ['claude', 'codex']) {
        const root = roots[provider];
        list.append(
          element('dt', '', providerName(provider)),
          element('dd', '', typeof root === 'string' && root ? root : '未启用'),
        );
      }
      section.append(list);
      section.append(
        element(
          'p',
          'discovery-limit',
          '仅读取 Claude 的 projects 与 Codex 的 sessions 子目录中的历史文件。',
        ),
      );
      section.append(
        element(
          'p',
          '',
          `已读取 ${count(diagnostics.filesRead)} 个文件 · ${(count(diagnostics.bytesRead) / 1048576).toFixed(1)} MB`,
        ),
      );
      if (discovery.limits)
        section.append(
          element(
            'p',
            'discovery-limit',
            `每次扫描上限：${count(discovery.limits.maxFiles)} 个文件 / ${(count(discovery.limits.maxTotalBytes) / 1048576).toFixed(0)} MB`,
          ),
        );
      if (diagnostics.truncated)
        section.append(element('p', 'discovery-warning', '本次结果有截断，目录及历史可能不完整。'));
      const skipped = [
        [diagnostics.badLines, '行未完整解析'],
        [diagnostics.oversizedLines, '行超过读取上限'],
        [diagnostics.skippedLinks, '个链接已跳过'],
      ]
        .filter(([value]) => count(value))
        .map(([value, label]) => `${count(value)} ${label}`);
      if (skipped.length) section.append(element('p', 'discovery-warning', skipped.join(' · ')));
      const issues = new Map();
      for (const item of [
        ...(Array.isArray(diagnostics.issues) ? diagnostics.issues : []),
        ...(Array.isArray(diagnostics.watchIssues) ? diagnostics.watchIssues : []),
      ]) {
        const provider = ['claude', 'codex'].includes(item?.provider)
          ? providerName(item.provider) + '：'
          : '';
        const message = provider + (labels[item?.code] || '部分历史未能读取，请检查扫描目录或手动刷新');
        issues.set(message, (issues.get(message) || 0) + 1);
      }
      if (issues.size) {
        hasIssues = true;
        const items = element('ul', 'discovery-issues');
        for (const [message, occurrences] of [...issues].slice(0, 12))
          items.append(element('li', '', message + (occurrences > 1 ? `（${occurrences} 次）` : '')));
        section.append(items);
      }
      report.append(section);
    }
    text(
      'discovery-summary',
      `本机历史 · 扫描范围与诊断${limited ? ' · 有截断' : hasIssues ? ' · 请查看' : ''}`,
    );
  }
  async function bootstrap(manual = false) {
    if (bootstrapPromise) return bootstrapPromise;
    bootstrapPromise = (async () => {
      try {
        const data = await api('/api/control/bootstrap');
        if (!data.client?.id || !data.csrf || !data.snapshot) throw new Error('Faye 初始化信息不完整。');
        if (state.client && state.client.id !== data.client.id) state.lease = null;
        state.client = data.client;
        state.csrf = data.csrf;
        state.loaded = true;
        applySnapshot(data.snapshot);
        notice('page-notice', '');
        if (manual) {
          const refreshed = await api('/api/control/refresh', {});
          applySnapshot(refreshed.snapshot);
          state.creationUnknown.project = false;
          state.creationUnknown.session = false;
          state.claimUnknown.clear();
          renderCreationButtons();
          renderControls();
          renderClaimDialog();
          if (selected()) await loadHistory({ manual: true });
          toast('目录已刷新');
        }
        if (!events) connectEvents();
      } catch (error) {
        notice('page-notice', readableError(error));
        setConnection(false, '暂时无法连接');
      } finally {
        bootstrapPromise = null;
      }
    })();
    return bootstrapPromise;
  }

  function renderDirectory() {
    const tree = $('directory-tree');
    const expanded = new Set(
      Array.from(tree.querySelectorAll('details[open]')).map((node) => node.dataset.key),
    );
    const firstRender = !tree.childElementCount;
    tree.replaceChildren();
    const query = $('directory-search').value.trim().toLocaleLowerCase();
    const { hosts, projects, sessions } = state.snapshot;
    text(
      'directory-summary',
      `${hosts.length} 台电脑 · ${projects.length} 个项目 · ${sessions.length} 个会话`,
    );
    for (const host of hosts) {
      const hostGroup = element('details', 'computer-group');
      hostGroup.dataset.key = 'host:' + host.id;
      const hostHeading = element('summary', 'computer-heading');
      hostHeading.append(
        element('span', 'computer-icon'),
        element('strong', '', host.name || host.id),
        element('span', 'computer-meta', host.platform || '电脑'),
        element(
          'span',
          'badge ' + (unavailable(host.availability) ? 'muted' : 'success'),
          host.availability === 'online' ? '在线' : host.availability === 'offline' ? '离线' : '状态未知',
        ),
      );
      hostGroup.append(hostHeading);
      let shownProjects = 0;
      const recency = (session) => expiry(session.lastActivity || session.updatedAt) || 0;
      const sessionsOf = (project) =>
        sessions
          .filter((session) => session.projectId === project.id && session.hostId === host.id)
          .sort((a, b) => recency(b) - recency(a));
      const latest = (project) => recency(sessionsOf(project)[0] || {});
      const hostProjects = projects
        .filter((item) => item.hostId === host.id)
        .sort((a, b) => latest(b) - latest(a));
      for (const project of hostProjects) {
        const projectSessions = sessionsOf(project);
        const projectMatches = [host.name, project.name, project.path].some((value) =>
          String(value || '')
            .toLocaleLowerCase()
            .includes(query),
        );
        const visible = projectMatches
          ? projectSessions
          : projectSessions.filter((session) =>
              [
                session.title,
                session.id,
                session.nativeSessionId,
                session.nativeThreadId,
                session.cwd,
                session.provider,
              ].some((value) =>
                String(value || '')
                  .toLocaleLowerCase()
                  .includes(query),
              ),
            );
        if (query && !projectMatches && !visible.length) continue;
        shownProjects++;
        const projectGroup = element('details', 'project-group');
        projectGroup.dataset.key = 'project:' + project.id;
        const heading = element('summary', 'project-heading');
        heading.append(
          element('span', 'project-icon'),
          element('span', 'project-name', project.name || project.id),
          element('small', 'project-count', String(projectSessions.length)),
        );
        heading.title = project.path || '';
        projectGroup.append(heading);
        const list = element('div', 'project-sessions');
        if (!visible.length)
          list.append(element('p', 'empty-directory', query ? '没有匹配的会话' : '还没有会话'));
        for (const session of visible) {
          const button = element(
            'button',
            'session-item' + (session.id === state.selectedId ? ' active' : ''),
          );
          button.type = 'button';
          button.setAttribute('aria-current', session.id === state.selectedId ? 'true' : 'false');
          button.title = session.id;
          button.append(
            element('span', 'session-name', session.title || '未命名会话'),
            element(
              'span',
              'session-subtitle',
              `${providerName(session.provider)} · ${dateLabel(session.lastActivity || session.updatedAt)}`,
            ),
            element('span', 'session-state', session.archived ? '已归档' : statusName(session)),
          );
          button.querySelector('.session-state').dataset.state = session.archived ? 'archived' : session.state || '';
          button.addEventListener('click', () => selectSession(session.id));
          list.append(button);
        }
        projectGroup.append(list);
        projectGroup.open =
          firstRender ||
          Boolean(query) ||
          visible.some((session) => session.id === state.selectedId) ||
          expanded.has(projectGroup.dataset.key);
        hostGroup.append(projectGroup);
      }
      if (query && !shownProjects) continue;
      if (!shownProjects)
        hostGroup.append(
          element(
            'p',
            'empty-directory',
            discoveryOnly() ? '尚未发现已有会话，可查看扫描范围与诊断后刷新。' : '这台电脑还没有项目',
          ),
        );
      hostGroup.open =
        firstRender ||
        Boolean(query) ||
        projects.some((project) => project.hostId === host.id && project.id === selected()?.projectId) ||
        expanded.has(hostGroup.dataset.key);
      tree.append(hostGroup);
    }
    $('directory-empty').hidden = Boolean(tree.childElementCount);
  }
  function setMobileView(view) {
    document.body.dataset.mobileView = view;
    $('directory-tab').setAttribute('aria-pressed', String(view === 'directory'));
    $('conversation-tab').setAttribute('aria-pressed', String(view === 'conversation'));
  }
  async function selectSession(id, writeUrl = true) {
    if (id === state.selectedId && selected()) {
      setMobileView('conversation');
      return;
    }
    if (state.selectedId) state.drafts.set(state.selectedId, $('message-input').value);
    clearTimeout(historyTimer);
    $('attach-dialog').close();
    state.claimTarget = null;
    void releaseControl(true);
    state.selectedId = id;
    rememberSession(id);
    expandedActivity.clear();
    state.messages = [];
    state.nextOffset = null;
    state.stream = '';
    state.historyError = '';
    state.historyTruncated = false;
    state.historyLoading = false;
    state.historyVersion++;
    $('message-input').value = state.drafts.get(id) || '';
    if (writeUrl) {
      const url = new URL(location.href);
      url.searchParams.delete('native');
      url.searchParams.delete('provider');
      if (id) url.searchParams.set('session', id);
      else url.searchParams.delete('session');
      history[writeUrl === 'replace' ? 'replaceState' : 'pushState']({}, '', url);
    }
    resetPermissions();
    renderDirectory();
    renderSession();
    renderMessages();
    renderApprovals();
    notice('operation-notice', state.uncertain.get(id) || '');
    autoSize();
    renderAttachments();
    setMobileView('conversation');
    if (selected()) {
      await loadHistory();
      await maybeAutoControl();
    }
  }
  function updateMetadata(session) {
    const rows = [
      ['全局会话 ID', session.id],
      ['提供方', providerName(session.provider)],
      ['原生会话 ID', session.nativeSessionId],
      ['原生线程 ID', session.nativeThreadId],
      ['本地会话 ID', session.localSessionId],
      ['执行器', executorFor(session)?.name || session.executorId],
      ['工作目录', session.cwd || projectFor(session)?.path],
      ['状态', statusName(session)],
      ['原始状态', session.rawStatus],
      [
        '历史记录',
        `${state.messages.length} 条已加载${state.nextOffset !== null ? '，还有更多' : ''}${state.historyTruncated || session.discovery?.historyTruncated ? '，来源有截断' : ''}`,
      ],
      [
        '控制端',
        session.controller
          ? `${session.controller.label || session.controller.clientId}${session.controller.clientId === state.client?.id ? '（此设备）' : ''}`
          : isReadOnlyDiscovery(session) && !hasOwnedNativeRun(session)
            ? '仅发现历史，未接入控制'
            : '无人控制',
      ],
      ['最近更新', dateLabel(session.updatedAt)],
    ];
    if (isDiscovered(session))
      rows.push(
        ['历史来源', session.discovery?.sourceFile],
        ['接入状态', session.execution?.attached ? '已接入 Faye' : '未接入 · 仅查看历史'],
      );
    const grid = $('session-metadata');
    grid.replaceChildren();
    for (const [label, value] of rows) {
      grid.append(element('dt', '', label), element('dd', '', value || '—'));
    }
  }
  function renderSession() {
    const session = selected();
    $('welcome').hidden = Boolean(session);
    $('session-view').hidden = !session;
    $('conversation-tab').hidden = !session;
    if (!session) {
      renderControls();
      return;
    }
    text(
      'session-breadcrumb',
      `${hostFor(session)?.name || session.hostId} / ${projectFor(session)?.name || session.projectId}`,
    );
    text('session-title', session.title || '未命名会话');
    text('conversation-tab', `回到当前对话：${session.title || '未命名会话'}`);
    $('session-status').dataset.state = session.state || '';
    document.title = `${session.title || '会话'} · Faye`;
    text('session-provider', providerName(session.provider));
    text('session-status', statusName(session));
    $('session-status').className =
      'badge ' +
      (session.state === 'running'
        ? 'success'
        : ['failed', 'needs-reconcile'].includes(session.state)
          ? 'danger'
          : session.state === 'waiting-for-approval'
            ? 'warning'
            : 'muted');
    const link = $('legacy-link');
    link.hidden = true;
    link.removeAttribute('href');
    if (session.legacyUrl) {
      try {
        const url = new URL(session.legacyUrl, location.origin);
        if (['http:', 'https:'].includes(url.protocol)) {
          link.href = url.href;
          link.hidden = false;
        }
      } catch {
        /* No unsafe or malformed navigation. */
      }
    }
    if ($('permission-mode').dataset.signature !== permissionKey(session)) resetPermissions();
    updateMetadata(session);
    renderControls();
    renderApprovals();
  }
  function resetPermissions() {
    const session = selected();
    const select = $('permission-mode');
    select.replaceChildren();
    select.dataset.signature = permissionKey(session);
    const nativeCodex = isDiscovered(session) && session?.provider === 'codex';
    const labels = {
      default: nativeCodex ? '默认：只读，按需审批' : '默认：操作按需审批',
      plan: nativeCodex ? '计划：只读，不升级权限' : '计划模式',
      acceptEdits: nativeCodex ? '编辑：项目写入，按需审批' : '编辑模式：允许修改项目文件',
      auto: '⚠ 全自动：所有操作自动批准',
    };
    const options = permissionModes(session).map((mode) => [mode, labels[mode]]);
    if (session?.provider === 'codex' && !nativeCodex) options.unshift(['', '请选择本次权限']);
    for (const [value, label] of options) {
      const option = element('option', '', label);
      option.value = value;
      select.append(option);
    }
    // Keep the owner's last explicit choice for this session instead of resetting after every send.
    const remembered = storedPermission(session?.id);
    if (remembered && permissionModes(session).includes(remembered)) select.value = remembered;
  }
  function isSteering(session = selected()) {
    return Boolean(
      session?.capabilities?.steer === true &&
      runningStates.has(session.state) &&
      (!isDiscovered(session) || hasOwnedNativeRun(session)),
    );
  }
  function isWritable(session = selected()) {
    return Boolean(
      session?.canControl === true &&
      (!isReadOnlyDiscovery(session) || hasOwnedNativeRun(session)) &&
      !session.conflict &&
      !session.archived &&
      session.availability === 'online',
    );
  }
  function otherControllerOf(session = selected()) {
    return Boolean(
      session?.controller &&
      session.controller.clientId !== state.client?.id &&
      expiry(session.controller.expiresAt) > Date.now(),
    );
  }
  // A free, writable session can be controlled on demand, so the owner does not
  // have to tap "获取控制" before every message.
  function canAutoControl(session = selected()) {
    return Boolean(
      session &&
      isWritable(session) &&
      !otherControllerOf(session) &&
      state.connected &&
      !state.manualRelease.has(session.id),
    );
  }
  async function maybeAutoControl() {
    const session = selected();
    if (
      !session ||
      canOperate(session) ||
      !canAutoControl(session) ||
      !pageActive ||
      document.visibilityState !== 'visible' ||
      state.busy
    )
      return false;
    return acquireControl(true);
  }
  function autoSize() {
    const input = $('message-input');
    input.style.height = 'auto';
    const limit = Math.round((window.visualViewport?.height || innerHeight) * 0.4);
    input.style.height = Math.min(input.scrollHeight + 2, Math.max(120, limit)) + 'px';
  }
  function renderRunStatus() {
    const session = selected();
    const bar = $('run-status');
    if (!session) {
      bar.hidden = true;
      return;
    }
    const id = session.id;
    const name = providerName(session.provider);
    const pending = state.pending.get(id);
    const started = state.runStarted.get(id);
    const finished = state.finished.get(id);
    const recent = finished && Date.now() - finished.at < 8000;
    let tone = 'active';
    let label = '';
    let timer = false;
    if (state.uncertain.has(id))
      [tone, label] = [
        'warning',
        state.reconciling.has(id) ? '没有收到回执，正在自动核对…' : '回执未知：请刷新核对，系统不会自动重发',
      ];
    else if (pending?.status === 'sending') label = '正在发送到电脑…';
    else if (!state.connected && (runningStates.has(session.state) || pending))
      [tone, label] = ['warning', '连接中断，正在重连；电脑上的任务会继续执行'];
    else if (session.state === 'waiting-for-approval') [tone, label] = ['warning', `${name} 在等你审批 ↓`];
    else if (['starting', 'awaiting-receipt'].includes(session.state))
      [label, timer] = [`已送达，${name} 正在启动…`, true];
    else if (runningStates.has(session.state))
      [label, timer] = [state.stream ? `${name} 正在回复…` : `${name} 正在处理…`, true];
    else if (pending?.status === 'submitted') [label, timer] = [`已送达，等待 ${name} 开始…`, true];
    else if (session.state === 'failed' && (recent || !finished))
      [tone, label] = ['danger', '本轮执行失败，查看上方错误后可重新发送'];
    else if (session.state === 'needs-reconcile') [tone, label] = ['danger', '本轮结果需要核对，请刷新历史确认'];
    else if (recent && session.state === 'interrupted') [tone, label] = ['muted', '已停止本轮'];
    else if (recent && session.state === 'completed')
      [tone, label] = ['done', finished.took ? `本轮完成 · 用时 ${duration(finished.took)}` : '本轮完成'];
    bar.hidden = !label;
    bar.dataset.tone = tone;
    text('run-status-text', label);
    text('run-status-time', timer && started ? duration(Date.now() - started) : '');
  }
  function renderControls() {
    const session = selected();
    const discovered = isReadOnlyDiscovery(session);
    const ownedRun = hasOwnedNativeRun(session);
    const owned = canOperate(session);
    const writable = isWritable(session);
    const otherController = otherControllerOf(session);
    const ready = owned || canAutoControl(session);
    const uncertain = state.uncertain.has(session?.id);
    const mode = $('permission-mode').value;
    let title = '当前仅浏览';
    let description = '获取控制后，可发送消息、停止当前轮次或处理审批。';
    if (discovered) {
      title = '本机历史 · 只读';
      description = '这里只发现本机历史，运行状态未知，不能在此续聊。请在原 Claude / Codex 工具中继续。';
      if (session.execution?.enabled) {
        title = '电脑上的历史会话';
        description = canAttach(session)
          ? '接入后就能在这里继续聊。'
          : '此会话暂时无法接入，请核对原入口的任务状态和工作目录后刷新。';
        if (session.execution.reason === 'pc_used') {
          title = '你在电脑上用过这个会话';
          description = '现在由电脑端继续。电脑上这一轮结束后，点「接回手机」即可在这里接着聊。';
        } else if (session.execution.reason === 'source_changed') {
          title = '原生记录已变化';
          description = '请先核对原入口中的会话，确认任务已停止，再重新接入续聊。';
        }
      }
      if (session.discovery?.conflict || session.conflict)
        description = '历史来源存在会话归属冲突，请核对原生会话 ID 与来源文件；此处仅可查看。';
      else if (ownedRun) {
        title = '会话需核对 · Faye 轮次仍在执行';
        description = '获取控制后可停止 Faye 启动的轮次。核对原生记录并重新接入后，才能发送新消息。';
      }
    } else if (session && !writable) {
      title = session.conflict
        ? '会话状态需要核对'
        : session.availability !== 'online'
          ? '执行器未在线'
          : session.archived
            ? '已归档 · 只读'
            : '外部管理 · 只读';
      description = session.conflict
        ? '当前会话存在状态冲突，暂时不能获取控制。'
        : session.availability !== 'online'
          ? '恢复这台电脑的执行器连接后，才能获取控制。'
          : '此会话由原执行器管理，可查看历史；需要操作时请打开原入口。';
    } else if (!state.connected) {
      title = '连接未就绪';
      description = '恢复连接并确认会话状态后才能操作。';
    } else if (owned) {
      title = '此设备控制中';
      description = `控制端：${state.client?.label || '当前设备'}。控制租约会自动续期，离开会话后释放。`;
    } else if (ready) {
      title = '可直接发送';
      description = '发送时会自动获取此会话的控制。';
    } else if (otherController) {
      title = '其他设备正在控制';
      description = `${session.controller.label || '另一个控制端'} 持有控制权，请先在该设备释放。`;
    } else if (session?.controller?.clientId === state.client?.id)
      description = '此设备的控制信息需要重新确认，请主动获取控制。';
    text('control-title', title);
    text('control-description', description);
    $('control-notice').className =
      'control-notice ' +
      (owned ? 'owned' : ready ? 'ready' : !writable || otherController ? 'blocked' : '');
    $('acquire-control').hidden = owned || (discovered && !ownedRun);
    $('attach-session').hidden = !canAttach(session);
    text(
      'attach-session',
      state.claiming ? '正在接回…' : session?.execution?.reason === 'pc_used' ? '接回手机' : '在 Faye 里继续',
    );
    $('attach-session').disabled = !state.connected || state.busy || state.claiming;
    $('composer').hidden = discovered && !ownedRun;
    $('release-control').hidden = !state.lease || state.lease.sessionId !== session?.id;
    $('acquire-control').disabled = !writable || !state.connected || Boolean(otherController) || state.busy;
    $('release-control').disabled = state.busy;
    $('message-input').disabled = !ready || discovered;
    $('message-input').placeholder = isSteering(session)
      ? '任务进行中，可插入补充说明…'
      : ready
        ? '输入消息，继续当前会话…'
        : '获取控制后，在这里继续对话…';
    $('permission-mode').disabled = !ready || state.busy || discovered;
    $('permission-mode').dataset.auto = $('permission-mode').value === 'auto' ? session?.provider || 'auto' : '';
    const imagesSupported = session?.capabilities?.images === true && !discovered;
    $('attach-image').hidden = !imagesSupported;
    $('attach-image').disabled = !ready || attachmentsFor().length >= 4;
    const running = runningStates.has(session?.state);
    // While a Faye-started turn runs, the send button adds the message to that turn.
    const steering = isSteering(session);
    $('send-message').disabled = steering
      ? !owned || state.busy || uncertain || !$('message-input').value.trim() || attachmentsFor().length > 0
      : !ready ||
      discovered ||
      state.busy ||
      running ||
      (isDiscovered(session) && ownedRun) ||
      uncertain ||
      (!$('message-input').value.trim() && !attachmentsFor().length) ||
      !permissionModes(session).includes(mode);
    $('interrupt').disabled =
      !owned || state.busy || !running || uncertain || (isDiscovered(session) && !ownedRun);
    $('interrupt').hidden = !running;
    $('send-message').hidden = running && !$('interrupt').disabled && !steering;
    text(
      'send-message',
      steering ? (state.busy ? '插入中…' : '插入') : state.busy && state.pending.get(session?.id)?.status === 'sending' ? '发送中…' : '发送',
    );
    text('interrupt', isDiscovered(session) ? '停止 Faye 轮次' : '停止当前轮次');
    text(
      'permission-description',
      mode === 'auto'
        ? session?.provider === 'codex'
          ? 'Codex 完整权限、不再审批：命令、改文件（包括项目外）、联网都会直接执行。只在你信任这次任务时使用。'
          : 'Claude 没有沙箱：命令、改文件（包括项目外）、联网都会自动执行。只在你信任这次任务时使用。'
        : isDiscovered(session) && session?.provider === 'codex'
        ? {
            default: '只读执行；需要额外权限时，先请求审批。',
            plan: '只读分析与规划，不升级权限。',
            acceptEdits: '允许写入项目文件；额外操作仍按需审批。',
          }[mode] || '请选择本次权限模式。'
        : session?.provider === 'codex'
          ? 'Codex 发送前需明确选择编辑模式。'
          : '每轮默认按需审批；仅本次使用所选权限。',
    );
    text(
      'composer-hint',
      uncertain
        ? '回执未知，请先刷新历史核对'
        : running
          ? '本轮正在进行，可停止或等待完成'
          : 'Enter 换行 · Ctrl / ⌘ + Enter 发送',
    );
    renderRunStatus();
    syncOperationPanel();
  }

  function appendInline(parent, value) {
    // Render a small Markdown subset using DOM text nodes, never transcript HTML.
    const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^\s)]+\))/g;
    let offset = 0;
    for (const match of value.matchAll(pattern)) {
      parent.append(document.createTextNode(value.slice(offset, match.index)));
      const token = match[0];
      if (token.startsWith('`')) parent.append(element('code', '', token.slice(1, -1)));
      else if (token.startsWith('**')) parent.append(element('strong', '', token.slice(2, -2)));
      else {
        const [, label, destination] = token.match(/^\[([^\]]+)\]\((.+)\)$/);
        let safe = false;
        try {
          safe = ['http:', 'https:'].includes(new URL(destination, location.origin).protocol);
        } catch {}
        if (safe) {
          const link = element('a', '', label);
          link.href = destination;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          parent.append(link);
        } else parent.append(document.createTextNode(label));
      }
      offset = match.index + token.length;
    }
    parent.append(document.createTextNode(value.slice(offset)));
  }
  const expandedBlocks = new Set();
  async function copyText(value, button) {
    let ok = false;
    try {
      await navigator.clipboard.writeText(value);
      ok = true;
    } catch {
      const area = element('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      try {
        ok = document.execCommand('copy');
      } catch {}
      area.remove();
    }
    if (!button) return toast(ok ? '已复制' : '复制失败，可长按文字手动复制');
    const label = button.textContent;
    button.textContent = ok ? '已复制' : '复制失败';
    setTimeout(() => (button.textContent = label), 1500);
  }
  // Code blocks get a language tag, a copy button, and fold when long.
  function codeBlock(value, lang, key) {
    const wrap = element('div', 'code-block');
    const bar = element('div', 'code-bar');
    const copy = element('button', 'code-copy', '复制');
    copy.type = 'button';
    copy.addEventListener('click', () => copyText(value, copy));
    bar.append(element('span', 'code-lang', lang || 'code'), copy);
    const pre = element('pre');
    pre.append(element('code', '', value));
    wrap.append(bar, pre);
    const lines = value.split('\n').length;
    if (lines > 14) {
      const more = element('button', 'code-more');
      more.type = 'button';
      const sync = () => {
        const open = expandedBlocks.has(key);
        wrap.classList.toggle('collapsed', !open);
        more.textContent = open ? '收起' : `展开全部 ${lines} 行`;
      };
      more.addEventListener('click', () => {
        if (expandedBlocks.has(key)) expandedBlocks.delete(key);
        else expandedBlocks.add(key);
        sync();
      });
      sync();
      wrap.append(more);
    }
    return wrap;
  }
  function isTableDivider(line) {
    if (typeof line !== 'string' || !line.includes('-')) return false;
    const cells = tableCells(line);
    return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
  }
  function tableCells(line) {
    let text = String(line).trim();
    if (text.startsWith('|')) text = text.slice(1);
    if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
    const cells = [];
    let current = '';
    let code = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\\' && text[i + 1] === '|') {
        current += '|';
        i++;
      } else if (ch === '`') {
        code = !code;
        current += ch;
      } else if (ch === '|' && !code) {
        cells.push(current.trim());
        current = '';
      } else current += ch;
    }
    cells.push(current.trim());
    return cells;
  }
  function appendMessageBody(parent, value, key = '') {
    let blocks = 0;
    const lines = String(value || '')
      .replace(/\r\n/g, '\n')
      .split('\n');
    let paragraph = [],
      list = null;
    const flush = () => {
      if (paragraph.length) {
        const p = element('p');
        appendInline(p, paragraph.join('\n'));
        parent.append(p);
        paragraph = [];
      }
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        flush();
        list = null;
        const lang = line
          .replace(/^\s*```/, '')
          .trim()
          .slice(0, 24);
        const code = [];
        while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
        parent.append(codeBlock(code.join('\n'), lang, `${key}#${blocks++}`));
      } else if (!line.trim()) {
        flush();
        list = null;
      } else if (/^\s*\|?.*\|.*$/.test(line) && isTableDivider(lines[i + 1])) {
        // GitHub-style table: header row, divider row, then body rows.
        flush();
        list = null;
        const header = tableCells(line);
        const align = tableCells(lines[i + 1]).map((cell) =>
          /^:-+:$/.test(cell) ? 'center' : /^-+:$/.test(cell) ? 'right' : '',
        );
        i++;
        const rows = [];
        while (i + 1 < lines.length && /\|/.test(lines[i + 1]) && lines[i + 1].trim()) rows.push(tableCells(lines[++i]));
        const scroller = element('div', 'table-scroll');
        const table = element('table');
        const head = element('thead');
        const headRow = element('tr');
        header.forEach((cell, index) => {
          const th = element('th');
          if (align[index]) th.style.textAlign = align[index];
          appendInline(th, cell);
          headRow.append(th);
        });
        head.append(headRow);
        const bodyRows = element('tbody');
        for (const row of rows) {
          const tr = element('tr');
          header.forEach((_, index) => {
            const td = element('td');
            if (align[index]) td.style.textAlign = align[index];
            appendInline(td, row[index] ?? '');
            tr.append(td);
          });
          bodyRows.append(tr);
        }
        table.append(head, bodyRows);
        scroller.append(table);
        parent.append(scroller);
      } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flush();
        list = null;
        parent.append(element('hr'));
      } else if (/^#{1,6}\s+/.test(line)) {
        flush();
        list = null;
        const level = line.match(/^(#{1,6})/)[1].length;
        const heading = element(level <= 1 ? 'h2' : level === 2 ? 'h3' : 'h4');
        appendInline(heading, line.replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, ''));
        parent.append(heading);
      } else if (/^\s*([-*+]\s+|\d+[.)]\s+)/.test(line)) {
        flush();
        const ordered = /^\s*\d/.test(line);
        if (!list || list.tagName !== (ordered ? 'OL' : 'UL')) {
          list = element(ordered ? 'ol' : 'ul');
          if (ordered) list.start = Number(line.match(/^\s*(\d+)/)[1]);
          parent.append(list);
        }
        const item = element('li');
        appendInline(item, line.replace(/^\s*([-*+]\s+|\d+[.)]\s+)/, ''));
        list.append(item);
      } else if (/^>\s?/.test(line)) {
        flush();
        list = null;
        const quote = element('blockquote');
        appendInline(quote, line.replace(/^>\s?/, ''));
        parent.append(quote);
      } else {
        list = null;
        paragraph.push(line);
      }
    }
    flush();
  }
  function messageCard(message, { latest = false } = {}) {
    const role = ['user', 'assistant', 'error'].includes(message.role) ? message.role : 'system';
    const card = element('article', 'message ' + role);
    card.dataset.messageId = message.id;
    card.dataset.role = role;
    const label = element('div', 'message-label');
    label.append(
      element(
        'span',
        '',
        role === 'user'
          ? '你'
          : role === 'assistant'
            ? providerName(selected()?.provider)
            : role === 'error'
              ? '错误'
              : message.role === 'terminal'
                ? '终端'
                : message.role === 'tool'
                  ? '工具'
                  : '会话记录',
      ),
    );
    label.append(element('time', 'message-meta', dateLabel(message.timestamp)));
    if (role === 'assistant' && message.id !== 'pending') {
      const copy = element('button', 'message-copy', '复制');
      copy.type = 'button';
      copy.addEventListener('click', () => copyText(String(message.text || ''), copy));
      label.append(copy);
    }
    card.append(label);
    const body = element('div', 'message-body');
    let content = message.text;
    if (role === 'user') {
      const reply = String(content || '').match(
        /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/,
      );
      if (reply) {
        try {
          const answers = JSON.parse(reply[1]);
          if (
            Array.isArray(answers) &&
            answers.length &&
            answers.every((item) => typeof item?.question === 'string' && typeof item.answer === 'string')
          ) {
            content = answers
              .map(
                (item) =>
                  item.question
                    .split('\n')
                    .map((line) => '> ' + line)
                    .join('\n') +
                  '\n\n' +
                  item.answer,
              )
              .join('\n\n');
          }
        } catch {
          /* Preserve unrecognized user content verbatim. */
        }
      }
    }
    if (['user', 'assistant', 'error'].includes(role)) appendMessageBody(body, content, message.id);
    else {
      const pre = element('pre');
      pre.append(element('code', '', message.text || ''));
      body.append(pre);
    }
    card.append(body);
    // Older long replies fold so the phone does not scroll forever; the latest stays open.
    const key = 'message:' + message.id;
    if (role === 'assistant' && !latest && String(content || '').length > 1200) {
      const more = element('button', 'message-more');
      more.type = 'button';
      const sync = () => {
        const open = expandedBlocks.has(key);
        card.classList.toggle('folded', !open);
        more.textContent = open ? '收起' : '展开全文';
      };
      more.addEventListener('click', () => {
        if (expandedBlocks.has(key)) expandedBlocks.delete(key);
        else expandedBlocks.add(key);
        sync();
      });
      sync();
      card.append(more);
    }
    return card;
  }
  function activityGroup(messages) {
    const key = messages[0].id;
    const details = element('details', 'activity-group');
    details.dataset.messageId = key;
    details.append(element('summary', '', `执行过程 · ${messages.length} 条记录`));
    const content = element('div', 'activity-content');
    details.append(content);
    const populate = () => {
      if (!content.childElementCount) for (const message of messages) content.append(messageCard(message));
    };
    if (expandedActivity.has(key)) {
      details.open = true;
      populate();
    }
    details.addEventListener('toggle', () => {
      if (details.open) {
        expandedActivity.add(key);
        populate();
      } else expandedActivity.delete(key);
    });
    return details;
  }
  function nearBottom() {
    const list = $('message-list');
    return list.scrollHeight - list.scrollTop - list.clientHeight < 100;
  }
  function scrollLatest() {
    const list = $('message-list');
    list.scrollTop = list.scrollHeight;
    $('jump-latest').hidden = true;
  }
  function scrollLatestTurn() {
    const list = $('message-list');
    const users = list.querySelectorAll('article[data-role="user"]');
    const latest = users[users.length - 1];
    if (!latest) return scrollLatest();
    list.scrollTop += latest.getBoundingClientRect().top - list.getBoundingClientRect().top - 16;
    $('jump-latest').hidden = nearBottom();
  }
  function renderMessages(forceBottom = false, preserveOlderAnchor = false) {
    const list = $('message-list');
    const stayAtBottom = forceBottom || nearBottom();
    const scrollTop = list.scrollTop;
    const beforeHeight = list.scrollHeight;
    const anchor = [...list.children].find(
      (node) =>
        node.dataset.messageId && node.getBoundingClientRect().bottom > list.getBoundingClientRect().top,
    );
    const anchorId = anchor?.dataset.messageId;
    const anchorTop = anchor?.getBoundingClientRect().top;
    list.replaceChildren();
    if (state.nextOffset !== null && state.messages.length) {
      const older = element('button', 'load-older ghost', state.historyLoading ? '正在读取…' : '查看更早的对话');
      older.type = 'button';
      older.disabled = state.historyLoading;
      older.addEventListener('click', () => loadHistory({ more: true }));
      list.append(older);
    }
    const pending = state.pending.get(state.selectedId);
    if (!state.messages.length && !state.stream && !pending)
      list.append(
        element(
          'p',
          'empty-directory',
          state.historyError ||
            (state.historyLoading
              ? '正在读取历史…'
              : isDiscovered()
                ? '当前来源中没有可显示的历史消息。可检查扫描范围或在原工具中查看。'
                : '还没有消息。获取控制后即可开始对话。'),
        ),
      );
    let activity = [];
    const flushActivity = () => {
      if (activity.length) list.append(activityGroup(activity));
      activity = [];
    };
    const lastAssistant = [...state.messages].reverse().find((message) => message.role === 'assistant')?.id;
    for (const message of state.messages) {
      if (['tool', 'terminal', 'system'].includes(message.role)) activity.push(message);
      else {
        flushActivity();
        list.append(messageCard(message, { latest: message.id === lastAssistant }));
      }
    }
    flushActivity();
    if (pending) {
      const card = messageCard({ id: 'pending', role: 'user', text: pending.text, timestamp: pending.at });
      card.classList.add('pending', 'pending-' + pending.status);
      if (pending.previews?.length) {
        const strip = element('div', 'message-images');
        for (const src of pending.previews) {
          const img = element('img');
          img.src = src;
          img.alt = '已发送的图片';
          strip.append(img);
        }
        card.querySelector('.message-body').before(strip);
      }
      card.querySelector('.message-label').append(
        element(
          'span',
          'pending-label',
          {
            sending: '发送中…',
            submitted: '已送达',
            unknown: '回执未知',
          }[pending.status] || '',
        ),
      );
      list.append(card);
    }
    if (state.stream) {
      const card = element('article', 'message assistant');
      card.append(element('div', 'message-label', `${providerName(selected()?.provider)} · 实时输出`));
      const body = element('div', 'message-body');
      appendMessageBody(body, state.stream);
      card.append(body);
      list.append(card);
    }
    const session = selected();
    if (
      session &&
      !state.stream &&
      (runningStates.has(session.state) || pending?.status === 'submitted') &&
      session.state !== 'waiting-for-approval'
    ) {
      const typing = element('div', 'typing-indicator');
      typing.setAttribute('aria-hidden', 'true');
      typing.append(element('i'), element('i'), element('i'));
      list.append(typing);
    }
    if (forceBottom) requestAnimationFrame(scrollLatestTurn);
    else if (stayAtBottom && !preserveOlderAnchor) requestAnimationFrame(scrollLatest);
    else {
      const replacement = [...list.children].find((node) => node.dataset.messageId === anchorId);
      list.scrollTop =
        replacement && anchorTop !== undefined
          ? Math.max(0, scrollTop + replacement.getBoundingClientRect().top - anchorTop)
          : Math.max(0, scrollTop + (preserveOlderAnchor ? list.scrollHeight - beforeHeight : 0));
      $('jump-latest').hidden = false;
    }
    text('history-summary', state.historyError || (state.historyLoading ? '正在读取对话…' : '对话记录'));
    notice(
      'history-notice',
      state.historyTruncated || selected()?.discovery?.historyTruncated
        ? '历史文件超过读取上限，仅显示近期可读取内容；更早记录请在原工具中查看。'
        : '',
    );
    $('load-more').hidden = state.nextOffset === null;
    $('load-more').disabled = state.historyLoading;
    $('refresh-history').disabled = state.historyLoading;
    if (selected()) updateMetadata(selected());
  }
  async function loadHistory({ more = false, manual = false, clearStream = false } = {}) {
    const id = state.selectedId;
    if (!selected() || (more && (state.nextOffset === null || state.historyLoading))) return;
    const version = ++state.historyVersion;
    const offset = more ? state.nextOffset : 0;
    const forceBottom = !more && !state.messages.length;
    state.historyLoading = true;
    state.historyError = '';
    renderMessages();
    try {
      let data = await api(
        `/api/control/sessions/${encodeURIComponent(id)}/history?offset=${offset}&limit=100`,
      );
      if (id !== state.selectedId || version !== state.historyVersion) return;
      if (!Array.isArray(data.messages)) throw new Error('历史记录响应不完整。');
      // A tool-heavy turn can fill the first page. Include the preceding question
      // when available, with a bounded number of additional reads.
      for (
        let pages = 0;
        forceBottom &&
        pages < 3 &&
        data.nextOffset != null &&
        !data.messages.some((message) => message.role === 'user');
        pages++
      ) {
        const earlier = await api(
          `/api/control/sessions/${encodeURIComponent(id)}/history?offset=${data.nextOffset}&limit=100`,
        );
        if (id !== state.selectedId || version !== state.historyVersion) return;
        if (!Array.isArray(earlier.messages)) throw new Error('历史记录响应不完整。');
        data = {
          ...earlier,
          messages: [...earlier.messages, ...data.messages],
          truncated: data.truncated || earlier.truncated,
        };
      }
      rememberSession(id);
      state.historyTruncated = data.truncated === true;
      const combined = new Map(state.messages.map((message) => [message.id, message]));
      for (const message of data.messages) combined.set(message.id, message);
      state.messages = [...combined.values()].sort(
        (a, b) => (expiry(a.timestamp) || 0) - (expiry(b.timestamp) || 0),
      );
      if (more || !state.messages.length || state.nextOffset === null)
        state.nextOffset = data.nextOffset ?? null;
      else state.nextOffset = Math.max(state.nextOffset, data.nextOffset ?? 0) || null;
      if (clearStream) state.stream = '';
      const pending = state.pending.get(id);
      const delivered =
        pending &&
        state.messages.some(
          (message) =>
            message.role === 'user' &&
            normalizedText(message.text) === normalizedText(pending.text) &&
            (expiry(message.timestamp) || Infinity) >= pending.at - 120000,
        );
      if (delivered) {
        state.pending.delete(id);
        if (state.uncertain.has(id)) {
          state.uncertain.delete(id);
          notice('operation-notice', '');
          toast('已核对：这条消息已送达电脑');
        }
      } else if (clearStream && pending?.status === 'submitted') state.pending.delete(id);
      if (manual) {
        const wasUncertain = state.uncertain.delete(id);
        if (wasUncertain && pending?.status === 'unknown')
          notice(
            'operation-notice',
            '刷新后仍未在历史中看到这条消息。确认电脑上没有执行后，可以重新编辑再发送；系统不会自动重发。',
          );
        else if (wasUncertain)
          notice('operation-notice', '历史已刷新。请核对上一请求的结果；系统不会自动重发。');
        else if (!delivered) {
          notice('operation-notice', '');
          toast(isDiscovered() ? '已重新读取本机历史' : '历史已刷新');
        }
      }
    } catch (error) {
      if (id === state.selectedId && version === state.historyVersion)
        state.historyError = readableError(error);
    } finally {
      if (id === state.selectedId && version === state.historyVersion) {
        state.historyLoading = false;
        renderMessages(forceBottom, more);
        renderControls();
      }
    }
  }
  function scheduleHistory(clearStream = false) {
    clearTimeout(historyTimer);
    const id = state.selectedId;
    historyTimer = setTimeout(() => {
      if (id === state.selectedId) void loadHistory({ clearStream });
    }, 180);
  }
  function renderApprovals() {
    const list = $('approval-list');
    list.replaceChildren();
    const session = selected();
    if (
      !session ||
      isReadOnlyDiscovery(session) ||
      !(session.capabilities?.approvals === true || (!isDiscovered(session) && session.provider === 'claude'))
    )
      return;
    for (const [id, approval] of approvalsFor()) {
      const card = element('article', 'approval-card');
      card.append(
        element('strong', '', `${providerName(session.provider)} 等待你的审批`),
        element('p', '', approval.toolName || approval.tool || approval.name || '操作请求'),
      );
      const details = element('pre');
      details.textContent =
        typeof approval.description === 'string'
          ? approval.description
          : JSON.stringify(approval.input ?? approval.arguments ?? approval, null, 2);
      card.append(details);
      const actions = element('div', 'approval-actions');
      for (const [allow, label, style] of [
        [false, '拒绝', 'secondary'],
        [true, '仅允许本次', 'primary'],
      ]) {
        const button = element('button', style, label);
        button.type = 'button';
        button.disabled = !canOperate() || state.busy || state.uncertain.has(state.selectedId);
        button.addEventListener('click', () => performAction('approval', { approvalId: id, allow }));
        actions.append(button);
      }
      card.append(actions);
      list.append(card);
    }
  }

  function claimIdentity(session) {
    return JSON.stringify([
      session?.id,
      session?.executorEpoch,
      session?.nativeThreadId || session?.nativeSessionId,
      session?.cwd || projectFor(session)?.path,
    ]);
  }
  function renderClaimDialog() {
    if (!$('attach-dialog').open || !state.claimTarget) return;
    const target = state.claimTarget;
    const session = state.snapshot.sessions.find((item) => item.id === target.id);
    const changed = claimIdentity(session) !== target.identity || !canAttach(session);
    const unknown = state.claimUnknown.has(target.id);
    $('cancel-attach').disabled = state.claiming;
    // The button itself is the owner's confirmation that the original task has stopped.
    $('submit-attach').disabled = state.claiming || !state.connected || changed || unknown;
    text('submit-attach', state.claiming ? '正在接入…' : '原任务已停止，接入');
    if (!state.claiming && changed)
      notice('attach-form-error', '会话信息或接入状态已变化，请关闭此窗口，刷新后重新确认。');
    else if (!state.claiming && unknown)
      notice('attach-form-error', '上次接入回执未知，请关闭此窗口，刷新全局目录核对后再操作。');
  }
  function openAttachDialog() {
    const session = selected();
    if (!canAttach(session) || !state.connected || state.busy || state.claiming) return;
    state.claimTarget = { id: session.id, epoch: session.executorEpoch, identity: claimIdentity(session) };
    // Coming back from the PC to a session the phone already used: the tap on "接回手机" is
    // the confirmation, no second dialog.
    if (session.execution?.reason === 'pc_used' && !state.claimUnknown.has(session.id)) {
      $('submit-attach').disabled = false;
      void claimSession();
      return;
    }
    text('attach-session-name', session.title || '未命名会话');
    text('attach-provider', providerName(session.provider));
    text('attach-native-id', session.nativeThreadId || session.nativeSessionId || '—');
    text('attach-cwd', session.cwd || projectFor(session)?.path || '—');
    notice('attach-form-error', '');
    $('attach-dialog').showModal();
    renderClaimDialog();
  }
  async function claimSession() {
    const target = state.claimTarget;
    renderClaimDialog();
    if (!target || $('submit-attach').disabled || state.claiming) return;
    state.claiming = true;
    renderControls();
    renderClaimDialog();
    notice('attach-form-error', '');
    try {
      const data = await api(`/api/control/sessions/${encodeURIComponent(target.id)}/claim`, {
        requestId: uuid(),
        expectedEpoch: target.epoch,
        externalReleased: true,
      });
      if (data.operation?.status === 'unknown')
        throw Object.assign(new Error('接入回执未知。'), { unknown: true });
      if (data.operation && data.operation.status !== 'submitted')
        throw new Error(data.operation.error || '接入未成功，请核对原会话后重试。');
      if (
        !data.snapshot?.sessions?.some(
          (session) => session.id === target.id && session.execution?.attached === true,
        )
      )
        throw Object.assign(new Error('接入回执不完整。'), { unknown: true });
      state.claimUnknown.delete(target.id);
      applySnapshot(data.snapshot);
      if (state.claimTarget === target) {
        $('attach-dialog').close();
        state.claimTarget = null;
      }
      // Take control right away so the owner can type immediately.
      if (await maybeAutoControl()) toast('已接入，可以直接发消息了');
      else toast('已接入。发送时会自动获取控制。');
    } catch (error) {
      if (error.unknown) state.claimUnknown.add(target.id);
      if (state.claimTarget === target) notice('attach-form-error', readableError(error));
      if (!$('attach-dialog').open) {
        notice('operation-notice', readableError(error));
        state.claimTarget = null;
      }
    } finally {
      state.claiming = false;
      renderControls();
      renderClaimDialog();
    }
  }

  async function acquireControl(quiet = false) {
    const session = selected();
    if (!session || $('acquire-control').disabled) return false;
    if (!quiet) state.manualRelease.delete(session.id);
    // Already holding a valid lease: re-acquiring would only churn the token.
    if (canOperate(session)) return true;
    state.busy = true;
    state.acquireError = '';
    let acquired = false;
    renderControls();
    try {
      const data = await api(`/api/control/sessions/${encodeURIComponent(session.id)}/control/acquire`, {
        expectedEpoch: session.executorEpoch,
      });
      if (
        !data.lease?.token ||
        data.lease.clientId !== state.client?.id ||
        !Number.isInteger(data.lease.epoch) ||
        !(expiry(data.lease.expiresAt) > Date.now())
      )
        throw new Error('控制回执不完整，请刷新后重新确认。');
      state.lease = { ...data.lease, sessionId: session.id };
      if (state.selectedId !== session.id || !pageActive) {
        void releaseControl(true);
        return false;
      }
      applySnapshot(data.snapshot);
      acquired = true;
      // A stale "control was lost" warning must not stay up once control is back.
      if ($('operation-notice').textContent.includes('控制')) notice('operation-notice', '');
      if (!quiet) toast('已获取此会话的控制权');
    } catch (error) {
      state.acquireError = readableError(error);
      if (!quiet) notice('operation-notice', state.acquireError);
    } finally {
      state.busy = false;
      renderControls();
      renderApprovals();
    }
    return acquired;
  }
  async function releaseControl(quiet = false) {
    const lease = state.lease;
    if (!quiet && lease) state.manualRelease.add(lease.sessionId);
    state.lease = null;
    renderControls();
    renderApprovals();
    if (!lease) return;
    try {
      const data = await api(
        `/api/control/sessions/${encodeURIComponent(lease.sessionId)}/control/release`,
        { leaseToken: lease.token, expectedEpoch: lease.epoch },
        quiet ? { keepalive: true } : {},
      );
      if (data.snapshot && state.selectedId === lease.sessionId && !state.lease) applySnapshot(data.snapshot);
      if (!quiet) toast('已释放控制');
    } catch (error) {
      if (!quiet) notice('operation-notice', `${readableError(error)} 本地已停止控制，远端租约会到期。`);
    }
  }
  async function renewControl() {
    const lease = state.lease;
    if (!lease || !pageActive || !state.connected || state.renewing) return;
    if (expiry(lease.expiresAt) <= Date.now()) {
      state.lease = null;
      renderControls();
      renderApprovals();
      return;
    }
    state.renewing = true;
    let lost = false;
    try {
      const data = await api(`/api/control/sessions/${encodeURIComponent(lease.sessionId)}/control/renew`, {
        leaseToken: lease.token,
        expectedEpoch: lease.epoch,
      });
      if (state.lease?.token !== lease.token) return;
      if (!(expiry(data.lease?.expiresAt) > Date.now())) throw new Error('Control renewal was not confirmed');
      state.lease = { ...lease, ...data.lease, sessionId: lease.sessionId };
      applySnapshot(data.snapshot);
    } catch {
      if (state.lease?.token === lease.token) {
        state.lease = null;
        lost = true;
      }
    } finally {
      state.renewing = false;
      renderControls();
      renderApprovals();
    }
    // Try once to take control back quietly (e.g. after the phone slept); only
    // report the loss when that is not possible.
    if (lost && !(await maybeAutoControl()) && !canOperate())
      notice('operation-notice', '控制续期未获确认，已停止本端操作。请重新获取控制。');
  }
  async function performAction(type, extra = {}) {
    const session = selected();
    if (!session || !canOperate(session) || state.busy || state.uncertain.has(session.id)) return;
    if (isReadOnlyDiscovery(session) && type !== 'interrupt' && type !== 'steer') return;
    if (type === 'interrupt' && isDiscovered(session) && !hasOwnedNativeRun(session)) return;
    if (type === 'send' && !permissionModes(session).includes(extra.permissionMode)) return;
    const lease = state.lease;
    const request = {
      type,
      leaseToken: lease.token,
      expectedEpoch: lease.epoch,
      requestId: uuid(),
      ...extra,
    };
    state.busy = true;
    const pending =
      type === 'send' ? { text: extra.content, at: Date.now(), status: 'sending' } : null;
    const sentImages = pending ? attachmentsFor(session.id) : [];
    if (pending) {
      pending.previews = sentImages.map((item) => item.preview);
      attachments.delete(session.id);
      if (state.selectedId === session.id) renderAttachments();
      state.pending.set(session.id, pending);
      state.runStarted.set(session.id, pending.at);
      state.finished.delete(session.id);
      state.drafts.delete(session.id);
      if (state.selectedId === session.id) {
        $('message-input').value = '';
        autoSize();
      }
      renderMessages(true);
    }
    notice('operation-notice', '');
    renderControls();
    renderApprovals();
    try {
      const data = await api(`/api/control/sessions/${encodeURIComponent(session.id)}/actions`, request);
      if (!data.operation || data.operation.status === 'unknown')
        throw Object.assign(new Error('请求回执未知。'), { unknown: true });
      if (data.operation.status !== 'submitted')
        throw new Error(data.operation.error || '请求未成功提交，请核对会话状态。');
      if (pending) {
        pending.status = 'submitted';
        storePermission(session.id, extra.permissionMode);
      }
      if (type === 'approval') approvalsFor(session.id).delete(extra.approvalId);
      if (type === 'interrupt') toast('已发出停止请求，等待会话确认');
      if (type === 'steer') {
        state.drafts.delete(session.id);
        if (state.selectedId === session.id) {
          $('message-input').value = '';
          autoSize();
        }
        toast('已插入当前这一轮，会在下一步被看到');
      }
      if (data.snapshot) applySnapshot(data.snapshot);
    } catch (error) {
      const message = readableError(error);
      if (error.unknown) {
        state.uncertain.set(session.id, message);
        if (pending) pending.status = 'unknown';
        void reconcile(session.id);
      } else if (pending) {
        // Rejected before dispatch: put the text and photos back so nothing is lost.
        state.pending.delete(session.id);
        state.runStarted.delete(session.id);
        if (sentImages.length && !attachmentsFor(session.id).length) {
          attachments.set(session.id, sentImages);
          if (state.selectedId === session.id) renderAttachments();
        }
        if (state.selectedId === session.id && !$('message-input').value) {
          $('message-input').value = pending.text;
          autoSize();
        } else state.drafts.set(session.id, pending.text);
      }
      if (state.selectedId === session.id) notice('operation-notice', message);
    } finally {
      state.busy = false;
      renderDirectory();
      renderMessages();
      renderControls();
      renderApprovals();
    }
  }
  // Read-only checks after an unknown receipt. Never resends; it only looks for
  // evidence that the request reached the session.
  async function reconcile(id) {
    if (state.reconciling.has(id)) return;
    state.reconciling.add(id);
    renderControls();
    try {
      for (const wait of [1500, 4000, 9000]) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (!state.uncertain.has(id)) break;
        try {
          applySnapshot(await api('/api/control/snapshot'));
        } catch {}
        if (id === state.selectedId) await loadHistory();
        if (!state.uncertain.has(id)) break;
      }
    } finally {
      state.reconciling.delete(id);
      renderControls();
      renderMessages();
    }
  }
  async function manualReconcile() {
    try {
      applySnapshot(await api('/api/control/snapshot'));
    } catch {}
    await loadHistory({ manual: true });
  }

  function connectEvents() {
    let opened = false;
    events = new EventSource('/api/control/events');
    const source = events;
    events.onopen = () => {
      setConnection(true);
      if (opened) void bootstrap().then(resumeConversation);
      else void maybeAutoControl();
      opened = true;
    };
    events.onerror = () => {
      setConnection(false);
      // Mobile browsers may close the stream for good after sleeping; reopen it.
      if (source.readyState === EventSource.CLOSED && events === source) {
        events = null;
        setTimeout(() => {
          if (!events && pageActive) void bootstrap().then(resumeConversation);
        }, 3000);
      }
    };
    events.addEventListener('snapshot', (event) => {
      try {
        applySnapshot(JSON.parse(event.data));
      } catch {
        notice('page-notice', '目录更新未能读取，请刷新。');
      }
    });
    events.addEventListener('connection', (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.status === 'offline' || data.connected === false) setConnection(false, '执行器连接中断');
      } catch {
        /* EventSource open/error remains authoritative. */
      }
    });
    events.addEventListener('session_event', (event) => {
      let update;
      try {
        update = JSON.parse(event.data);
      } catch {
        return;
      }
      const session = state.snapshot.sessions.find((item) => item.id === update.sessionId);
      if (update.kind === 'state' && session && update.data?.state) {
        session.state = update.data.state;
        noteState(session.id, session.state);
        renderDirectory();
      }
      if (
        update.kind === 'state' &&
        update.data?.detail === 'permission_resolved' &&
        update.data.approvalId
      ) {
        approvalsFor(update.sessionId).delete(update.data.approvalId);
      }
      if (update.kind === 'approval' && update.data?.requestId) {
        approvalsFor(update.sessionId).set(update.data.requestId, update.data);
        if (session) session.state = 'waiting-for-approval';
      }
      if (update.kind === 'completed') {
        approvalsFor(update.sessionId).clear();
        if (session)
          session.state = update.data?.unknown
            ? 'needs-reconcile'
            : update.data?.aborted
              ? 'interrupted'
              : update.data?.success === false ||
                  (typeof update.data?.exitCode === 'number' && update.data.exitCode !== 0)
                ? 'failed'
                : 'completed';
        if (session) {
          state.lastStates.set(session.id, session.state);
          finishRun(session.id, session.state);
        }
      }
      if (update.sessionId !== state.selectedId) return;
      if (update.kind === 'chunk' && typeof update.data?.text === 'string') {
        const first = !state.stream;
        state.stream += update.data.text;
        if (first) renderRunStatus();
        if (!messageFrame)
          messageFrame = requestAnimationFrame(() => {
            messageFrame = null;
            renderMessages();
          });
        return;
      }
      if (update.kind === 'history_changed') {
        if (update.data?.resetLive) {
          state.stream = '';
          renderMessages();
        }
        scheduleHistory();
      }
      if (update.kind === 'completed') scheduleHistory(true);
      if (update.kind === 'state' || update.kind === 'approval' || update.kind === 'completed') renderMessages();
      renderSession();
      renderApprovals();
    });
  }

  function writableExecutors() {
    return state.snapshot.executors.filter(
      (executor) =>
        executor.writable === true &&
        executor.createsProjects !== false &&
        executor.availability === 'online' &&
        hostFor(executor)?.availability === 'online',
    );
  }
  function writableProjects() {
    const ids = new Set(writableExecutors().map((executor) => executor.id));
    return state.snapshot.projects.filter((project) => !project.readOnly && ids.has(project.executorId));
  }
  function renderCreationButtons() {
    const nativeOnly = discoveryOnly();
    const executionEnabled = discoveryExecutors().some((executor) => executor.writable === true);
    $('new-project').hidden = nativeOnly || !writableExecutors().length;
    $('new-session').hidden = nativeOnly || !writableProjects().length;
    $('welcome-new-session').hidden = $('new-session').hidden;
    text('welcome-title', nativeOnly ? '查看这台电脑的已有会话' : '从一个会话开始');
    text(
      'welcome-description',
      nativeOnly
        ? '按电脑和项目选择 Claude / Codex 会话，即可查看本机保存的历史。'
        : '在左侧按电脑和项目选择会话，或为一个项目新建 Claude / Codex 会话。',
    );
    text(
      'welcome-note',
      nativeOnly
        ? executionEnabled
          ? '选择会话后，可在确认原入口任务已停止的前提下接入续聊，再获取控制。'
          : '这里只读发现历史。需要继续对话时，请打开原工具；扫描范围与诊断可在目录中查看。'
        : '打开会话即可查看历史，获取控制后才能操作。',
    );
    $('new-project').disabled = !state.connected || !writableExecutors().length;
    $('new-session').disabled = !state.connected || !writableProjects().length;
    $('welcome-new-session').disabled = $('new-session').disabled;
    $('create-project').disabled =
      state.creating.project ||
      state.creationUnknown.project ||
      !state.connected ||
      !writableExecutors().length;
    $('create-session').disabled =
      state.creating.session ||
      state.creationUnknown.session ||
      !state.connected ||
      !writableProjects().length;
  }
  function openProjectDialog() {
    if ($('new-project').disabled) return;
    const select = $('project-executor');
    select.replaceChildren();
    for (const executor of writableExecutors()) {
      const option = element(
        'option',
        '',
        `${hostFor(executor)?.name || executor.hostId} / ${executor.name || executor.id}`,
      );
      option.value = executor.id;
      select.append(option);
    }
    notice(
      'project-form-error',
      state.creationUnknown.project ? '上次创建回执未知，请取消并刷新全局目录核对后再创建。' : '',
    );
    $('project-dialog').showModal();
  }
  function openSessionDialog(projectId) {
    if ($('new-session').disabled) return;
    const select = $('session-project');
    select.replaceChildren();
    for (const project of writableProjects()) {
      const option = element(
        'option',
        '',
        `${hostFor(project)?.name || project.hostId} / ${project.name || project.id}`,
      );
      option.value = project.id;
      select.append(option);
    }
    if (projectId && writableProjects().some((project) => project.id === projectId)) select.value = projectId;
    notice(
      'session-form-error',
      state.creationUnknown.session ? '上次创建回执未知，请取消并刷新全局目录核对后再创建。' : '',
    );
    $('session-dialog').showModal();
  }
  async function createResource(kind, body) {
    if (state.creating[kind] || state.creationUnknown[kind] || !state.connected) return;
    if (kind === 'project' ? !writableExecutors().length : !writableProjects().length) return;
    state.creating[kind] = true;
    renderCreationButtons();
    notice(`${kind}-form-error`, '');
    try {
      const data = await api(`/api/control/${kind === 'project' ? 'projects' : 'sessions'}`, {
        ...body,
        requestId: uuid(),
      });
      if (data.operation?.status === 'failed') throw new Error('创建请求被执行器拒绝，未成功创建。');
      if (data.operation?.status === 'unknown')
        throw Object.assign(new Error('创建回执未知。'), { unknown: true });
      if (!data.snapshot || !(kind === 'project' ? data.projectId : data.sessionId))
        throw Object.assign(new Error('创建回执不完整。'), { unknown: true });
      applySnapshot(data.snapshot);
      $(`${kind}-dialog`).close();
      $(`${kind}-form`).reset();
      if (kind === 'session') await selectSession(data.sessionId);
      else {
        toast('项目已创建，可以为它新建会话');
        openSessionDialog(data.projectId);
      }
    } catch (error) {
      if (error.unknown) state.creationUnknown[kind] = true;
      notice(`${kind}-form-error`, readableError(error));
    } finally {
      state.creating[kind] = false;
      renderCreationButtons();
    }
  }

  // ---- Phone notifications (Web Push) ----
  const push = {
    supported: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
    registration: null,
    subscribed: false,
    busy: false,
  };
  const iPhone = /iP(hone|ad|od)/.test(navigator.userAgent);
  const homeScreenApp =
    navigator.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true;
  function renderPush() {
    for (const button of document.querySelectorAll('.push-toggle')) {
      button.hidden = !('serviceWorker' in navigator);
      button.disabled = push.busy;
      button.classList.toggle('on', push.subscribed);
      button.textContent = push.busy ? '正在开启…' : push.subscribed ? '🔔 发送测试通知' : '开启手机通知';
    }
  }
  async function initPush() {
    if ('serviceWorker' in navigator) {
      try {
        push.registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        const existing = await push.registration.pushManager?.getSubscription();
        push.subscribed = Boolean(existing) && Notification.permission === 'granted';
        // Keep the server's copy current (it may have been reinstalled).
        if (push.subscribed && state.csrf)
          await api('/api/control/push/subscribe', { subscription: existing.toJSON() }).catch(() => {});
      } catch {
        push.registration = null;
      }
    }
    renderPush();
  }
  function applicationServerKey(value) {
    const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4));
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  }
  async function togglePush() {
    if (push.busy) return;
    if (push.subscribed) {
      try {
        const result = await api('/api/control/push/test', {});
        toast(result.sent ? '已发送测试通知' : '测试通知没有送达，请稍后再试');
      } catch (error) {
        toast(readableError(error));
      }
      return;
    }
    if (iPhone && !homeScreenApp) {
      toast('iPhone 要先把 Faye 添加到主屏幕：Safari 底部「分享」→「添加到主屏幕」，再从主屏幕打开 Faye 开启通知。');
      return;
    }
    if (!push.supported || !push.registration) {
      toast('这个浏览器不支持网页通知。');
      return;
    }
    // Ask first, synchronously inside the tap, so iOS treats it as a user gesture.
    const permission = Notification.requestPermission();
    push.busy = true;
    renderPush();
    try {
      if ((await permission) !== 'granted') {
        toast('没有获得通知权限。可在 iPhone「设置 → 通知 → Faye」里打开。');
        return;
      }
      const { publicKey } = await api('/api/control/push');
      const subscription = await push.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKey(publicKey),
      });
      await api('/api/control/push/subscribe', { subscription: subscription.toJSON() });
      push.subscribed = true;
      const result = await api('/api/control/push/test', {}).catch(() => ({ sent: 0 }));
      toast(result.sent ? '通知已开启，刚发了一条测试通知' : '通知已开启');
    } catch (error) {
      toast('开启通知失败：' + readableError(error));
    } finally {
      push.busy = false;
      renderPush();
    }
  }
  for (const button of document.querySelectorAll('.push-toggle')) button.addEventListener('click', togglePush);

  $('directory-search').addEventListener('input', renderDirectory);
  $('directory-tab').addEventListener('click', () => setMobileView('directory'));
  $('conversation-tab').addEventListener('click', () => setMobileView('conversation'));
  $('refresh-all').addEventListener('click', () => bootstrap(true));
  $('refresh-history').addEventListener('click', () => loadHistory({ manual: true }));
  $('refresh-history-menu').addEventListener('click', () => loadHistory({ manual: true }));
  $('back-to-directory').addEventListener('click', () => setMobileView('directory'));
  $('reconcile-refresh').addEventListener('click', manualReconcile);
  $('restore-draft').addEventListener('click', () => {
    const id = state.selectedId;
    const pending = state.pending.get(id);
    if (!pending) return;
    state.pending.delete(id);
    state.uncertain.delete(id);
    state.runStarted.delete(id);
    $('message-input').value = pending.text;
    state.drafts.set(id, pending.text);
    autoSize();
    notice('operation-notice', '');
    renderMessages();
    renderControls();
    $('message-input').focus();
  });
  $('load-more').addEventListener('click', () => loadHistory({ more: true }));
  $('jump-latest').addEventListener('click', scrollLatest);
  $('message-list').addEventListener('scroll', () => {
    if (nearBottom()) $('jump-latest').hidden = true;
  });
  $('acquire-control').addEventListener('click', () => acquireControl());
  $('attach-session').addEventListener('click', openAttachDialog);
  $('attach-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void claimSession();
  });
  $('attach-dialog').addEventListener('cancel', (event) => {
    if (state.claiming) event.preventDefault();
  });
  $('release-control').addEventListener('click', () => releaseControl());
  $('interrupt').addEventListener('click', () => performAction('interrupt'));
  $('permission-mode').addEventListener('change', () => {
    storePermission(state.selectedId, $('permission-mode').value);
    if ($('permission-mode').value === 'auto')
      toast(
        selected()?.provider === 'codex'
          ? '⚠ Codex 全自动：完整权限，不再审批，命令和改文件都会直接执行。这个会话会一直保持该选项，直到你改回来。'
          : '⚠ Claude 全自动：没有沙箱，命令和改文件都会直接执行。这个会话会一直保持该选项，直到你改回来。',
      );
    // The mode is fixed when a turn is sent; say so when it is changed mid-turn.
    if (runningStates.has(selected()?.state))
      notice('operation-notice', '当前这一轮仍按发送时的权限运行；新选的权限从下一条消息开始生效。');
    renderControls();
  });
  $('message-input').addEventListener('input', () => {
    state.drafts.set(state.selectedId, $('message-input').value);
    autoSize();
    renderControls();
  });
  $('message-input').addEventListener('focus', () => {
    // Keep the latest reply visible above the on-screen keyboard.
    if (nearBottom()) setTimeout(scrollLatest, 300);
  });
  $('message-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      if (!$('send-message').disabled) $('composer').requestSubmit();
    }
  });
  $('composer').addEventListener('submit', async (event) => {
    event.preventDefault();
    if ($('send-message').disabled) return;
    const images = attachmentsFor().map(({ mediaType, data }) => ({ mediaType, data }));
    // A photo on its own still needs a line of text for the model.
    const content = $('message-input').value.trim() || (images.length ? '请看这张图片。' : '');
    const permissionMode = $('permission-mode').value;
    if (isSteering()) {
      if (images.length) {
        notice('operation-notice', '任务进行中只能插入文字；图片请在这一轮结束后发送。');
        return;
      }
      if (!canOperate() && !(await acquireControl(true))) {
        notice('operation-notice', `没能获取控制，消息未插入。${state.acquireError || ''}`.trim());
        return;
      }
      void performAction('steer', { content });
      return;
    }
    if (!canOperate()) {
      text('send-message', '获取控制…');
      const acquired = await acquireControl(true);
      if (!acquired || !canOperate()) {
        notice('operation-notice', `没能获取控制，消息未发送。${state.acquireError || ''}`.trim());
        return;
      }
    }
    void performAction('send', { content, permissionMode, ...(images.length ? { images } : {}) });
  });
  $('attach-image').addEventListener('click', () => $('image-input').click());
  $('image-input').addEventListener('change', async () => {
    const files = [...$('image-input').files];
    $('image-input').value = '';
    await addImages(files);
  });
  $('new-project').addEventListener('click', openProjectDialog);
  $('new-session').addEventListener('click', () => openSessionDialog(selected()?.projectId));
  $('welcome-new-session').addEventListener('click', () => openSessionDialog());
  $('project-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const directoryName = $('project-directory').value.trim();
    if (['.', '..'].includes(directoryName) || /[\\/]/.test(directoryName)) {
      notice('project-form-error', '请填写单个文件夹名称，不能包含路径分隔符。');
      return;
    }
    void createResource('project', {
      executorId: $('project-executor').value,
      name: $('project-name').value.trim(),
      directoryName,
    });
  });
  $('session-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void createResource('session', {
      projectId: $('session-project').value,
      provider: $('session-provider-input').value,
      title: $('session-name').value.trim(),
    });
  });
  document
    .querySelectorAll('[data-close-dialog]')
    .forEach((button) => button.addEventListener('click', () => $(button.dataset.closeDialog).close()));
  $('copy-session-id').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.selectedId);
      toast('全局会话 ID 已复制');
    } catch {
      toast('复制失败，可在会话信息中手动复制 ID。');
    }
  });
  window.addEventListener('popstate', () =>
    selectSession(new URL(location.href).searchParams.get('session') || '', false),
  );
  window.addEventListener('pagehide', () => {
    pageActive = false;
    void releaseControl(true);
    events?.close();
    events = null;
  });
  window.addEventListener('pageshow', (event) => {
    pageActive = true;
    if (event.persisted) void bootstrap().then(resumeConversation);
  });
  async function resumeConversation() {
    if (!selected()) return;
    await loadHistory();
    await maybeAutoControl();
  }
  // Returning from another app: timers were paused, so the stream, history and
  // control lease may all be stale. Catch up instead of waiting for a manual refresh.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    document.title = selected() ? `${selected().title || '会话'} · Faye` : baseTitle;
    pageActive = true;
    if (Date.now() - hiddenAt < 5000 && events) return;
    if (events && events.readyState === EventSource.CLOSED) events = null;
    void bootstrap().then(resumeConversation);
  });
  const viewport = window.visualViewport;
  // The page normally fills the whole screen (CSS inset: 0). iOS home-screen apps report a
  // visual viewport shorter than the screen, so its height is used only while the on-screen
  // keyboard is open, to keep the composer above the keyboard.
  function fitViewport() {
    if (!viewport) return;
    const follow = nearBottom();
    const root = document.documentElement;
    const full = Math.max(root.clientHeight, window.innerHeight);
    // Only a focused text field can raise the keyboard; otherwise iOS home-screen apps
    // under-report the visual viewport and the layout would leave a gap at the bottom.
    const typing = document.activeElement?.matches?.('textarea, input:not([type=checkbox]):not([type=file]), select');
    const keyboard = Boolean(typing) && viewport.height < full - 120;
    root.classList.toggle('keyboard-open', keyboard);
    if (keyboard) {
      root.style.setProperty('--app-height', `${Math.round(viewport.height)}px`);
      root.style.setProperty('--app-offset', `${Math.round(viewport.offsetTop)}px`);
    } else {
      root.style.removeProperty('--app-height');
      root.style.removeProperty('--app-offset');
    }
    if (follow) requestAnimationFrame(scrollLatest);
  }
  viewport?.addEventListener('resize', fitViewport);
  viewport?.addEventListener('scroll', fitViewport);
  document.addEventListener('focusin', () => setTimeout(fitViewport, 50));
  document.addEventListener('focusout', () => setTimeout(fitViewport, 50));
  fitViewport();
  setInterval(() => {
    if (document.visibilityState === 'visible' && selected()) renderRunStatus();
  }, 1000);
  setInterval(renewControl, 15000);
  setInterval(() => {
    if (state.lease && expiry(state.lease.expiresAt) <= Date.now()) {
      state.lease = null;
      renderControls();
      renderApprovals();
    }
  }, 1000);
  void bootstrap().then(() => {
    void initPush();
    if (selected()) {
      resetPermissions();
      renderSession();
      setMobileView('conversation');
      if (!state.historyLoading) void loadHistory().then(maybeAutoControl);
      else void maybeAutoControl();
    }
  });
})();
