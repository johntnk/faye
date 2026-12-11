import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

/** Test-owned headless Edge profile only; never connects to a user's browser. */
export async function checkControlMobile({
  origin,
  data,
  sessionId,
  readOnly = false,
  nativeControl = false,
}) {
  const executable =
    process.env.WORKBENCH_TEST_BROWSER ?? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  if (!existsSync(executable)) throw Error('WORKBENCH_TEST_BROWSER must point to Chromium/Edge');
  const profile = join(data, 'control-headless');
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
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((done, reject) => {
      socket.once('open', done);
      socket.once('error', reject);
    });
    let sequence = 0;
    const pending = new Map(),
      exceptions = [];
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (message.id) {
        const entry = pending.get(message.id);
        if (entry) {
          pending.delete(message.id);
          clearTimeout(entry.timer);
          message.error ? entry.reject(Error(message.error.message)) : entry.resolve(message.result);
        }
      } else if (message.method === 'Runtime.exceptionThrown')
        exceptions.push(message.params.exceptionDetails.text);
    });
    const call = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++sequence,
          timer = setTimeout(() => {
            pending.delete(id);
            reject(Error('Browser test timeout: ' + method));
          }, 12000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async (expression) => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.text);
      return result.result.value;
    };
    const until = async (expression, label) => {
      for (let i = 0; i < 150; i++) {
        if (await evaluate(expression)) return;
        await delay(100);
      }
      throw Error('Mobile UI timeout: ' + label);
    };
    await call('Page.enable');
    await call('Runtime.enable');
    await call('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await call('Page.navigate', { url: origin + '/?session=' + sessionId });
    await until(
      `document.querySelector('#message-list')?.innerText.includes('SYNTHETIC report')`,
      'persisted synthetic history',
    );
    const first = await evaluate(
      `({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,hasPassword:!!document.querySelector('input[type=password]'),text:document.body.innerText,selected:new URL(location.href).searchParams.get('session')})`,
    );
    assert.equal(first.width, 390);
    assert.ok(first.scrollWidth <= 392, 'no horizontal overflow');
    assert.equal(first.hasPassword, false);
    assert.equal(first.selected, sessionId);
    if (readOnly) {
      const controls = await evaluate(
        `({acquire:document.querySelector('#acquire-control').disabled, input:document.querySelector('#message-input').disabled, send:document.querySelector('#send-message').disabled, title:document.querySelector('#control-title').textContent, description:document.querySelector('#control-description').textContent})`,
      );
      assert.equal(controls.acquire, true);
      assert.equal(controls.input, true);
      assert.equal(controls.send, true);
      assert.match(controls.title + controls.description, /只读/);
      assert.doesNotMatch(controls.description, /恢复.*连接后/);
      const screenshot = await call('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
      });
      writeFileSync(join(data, 'discovery-mobile-390x844.png'), Buffer.from(screenshot.data, 'base64'));
      await call('Page.reload');
      await until(
        `document.querySelector('#message-list')?.innerText.includes('SYNTHETIC report')`,
        'discovered history after refresh',
      );
      assert.deepEqual(exceptions, []);
      writeFileSync(
        join(data, 'discovery-mobile-dom.json'),
        JSON.stringify({ first, controls, exceptions }, null, 2),
      );
      return;
    }
    if (nativeControl) {
      await until(`!document.querySelector('#attach-session').hidden`, 'native attachment button');
      await evaluate(`document.querySelector('#attach-session').click()`);
      // One tap: the submit button text is the explicit "original task stopped" confirmation.
      assert.match(await evaluate(`document.querySelector('#submit-attach').textContent`), /原任务已停止/);
      await until(`!document.querySelector('#submit-attach').disabled`, 'explicit release confirmation');
      await evaluate(`document.querySelector('#submit-attach').click()`);
      await until(`!document.querySelector('#attach-dialog').open`, 'native attachment accepted');
    }
    await until(`!document.querySelector('#acquire-control').disabled`, 'control button');
    await evaluate(`document.querySelector('#acquire-control').click()`);
    await until(`!document.querySelector('#message-input').disabled`, 'input enabled after acquiring lease');
    await call('Runtime.evaluate', { expression: `document.querySelector('#message-input').focus()` });
    await call('Input.insertText', { text: 'mobile control fixture' });
    await until(`!document.querySelector('#send-message').disabled`, 'send enabled');
    await evaluate(`document.querySelector('#send-message').click()`);
    if (nativeControl) {
      await until(`!!document.querySelector('.approval-card')`, 'native approval');
      await call('Page.reload');
      await until(`!!document.querySelector('.approval-card')`, 'pending approval after reload');
      await until(`!document.querySelector('#acquire-control').disabled`, 'reacquire after reload');
      await evaluate(`document.querySelector('#acquire-control').click()`);
      await until(
        `!document.querySelector('.approval-actions .primary')?.disabled`,
        'native approval enabled',
      );
      await evaluate(`document.querySelector('.approval-actions .primary').click()`);
      await until(
        `document.querySelector('#message-list')?.innerText.includes('SYNTHETIC native completed')`,
        'resumed native response',
      );
      await until(`!document.querySelector('#message-input').disabled`, 'second native turn input');
      await call('Runtime.evaluate', { expression: `document.querySelector('#message-input').focus()` });
      await call('Input.insertText', { text: 'native stop fixture' });
      await until(`!document.querySelector('#send-message').disabled`, 'second native send');
      await evaluate(`document.querySelector('#send-message').click()`);
      await until(`!document.querySelector('#interrupt').disabled`, 'owned native run can stop');
      // While the turn runs, the same composer adds a message to it ("插入").
      await until(
        `document.querySelector('#send-message').textContent.trim() === '插入' && !document.querySelector('#send-message').hidden`,
        'insert button while running',
      );
      await call('Runtime.evaluate', { expression: `document.querySelector('#message-input').focus()` });
      await call('Input.insertText', { text: 'native steer fixture' });
      await until(`!document.querySelector('#send-message').disabled`, 'insert enabled');
      await evaluate(`document.querySelector('#send-message').click()`);
      await until(`document.querySelector('#message-input').value === ''`, 'inserted message accepted');
      await evaluate(`document.querySelector('#interrupt').click()`);
      await until(
        `document.querySelector('#session-status')?.innerText.includes('已停止')`,
        'owned native stop result',
      );
      const final = await evaluate(
        `({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,session:new URL(location.href).searchParams.get('session'),text:document.body.innerText})`,
      );
      assert.ok(final.scrollWidth <= 392);
      assert.equal(final.session, sessionId);
      assert.deepEqual(exceptions, []);
      const screenshot = await call('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
      });
      writeFileSync(join(data, 'native-control-mobile-390x844.png'), Buffer.from(screenshot.data, 'base64'));
      writeFileSync(
        join(data, 'native-control-mobile-dom.json'),
        JSON.stringify({ first, final, exceptions }, null, 2),
      );
      return;
    }
    await until(
      `document.querySelector('#message-list')?.innerText.includes('report claude turn 4')`,
      'fourth synthetic report',
    );
    const screenshot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(join(data, 'control-mobile-390x844.png'), Buffer.from(screenshot.data, 'base64'));
    await evaluate(`document.querySelector('#release-control').click()`);
    await until(`!document.querySelector('#acquire-control').disabled`, 'release acknowledged');
    await call('Page.reload');
    await until(
      `document.querySelector('#message-list')?.innerText.includes('report claude turn 4')`,
      'refresh history',
    );
    const final = await evaluate(
      `({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,session:new URL(location.href).searchParams.get('session'),inputDisabled:document.querySelector('#message-input').disabled,text:document.body.innerText})`,
    );
    assert.equal(final.session, sessionId);
    assert.ok(final.scrollWidth <= 392);
    assert.equal(final.inputDisabled, true);
    assert.deepEqual(exceptions, []);
    writeFileSync(
      join(data, 'control-mobile-dom.json'),
      JSON.stringify({ first, final, exceptions }, null, 2),
    );
  } finally {
    socket?.close();
    browser.kill();
  }
}
