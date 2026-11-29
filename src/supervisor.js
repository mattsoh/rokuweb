// Minimal process supervisor: runs a child process and restarts it with backoff.

import { spawn } from 'node:child_process';
import readline from 'node:readline';

export class Service {
  /**
   * @param {object} opts
   * @param {string} opts.name
   * @param {string} opts.command
   * @param {string[] | (() => string[])} opts.args
   * @param {() => (string | null | Promise<string | null>)} [opts.precondition]
   *   Return null when ready to start, or a message describing what we're waiting for.
   * @param {(line: string) => boolean} [opts.filterLog] Return false to drop a log line.
   * @param {Record<string, string>} [opts.env] Extra environment variables for the child.
   */
  constructor({ name, command, args, precondition, filterLog, env = {}, log }) {
    Object.assign(this, { name, command, args, precondition, filterLog, env, log });
    this.state = 'stopped';
    this.message = '';
    this.restarts = 0;
    this.child = null;
    this.timer = null;
    this.stopping = false;
    this.backoffMs = 1000;
    this.recent = [];
  }

  start() {
    this.stopping = false;
    this.#launch();
  }

  async #launch() {
    if (this.stopping) return;
    this.timer = null;

    if (this.precondition) {
      const waiting = await this.precondition();
      if (waiting) {
        if (this.state !== 'waiting' || this.message !== waiting) this.log.warn(`[${this.name}] ${waiting}`);
        this.#set('waiting', waiting);
        this.timer = setTimeout(() => this.#launch(), 2000);
        return;
      }
    }

    let args;
    try {
      args = typeof this.args === 'function' ? this.args() : this.args;
    } catch (err) {
      this.#set('error', err.message);
      this.log.error(`[${this.name}] ${err.message}`);
      return; // configuration error: don't retry
    }

    const startedAt = Date.now();
    const child = spawn(this.command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...this.env } });
    this.child = child;
    this.#set('running', '');
    this.since = startedAt;

    for (const stream of [child.stdout, child.stderr]) {
      readline.createInterface({ input: stream }).on('line', (line) => {
        if (this.filterLog && !this.filterLog(line)) return;
        this.recent.push(line);
        if (this.recent.length > 20) this.recent.shift();
        this.log.info(`[${this.name}] ${line}`);
      });
    }

    child.on('error', (err) => {
      // A spawn failure never emits 'exit', so forget the child here.
      if (child.pid === undefined) this.child = null;
      this.#set('error', err.code === 'ENOENT' ? `${this.command} not found` : err.message);
      this.log.error(`[${this.name}] failed to start: ${err.message}`);
    });

    child.on('exit', (code, signal) => {
      this.child = null;
      if (this.stopping) {
        this.#set('stopped', '');
        return;
      }
      // Reset backoff if it ran for a while; otherwise back off up to 30s.
      this.backoffMs = Date.now() - startedAt > 30_000 ? 1000 : Math.min(this.backoffMs * 2, 30_000);
      const why = signal ? `killed by ${signal}` : `exited with code ${code}`;
      const last = this.recent.at(-1);
      this.#set('restarting', `${why}${last ? `: ${last}` : ''}`);
      this.log.warn(`[${this.name}] ${why}; restarting in ${this.backoffMs / 1000}s`);
      this.restarts += 1;
      this.timer = setTimeout(() => this.#launch(), this.backoffMs);
    });
  }

  #set(state, message) {
    this.state = state;
    this.message = message;
  }

  stop(timeoutMs = 3000) {
    this.stopping = true;
    clearTimeout(this.timer);
    const child = this.child;
    if (!child) {
      this.#set('stopped', '');
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.once('exit', () => {
        clearTimeout(kill);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  status() {
    return {
      state: this.state,
      message: this.message || undefined,
      pid: this.child?.pid,
      since: this.state === 'running' && this.since ? new Date(this.since).toISOString() : undefined,
      restarts: this.restarts,
    };
  }
}
