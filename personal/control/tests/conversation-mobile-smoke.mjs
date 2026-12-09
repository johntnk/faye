import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import { SessionDirectory } from '../registry.mjs';
import { startControlServer } from '../server.mjs';

// Synthetic transcripts in an isolated browser. Never controls an actual model
// session or attaches to the owner's browser/profile.
const data = mkdtempSync(join(tmpdir(), 'conversation-ui-'));
const output = resolve('artifacts/conversation-ui');
mkdirSync(output, { recursive: true });
const message = (id, role, text) => ({
  id: String(id),
  role,
  text,
  timestamp: new Date(Date.UTC(2026, 11, 4, 9, 0, id)).toISOString(),
});
class Adapter extends EventEmitter {
  id = 'synthetic';
  host = { id: 'computer', name: '我的电脑', platform: 'win32' };
  pages = [];
  messages = [
    ...Array.from({ length: 220 }, (_, i) => message(i, i % 2 ? 'assistant' : 'user', `较早的对话 ${i}`)),
    message(220, 'user', '我点开之后，希望能看到上下文对话，就像平时和你聊天一样。'),
    message(221, 'assistant', '我会把提问和回复连起来，执行过程收进详情里。'),
    ...Array.from({ length: 120 }, (_, i) =>
      message(222 + i, 'tool', `SYNTHETIC private execution detail ${i}\nchecked: true`),
    ),
    message(
      342,
      'assistant',
      '**已经调整好了。** 打开会话就能接着读，默认展示最近一轮。\n\n- 你的提问和我的回复按时间排列\n- 运行细节可以按需展开\n- 上滑可以查看更早的对话\n\n也可以打开[工作台](/)。\n\n`Ctrl + Enter` 发送消息。',
    ),
    message(
      343,
      'assistant',
      '<img src=x onerror="window.transcriptExecuted=true">\n\n[unsafe](javascript:alert)\n\n```js\n<script>window.transcriptExecuted=true</script>\n```',
    ),
  ];
  async snapshot() {
    return {
      host: this.host,
      executor: {
        id: this.id,
        hostId: this.host.id,
        name: 'Codex',
        type: 'native-discovery',
        availability: 'online',
        writable: false,
      },
      projects: [{ localId: 'project', name: '个人助手', path: 'C:/Synthetic', readOnly: true }],
      sessions: ['recent', 'previous'].map((id, index) => ({
        localId: id,
        projectLocalId: 'project',
        title: index ? '上次查看的会话' : '把工作台变成自然的对话',
        provider: 'codex',
        nativeSessionId: 'native-' + id,
        state: 'completed',
        canControl: false,
        lastActivity: index ? '2026-12-03T08:00:00Z' : '2026-12-04T08:00:00Z',
      })),
    };
  }
  async history(id, { offset = 0, limit = 100 }) {
    this.pages.push({ id, offset });
    const all =
      id === 'recent'
        ? this.messages
        : [
            message(
              0,
              'user',
              '<send_user_message_question_reply>[{"question":"上次的问题","answer":"直接进入工作台","questionItemId":"internal-id"}]</send_user_message_question_reply>',
            ),
            message(1, 'assistant', '上次的回复'),
          ];
    const end = Math.max(0, all.length - offset),
      start = Math.max(0, end - limit);
    return { messages: all.slice(start, end), nextOffset: start > 0 ? offset + limit : null };
  }
  close() {}
  async dispatch() {
    throw Error('This test must never dispatch a model action');
  }
}
const adapter = new Adapter();
const directory = new SessionDirectory(':memory:');
const app = await startControlServer({
  directory,
  adapters: [adapter],
  gate: {
    async authenticate() {
      return { clientId: 'synthetic-phone', csrf: 'synthetic', expiresAt: Date.now() + 60000 };
    },
    requireWrite() {
      throw Error('No mutations in conversation viewing tests');
    },
  },
});
await app.refresh();
const recent = directory.localSession(adapter.id, 'recent');
const previous = directory.localSession(adapter.id, 'previous');
const executable =
  process.env.WORKBENCH_TEST_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
