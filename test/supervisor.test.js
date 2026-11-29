import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Service } from '../src/supervisor.js';

const quiet = { info() {}, warn() {}, error() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('restarts a crashing process and reports why', async () => {
  const s = new Service({ name: 't', command: process.execPath, args: ['-e', 'console.log("boom"); process.exit(3)'], log: quiet });
  s.backoffMs = 25; // first restart after 50ms
  s.start();
  await wait(400);
  await s.stop();
  assert.ok(s.restarts >= 1, `restarts=${s.restarts}`);
  assert.equal(s.state, 'stopped');
});

test('reports the exit reason with the last log line while restarting', async () => {
  const s = new Service({ name: 't', command: process.execPath, args: ['-e', 'console.error("no such device"); process.exit(1)'], log: quiet });
  s.start();
  await wait(300);
  assert.equal(s.status().state, 'restarting');
  assert.match(s.status().message, /exited with code 1: no such device/);
  await s.stop();
});

test('waits while the precondition is unmet', async () => {
  let ready = false;
  const s = new Service({
    name: 't',
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 10000)'],
    precondition: () => (ready ? null : 'waiting for device'),
    log: quiet,
  });
  s.start();
  await wait(50);
  assert.deepEqual([s.status().state, s.status().message], ['waiting', 'waiting for device']);
  ready = true;
  await wait(2300);
  assert.equal(s.status().state, 'running');
  assert.ok(s.status().pid);
  await s.stop();
  assert.equal(s.status().state, 'stopped');
});

test('config errors stop without retrying', async () => {
  const s = new Service({ name: 't', command: 'x', args: () => { throw new Error('bad config'); }, log: quiet });
  s.start();
  await wait(20);
  assert.deepEqual([s.status().state, s.status().message], ['error', 'bad config']);
});

test('missing binary is reported', async () => {
  const s = new Service({ name: 't', command: '/nonexistent/binary', args: [], log: quiet });
  s.start();
  await wait(100);
  assert.equal(s.status().message, '/nonexistent/binary not found');
  await s.stop();
});

test('passes extra environment variables to the child', async () => {
  const lines = [];
  const s = new Service({
    name: 't', command: process.execPath, args: ['-e', 'console.log(process.env.ROKUWEB_TEST)'],
    env: { ROKUWEB_TEST: 'hello' }, log: { ...quiet, info: (l) => lines.push(l) },
  });
  s.start();
  await wait(300);
  await s.stop();
  assert.ok(lines.includes('[t] hello'), lines.join('\n'));
});
