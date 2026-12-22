// covers: DWA-CFG-004 (T-CFG-4), DWA-API-004, DWA-OPS-003 (T-OPS-3), DWA-DEP-004 (T-DEP-4), DWA-AUD-005 (T-AUD-4)
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Config, ConfigInvalid, parseConfigText, secretEnvNames } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { reloadConfig } from '../src/reload.js';
import { CH_A, FIXTURE_YAML } from './helpers.js';

void describe('SIGHUP reload (T-CFG-4)', () => {
  const current = parseConfigText(FIXTURE_YAML);
  void it('a good file replaces the configuration', () => {
    const lines: string[] = [];
    const next = reloadConfig('x', current, createLogger({ write: (l) => lines.push(l) }), () =>
      parseConfigText(FIXTURE_YAML.replace('max_message_length: 300', 'max_message_length: 100')));
    assert.equal(next.limits.maxMessageLength, 100);
    assert.match(lines[0] ?? '', /config_reloaded/);
  });
  void it('a change that needs a restart is refused as a whole', () => {
    const lines: string[] = [];
    const next = reloadConfig('x', current, createLogger({ write: (l) => lines.push(l) }), () =>
      parseConfigText(FIXTURE_YAML.replace('max_message_length: 300', 'max_message_length: 300, instance: other')));
    assert.equal(next, current);
    assert.match(lines[0] ?? '', /config_reload_needs_restart.*limits\.instance/);
  });
  void it('a bad file keeps the old one and logs the errors', () => {
    const lines: string[] = [];
    const next = reloadConfig('x', current, createLogger({ write: (l) => lines.push(l) }), () => {
      throw new ConfigInvalid([{ path: 'grafana.url', message: 'must not end with a slash' }]);
    });
    assert.equal(next, current);
    assert.match(lines[0] ?? '', /config_reload_failed.*grafana\.url/);
  });
});

void describe('SIGHUP reload and the HTTP API (T-CFG-4, DWA-CFG-004, DWA-API-004)', () => {
  const http = (over: (s: string) => string = (s) => s) => parseConfigText(FIXTURE_YAML + over(`
http:
  enabled: true
  port: 18080
  callers:
    ci-a:
      token_env: T_CI_A
      channel: ${CH_A}
      targets: [api, web]
      environments: [integ]
      max_duration: 1h
    ci-b:
      token_env: T_CI_B
      channel: ${CH_A}
      targets: [api]
      environments: [integ]
      max_duration: 1h
`));
  const current = http();
  const reload = (next: Config) => {
    const lines: string[] = [];
    const result = reloadConfig('x', current, createLogger({ write: (l) => lines.push(l) }), () => next);
    return { result, line: lines[0] ?? '' };
  };
  const refused = (next: Config, what: string) => {
    const r = reload(next);
    assert.equal(r.result, current, what);
    assert.match(r.line, /config_reload_needs_restart/);
    assert.ok(r.line.includes(what), `${what} in ${r.line}`);
  };
  void it('turning the API on or off, another address or port needs a restart', () => {
    refused(http((s) => s.replace('enabled: true', 'enabled: false')), 'http.enabled');
    refused(http((s) => s.replace('port: 18080', 'port: 18081')), 'http.port');
    refused(http((s) => s.replace('port: 18080', 'port: 18080\n  listen: "::1"')), 'http.listen');
  });
  void it('a caller that is added, or whose token variable changes, needs a restart', () => {
    refused(http((s) => s.replace('token_env: T_CI_B', 'token_env: T_CI_OTHER')), 'http.callers.ci-b');
    refused(
      http((s) => `${s}    ci-c:\n      token_env: T_CI_C\n      channel: ${CH_A}\n      targets: [api]\n      environments: [integ]\n      max_duration: 1h\n`),
      'http.callers.ci-c',
    );
  });
  void it('a removed caller and a changed scope are applied', () => {
    const removed = http((s) => s.replace(/ {4}ci-b:[\s\S]*$/, ''));
    assert.equal(reload(removed).result, removed);
    assert.equal(removed.http.callers.has('ci-b'), false);
    const scoped = http((s) => s.replace('targets: [api, web]', 'targets: [api]').replace(/max_duration: 1h/, 'max_duration: 2h'));
    const r = reload(scoped);
    assert.equal(r.result, scoped);
    assert.match(r.line, /config_reloaded/);
  });
  void it('the caller tokens are redacted from every log line', () => {
    const names = secretEnvNames(current);
    assert.ok(names.includes('T_CI_A') && names.includes('T_CI_B'));
    const lines: string[] = [];
    const log = createLogger({ write: (l) => lines.push(l), secrets: () => ['callertoken-0123456789abcdefghijklmnopq'] });
    log.log('info', 'x', { detail: 'got callertoken-0123456789abcdefghijklmnopq here' });
    assert.ok(!(lines[0] ?? '').includes('callertoken'));
  });
});

void describe('log lines (T-OPS-3, T-DEP-4, T-AUD-4)', () => {
  void it('every line is JSON with time, level, event; secrets and token shapes are redacted', () => {
    const lines: string[] = [];
    const file: string[] = [];
    const log = createLogger({
      write: (l) => lines.push(l),
      auditFile: '/var/log/x',
      appendFile: (_p, l) => file.push(l),
      secrets: () => ['super-secret-grafana-token'],
    });
    log.log('error', 'grafana_unavailable', { error: new Error('auth failed for super-secret-grafana-token'), header: 'Authorization: Bearer abc.def' });
    log.audit('start', { message: `use ${'xap' + 'p-1-A0123-4567'} now` });
    for (const l of lines) {
      const o = JSON.parse(l) as Record<string, unknown>;
      assert.ok(typeof o.time === 'string' && typeof o.level === 'string' && typeof o.event === 'string');
    }
    const all = lines.join('\n');
    assert.doesNotMatch(all, /super-secret-grafana-token|Bearer abc|xapp-1/);
    assert.equal(file.length, 1);
    assert.equal(file[0], lines[1]);
  });

  void it('redaction works on the values: a quote or backslash keeps the line valid JSON (T-AUD-1, T-DEP-4)', () => {
    const lines: string[] = [];
    const log = createLogger({ write: (l) => lines.push(l), secrets: () => ['sec"ret\\key'] });
    log.audit('start', { message: 'rollout Bearer x" done', other: 'Bearer y\\ then sec"ret\\key' });
    log.log('error', 'grafana_unavailable', { error: new Error('Bearer z" and sec"ret\\key') });
    assert.equal(lines.length, 2);
    const [a, b] = lines.map((l) => JSON.parse(l) as Record<string, any>);
    assert.equal(a?.message, 'rollout Bearer REDACTED done');
    assert.equal(a?.other, 'Bearer REDACTED then REDACTED');
    assert.equal(b?.error.message, 'Bearer REDACTED and REDACTED');
    assert.equal(a?.audit, true);
  });
});