if (!existsSync(executable)) throw Error('Test browser unavailable');
const profile = join(data, 'browser');
const browser = spawn(
  executable,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    'about:blank',
  ],
  { windowsHide: true, stdio: 'ignore' },
);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
let socket;
try {
  for (let i = 0; i < 150 && !existsSync(join(profile, 'DevToolsActivePort')); i++) await delay(100);
  const port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  socket = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((done, reject) => {
    socket.once('open', done);
    socket.once('error', reject);
  });
  let sequence = 0;
  const pending = new Map(),
    exceptions = [];
  socket.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(p.timer);
      m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.text);
  });
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence,
        timer = setTimeout(() => {
          pending.delete(id);
          reject(Error('CDP timeout: ' + method));
        }, 12000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.text + ': ' + expression.slice(0, 100));
    return r.result.value;
  };
  const until = async (expression, label) => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(expression)) return;
      await delay(100);
    }
    throw Error('Conversation test timeout: ' + label);
  };
  await call('Page.enable');
  await call('Runtime.enable');
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await call('Page.navigate', { url: app.origin });
  await until(
    `document.querySelector('[data-message-id="220"]') && !document.querySelector('#refresh-history').disabled`,
    'latest question loaded automatically',
  );
  assert.equal(await evaluate(`new URL(location.href).searchParams.get('session')`), recent);
  assert.ok(
    adapter.pages.some((p) => p.offset === 100),
    'loads preceding question through a tool-heavy page',
  );
  const layout = await evaluate(`({width:innerWidth, scrollWidth:document.documentElement.scrollWidth,
    height:document.querySelector('#message-list').clientHeight,
    mode:document.body.dataset.mobileView,
    collapsed:document.querySelectorAll('.activity-group:not([open])').length,
    hiddenTools:document.querySelectorAll('.activity-content article').length,
    bold:document.querySelector('[data-message-id="342"] strong').textContent,
    lists:document.querySelectorAll('[data-message-id="342"] li').length,
    unsafe:!!document.querySelector('#message-list img, #message-list script, #message-list a[href^="javascript:"]'),
    executed:!!window.transcriptExecuted})`);
  assert.ok(layout.scrollWidth <= 392);
  assert.ok(layout.height > 350);
  assert.equal(layout.mode, 'conversation');
  assert.equal(layout.collapsed, 1);
  assert.equal(layout.hiddenTools, 0);
  assert.equal(layout.bold, '已经调整好了。');
  assert.equal(layout.lists, 3);
  assert.equal(layout.unsafe, false);
  assert.equal(layout.executed, false);
  await evaluate(`document.querySelector('.activity-group').open=true`);
  await until(
    `document.querySelectorAll('.activity-content article').length===120`,
    'execution details expand',
  );
  await evaluate(`document.querySelector('#refresh-history').click()`);
  await until(`!document.querySelector('#refresh-history').disabled`, 'history refreshed');
  assert.equal(await evaluate(`document.querySelector('.activity-group').open`), true);
  await evaluate(
    `document.querySelector('.activity-group').open=false; document.querySelector('#message-list').scrollTop=0`,
  );
  await delay(100);
  const anchor = await evaluate(
    `(() => { const l=document.querySelector('#message-list'); const n=[...l.children].find(x=>x.dataset.messageId&&x.getBoundingClientRect().bottom>l.getBoundingClientRect().top); return {id:n.dataset.messageId,top:n.getBoundingClientRect().top}; })()`,
  );
  await evaluate(`document.querySelector('#load-more').click()`);
  await until(`!document.querySelector('#refresh-history').disabled`, 'older context loaded');
  const anchorAfter = await evaluate(
    `document.querySelector('[data-message-id="${anchor.id}"]').getBoundingClientRect().top`,
  );
  assert.ok(Math.abs(anchorAfter - anchor.top) < 8, 'older history keeps the reader in place');
  adapter.messages.push(
    message(
      344,
      'assistant',
      'SYNTHETIC newly completed update\n\n| 比较 | 含义 | 结果 |\n|------|:----:|-----:|\n| **M3 − M0** | 图像 + 年龄 | `≈0` |\n| M2 \\| M1 | 仅 BMI | 0.71 |\n\n---\n\n## 小结',
    ),
  );
  adapter.emit('session_event', { localId: 'recent', kind: 'history_changed', data: {} });
  await until(`document.querySelector('[data-message-id="344"]')`, 'live history update');
  const table = await evaluate(`(() => {
    const card = document.querySelector('[data-message-id="344"]');
    const t = card.querySelector('.table-scroll table');
    return t && {
      head: [...t.querySelectorAll('th')].map((x) => x.textContent),
      rows: t.querySelectorAll('tbody tr').length,
      bold: Boolean(t.querySelector('tbody strong')),
      code: Boolean(t.querySelector('tbody code')),
      escaped: t.querySelectorAll('tbody tr')[1].children[0].textContent,
      align: t.querySelector('th:nth-child(2)').style.textAlign,
      hr: Boolean(card.querySelector('hr')),
      h3: card.querySelector('h3')?.textContent,
    };
  })()`);
  assert.deepEqual(table, {
    head: ['比较', '含义', '结果'],
    rows: 2,
    bold: true,
    code: true,
    escaped: 'M2 | M1',
    align: 'center',
    hr: true,
    h3: '小结',
  }, 'markdown tables, rules and headings render');
  assert.ok(
    Math.abs(
      (await evaluate(
        `document.querySelector('[data-message-id="${anchor.id}"]').getBoundingClientRect().top`,
      )) - anchor.top,
    ) < 8,
    'live updates do not pull away from older messages',
  );
  await call('Page.navigate', { url: app.origin + '/?session=' + previous });
  await until(
    `document.querySelector('#message-list')?.innerText.includes('上次的回复')`,
    'explicit conversation',
  );
  assert.equal(
    await evaluate(`document.querySelector('.message.user blockquote').textContent`),
    '上次的问题',
  );
  assert.equal(
    await evaluate(`document.querySelector('.message.user').textContent.includes('questionItemId')`),
    false,
  );
  await call('Page.navigate', { url: app.origin });
  await until(
    `document.querySelector('#message-list')?.innerText.includes('上次的回复')`,
    'restore previous conversation',
  );
  assert.equal(await evaluate(`new URL(location.href).searchParams.get('session')`), previous);
  await call('Page.navigate', { url: app.origin + '/?provider=codex&native=native-recent' });
  await until(
    `document.querySelector('[data-message-id="220"]') && !document.querySelector('#refresh-history').disabled`,
    'notification overrides remembered conversation',
  );
  assert.equal(await evaluate(`new URL(location.href).searchParams.get('session')`), recent);
  for (const [width, height] of [
    [390, 844],
    [1440, 960],
    [360, 780],
  ]) {
    await call('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width < 700,
    });
    await call('Page.reload');
    await until(
      `document.querySelector('[data-message-id="220"]') && !document.querySelector('#refresh-history').disabled`,
      'conversation entry at ' + width,
    );
    await evaluate(`document.fonts.ready.then(() => true)`);
    await evaluate(
      `new Promise((resolve, reject) => { const image = new Image(); image.onload = () => resolve(true); image.onerror = reject; image.src = '/assets/faye-icon-192.png'; })`,
    );
    // Remove adversarial fixture text from the shareable visual preview only.
    await evaluate(
      `document.querySelector('[data-message-id="343"]').remove(); document.querySelector('[data-message-id="344"]')?.remove(); const l=document.querySelector('#message-list'); l.scrollTop+=document.querySelector('[data-message-id="220"]').getBoundingClientRect().top-l.getBoundingClientRect().top-12;`,
    );
    await delay(120);
    assert.ok(
      await evaluate(`document.documentElement.scrollWidth <= innerWidth + 2`),
      'no overflow at ' + width,
    );
    const shot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(join(output, `conversation-${width}.png`), Buffer.from(shot.data, 'base64'));
  }
  assert.deepEqual(exceptions, []);
  writeFileSync(
    join(output, 'verification.json'),
    JSON.stringify(
      {
        layout,
        checks: [
          'recent conversation on entry',
          'restore last conversation',
          'notification target priority',
          'latest question included across tool pages',
          'collapsed execution details',
          'expansion retained on refresh',
          'older history scroll anchor',
          'live update scroll anchor',
          'safe Markdown rendering',
          'mobile and desktop layout',
          'readable question replies',
        ],
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ passed: true, checks: 11, screenshots: output }));
} finally {
  socket?.close();
  browser.kill();
  await app.close();
  directory.close();
}
