// covers: DWA-API-001..014 (T-API-1..13), DWA-SLK-001 (T-SLK-2), DWA-LIM-004 (per-caller), DWA-ST-006 (u field)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { describe, it } from 'node:test';
import {
  API_STATUS,
  type ApiDeps,
  ApiTokenError,
  handleApi,
  loadApiTokens,
  MAX_BODY_BYTES,
  startApiServer,
} from '../src/api.js';
import { type Config, parseConfigText } from '../src/config.js';
import { GrafanaError } from '../src/grafana.js';
import { FailureCounter } from '../src/memory.js';
import { parseMarker } from '../src/marker.js';
import { audits, CH_A, CH_B, FIXTURE_YAML, makeHarness, STRANGER, USER } from './helpers.js';

const TOKENS: Record<string, string> = {
  T_CI_API: 'api-token-0123456789abcdefghijklmnopqrstuv',
  T_CI_ALL: 'all-token-0123456789abcdefghijklmnopqrstuv',
  T_CI_B: 'bee-token-0123456789abcdefghijklmnopqrstuv',
};
const API_TOKEN = TOKENS.T_CI_API ?? '';
const ALL_TOKEN = TOKENS.T_CI_ALL ?? '';
const B_TOKEN = TOKENS.T_CI_B ?? '';

/** Callers: ci-api (api, integ, 1h), ci-all (api, web, integ, prod, 3h), ci-b (channel B, app, prod, 3h). */
const HTTP_YAML = `
http:
  enabled: true
  listen: 127.0.0.1
  port: 18080
  callers:
    ci-api:
      token_env: T_CI_API
      channel: ${CH_A}
      targets: [api]
      environments: [integ]
      max_duration: 1h
    ci-all:
      token_env: T_CI_ALL
      channel: ${CH_A}
      targets: [api, web]
      environments: [integ, prod]
      max_duration: 3h
    ci-b:
      token_env: T_CI_B
      channel: ${CH_B}
      targets: [app]
      environments: [prod]
      max_duration: 3h
`;

const apiConfig = (extra = '', base = FIXTURE_YAML): Config => parseConfigText(base + HTTP_YAML + extra);

function makeApi(opts: { config?: Config; markerKey?: Buffer } = {}) {
  const config = opts.config ?? apiConfig();
  const h = makeHarness(opts.markerKey === undefined ? { config } : { config, markerKey: opts.markerKey });
  const live = { config };
  const failures = new FailureCounter(20, 60_000, () => h.clock.t);
  const deps: ApiDeps = {
    config: () => live.config,
    app: h.app,
    log: h.deps.log,
    tokens: loadApiTokens(config, TOKENS),
    failures,
    now: () => h.clock.t,
  };
  const call = async (method: string, path: string, o: { token?: string | null; body?: unknown; raw?: string; type?: string | null; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...o.headers };
    const token = o.token === undefined ? API_TOKEN : o.token;
    if (token !== null && headers.authorization === undefined) headers.authorization = `Bearer ${token}`;
    const text = o.raw ?? (o.body === undefined ? '' : JSON.stringify(o.body));
    const type = o.type === undefined ? 'application/json' : o.type;
    if (type !== null && (text !== '' || method === 'POST')) headers['content-type'] = type;
    const r = await handleApi(deps, { method, url: path, headers, body: Buffer.from(text, 'utf8') });
    return { status: r.status, headers: r.headers, text: r.body, json: JSON.parse(r.body) as Record<string, any> };
  };
  const start = (body: unknown, token: string | null = API_TOKEN) => call('POST', '/v1/windows', { body, token });
  const end = (id: string, token: string | null = API_TOKEN) => call('DELETE', `/v1/windows/${id}`, { token });
  return { h, live, deps, call, start, end, failures };
}

const GOOD = { targets: ['api'], duration: '30m' };

void describe('the API is off unless enabled (T-API-1, DWA-API-001)', () => {
  void it('the default configuration has no http block: disabled, no callers, no listener', async () => {
    const config = parseConfigText(FIXTURE_YAML);
    assert.equal(config.http.enabled, false);
    assert.equal(config.http.callers.size, 0);
    const h = makeHarness({ config });
    const server = await startApiServer(config, { config: () => config, app: h.app, log: h.deps.log, tokens: new Map(), failures: new FailureCounter() });
    assert.equal(server, undefined);
  });
  void it('enabled: false with callers is validated but starts no listener and needs no token', async () => {
    const config = parseConfigText(FIXTURE_YAML + HTTP_YAML.replace('enabled: true', 'enabled: false'));
    assert.equal(config.http.callers.size, 3);
    const h = makeHarness({ config });
    assert.equal(await startApiServer(config, { config: () => config, app: h.app, log: h.deps.log, tokens: new Map(), failures: new FailureCounter() }), undefined);
  });
  void it('a bad block is an error even when disabled', () => {
    assert.throws(() => parseConfigText(FIXTURE_YAML + HTTP_YAML.replace('enabled: true', 'enabled: false').replace('listen: 127.0.0.1', 'listen: 0.0.0.0')), /http\.listen/);
  });
});

void describe('configuration of the API (T-API-2, T-API-6; DWA-API-002, 005)', () => {
  const yaml = (over: (s: string) => string) => () => parseConfigText(FIXTURE_YAML + over(HTTP_YAML));
  for (const bad of ['0.0.0.0', '::', 'localhost', '192.0.2.10', '198.51.100.7', '::ffff:127.0.0.1', '127.0.0', 'example.org', '[::1]']) {
    void it(`listen ${bad} is refused`, () => {
      assert.throws(yaml((s) => s.replace('listen: 127.0.0.1', `listen: "${bad}"`)), /http\.listen: must be a loopback address/);
    });
  }
  for (const good of ['127.0.0.1', '127.1.2.3', '::1']) {
    void it(`listen ${good} loads`, () => {
      assert.equal(yaml((s) => s.replace('listen: 127.0.0.1', `listen: "${good}"`))().http.listen, good);
    });
  }
  void it('an enabled API needs a port in range and a caller', () => {
    assert.throws(yaml((s) => s.replace('  port: 18080\n', '')), /http\.port: is required/);
    assert.throws(yaml((s) => s.replace('port: 18080', 'port: 0')), /http\.port: must be between/);
    assert.throws(yaml((s) => s.replace('port: 18080', 'port: 70000')), /http\.port: must be between/);
    assert.throws(() => parseConfigText(`${FIXTURE_YAML}\nhttp: {enabled: true, port: 8080}\n`), /http\.callers: http\.enabled needs at least one caller/);
  });
  const rows: [string, (s: string) => string, RegExp][] = [
    ['name with an uppercase letter', (s) => s.replace('ci-api:', 'Ci-api:'), /caller names are lowercase: write "ci-api"/],
    ['name longer than 15 characters', (s) => s.replace('ci-api:', 'a234567890123456:'), /must match \[a-z\]\[a-z0-9-\]\{0,14\}/],
    ['name that starts with a digit', (s) => s.replace('ci-api:', '1ci:'), /must match/],
    ['unknown channel', (s) => s.replace(`channel: ${CH_A}\n      targets: [api]`, 'channel: C0NOSUCH01\n      targets: [api]'), /is not a configured channel/],
    ['target that the channel lacks', (s) => s.replace('targets: [api]', 'targets: [nosuch]'), /"nosuch" is not a target of channel/],
    ['target of another channel', (s) => s.replace('targets: [api]', 'targets: [app]'), /"app" is not a target of channel/],
    ['target listed twice', (s) => s.replace('targets: [api]', 'targets: [api, api]'), /target "api" is listed twice/],
    ['target with an uppercase letter', (s) => s.replace('targets: [api]', 'targets: [API]'), /target names are lowercase: write "api"/],
    ['environment that the channel lacks', (s) => s.replace('environments: [integ]', 'environments: [stage]'), /"stage" is not an environment of channel/],
    ['environment listed twice', (s) => s.replace('environments: [integ]', 'environments: [integ, integ]'), /environment "integ" is listed twice/],
    ['environment with an uppercase letter', (s) => s.replace('environments: [integ]', 'environments: [INTEG]'), /environment names are lowercase: write "integ"/],
    ['two callers with one token variable', (s) => s.replace('token_env: T_CI_ALL', 'token_env: T_CI_API'), /already the token of caller "ci-api"/],
    ['max_duration below min_duration', (s) => s.replace('max_duration: 1h', 'max_duration: 1m'), /max_duration is below min_duration/],
    ['max_starts_per_hour of 0', (s) => s.replace('max_duration: 1h', 'max_duration: 1h\n      max_starts_per_hour: 0'), /max_starts_per_hour/],
    ['max_starts_per_hour above 100', (s) => s.replace('max_duration: 1h', 'max_duration: 1h\n      max_starts_per_hour: 101'), /max_starts_per_hour/],
    ['max_starts_per_hour that is not an integer', (s) => s.replace('max_duration: 1h', 'max_duration: 1h\n      max_starts_per_hour: 1.5'), /max_starts_per_hour/],
    ['an empty target list', (s) => s.replace('targets: [api]', 'targets: []'), /targets/],
    ['a missing max_duration', (s) => s.replace('      max_duration: 1h\n', ''), /max_duration/],
    ['a missing environments list', (s) => s.replace('      environments: [integ]\n', ''), /environments/],
    ['a key that does not exist', (s) => s.replace('max_duration: 1h', 'max_duration: 1h\n      admin: true'), /admin/],
    ['a token written into the file', (s) => s.replace('token_env: T_CI_API', 'token: abc'), /secret keys are not allowed/],
  ];
  for (const [name, mutate, pattern] of rows) {
    void it(`refuses ${name}`, () => { assert.throws(yaml(mutate), pattern); });
  }
  void it('a caller cap above the global cap loads (the lowest cap applies per request)', () => {
    assert.equal(yaml((s) => s.replace('max_duration: 1h', 'max_duration: 99h'))().http.callers.get('ci-api')?.maxDuration, 99 * 60);
  });
});

void describe('tokens (T-API-5; DWA-API-004)', () => {
  const config = apiConfig();
  void it('loads one digest per caller', () => {
    const t = loadApiTokens(config, TOKENS);
    assert.deepEqual([...t.keys()], ['ci-api', 'ci-all', 'ci-b']);
    assert.ok([...t.values()].every((d) => d.length === 32));
  });
  const refuse = (env: NodeJS.ProcessEnv, pattern: RegExp) => {
    assert.throws(() => loadApiTokens(config, env), (e: unknown) => e instanceof ApiTokenError && pattern.test(e.message));
  };
  void it('refuses an unset, empty, short or malformed token and a token that two callers share', () => {
    const unset: Record<string, string> = { ...TOKENS };
    delete unset.T_CI_API;
    refuse(unset, /T_CI_API is not set/);
    refuse({ ...TOKENS, T_CI_API: '' }, /T_CI_API is not set/);
    refuse({ ...TOKENS, T_CI_API: 'short' }, /T_CI_API must hold 32 to 512 characters/);
    refuse({ ...TOKENS, T_CI_API: 'a'.repeat(513) }, /T_CI_API must hold 32 to 512 characters/);
    refuse({ ...TOKENS, T_CI_API: `${'a'.repeat(40)} ` }, /T_CI_API must hold 32 to 512 characters of/);
    refuse({ ...TOKENS, T_CI_ALL: TOKENS.T_CI_API }, /T_CI_ALL holds the same token as caller ci-api/);
  });
  void it('a token of exactly 512 characters loads and authenticates; 513 is refused at start', async () => {
    const long = 'k'.repeat(512);
    const a = makeApi();
    a.deps.tokens = loadApiTokens(config, { ...TOKENS, T_CI_API: long });
    assert.equal((await a.start(GOOD, long)).status, 201);
    assert.throws(() => loadApiTokens(config, { ...TOKENS, T_CI_API: `${long}k` }), /32 to 512 characters/);
  });
  void it('reports every problem at once and never prints a token value', () => {
    try {
      loadApiTokens(config, { T_CI_API: 'short-secret-value', T_CI_ALL: 'x' });
      assert.fail('should throw');
    } catch (e) {
      assert.ok(e instanceof ApiTokenError);
      assert.equal(e.problems.length, 3);
      assert.doesNotMatch(e.message, /short-secret-value/);
    }
  });
});

void describe('authentication (T-API-5; DWA-API-003, 004, 014)', () => {
  void it('every way of failing gives one and the same 401, with no detail about why', async () => {
    const a = makeApi();
    const answers = [
      await a.call('POST', '/v1/windows', { token: null, body: GOOD }),
      await a.call('POST', '/v1/windows', { token: null, body: GOOD, headers: { authorization: `Basic ${API_TOKEN}` } }),
      await a.call('POST', '/v1/windows', { token: null, body: GOOD, headers: { authorization: 'Bearer' } }),
      await a.call('POST', '/v1/windows', { token: null, body: GOOD, headers: { authorization: `Bearer ${API_TOKEN} extra` } }),
      await a.call('POST', '/v1/windows', { token: 'wrong-token-0123456789abcdefghijklmnopqrstuv', body: GOOD }),
      await a.call('POST', `/v1/windows?token=${API_TOKEN}`, { token: null, body: GOOD }),
      await a.call('POST', '/v1/windows', { token: `${API_TOKEN}x`, body: GOOD }),
      await a.call('POST', '/v1/windows', { token: API_TOKEN.slice(0, -1), body: GOOD }),
    ];
    for (const r of answers) {
      assert.equal(r.status, 401);
      assert.equal(r.text, answers[0]?.text);
      assert.equal(r.headers['WWW-Authenticate'], 'Bearer');
      assert.deepEqual(r.json, { error: 'unauthorized', detail: 'authentication failed' });
    }
    assert.equal(a.h.grafana.calls.length, 0);
    assert.equal(a.h.slack.posts.length, 0);
  });
  void it('a valid token works, and the scheme is not case-sensitive', async () => {
    const a = makeApi();
    const r = await a.call('POST', '/v1/windows', { token: null, body: GOOD, headers: { authorization: `bearer ${API_TOKEN}` } });
    assert.equal(r.status, 201);
  });
  void it('each token is its own caller, shown under its own name', async () => {
    const a = makeApi();
    assert.equal((await a.start(GOOD, API_TOKEN)).status, 201);
    assert.equal((await a.start({ targets: ['web'], duration: '30m', env: 'prod' }, ALL_TOKEN)).status, 201);
    const users = audits(a.h.lines, 'start').map((l) => l.user);
    assert.deepEqual(users, ['@ci-api', '@ci-all']);
    // The caller's token does not carry the scope of another caller.
    assert.equal((await a.start({ targets: ['web'], duration: '30m', env: 'integ' }, API_TOKEN)).json.error, 'target_not_allowed');
  });
  void it('a caller that a reload removed is refused at once, and counts as a failed authentication', async () => {
    const a = makeApi();
    a.live.config = parseConfigText(FIXTURE_YAML + HTTP_YAML.replace(/ {4}ci-api:[\s\S]*? {4}ci-all:/, '    ci-all:'));
    assert.equal(a.live.config.http.callers.has('ci-api'), false);
    const r = await a.start(GOOD);
    assert.equal(r.status, 401);
    assert.equal(audits(a.h.lines, 'api_unauthorized').length, 1);
  });
  void it('a reload applies a changed scope to the next request', async () => {
    const a = makeApi();
    assert.equal((await a.start({ ...GOOD, duration: '90m' })).json.error, 'duration_too_long');
    a.live.config = parseConfigText(FIXTURE_YAML + HTTP_YAML.replace('max_duration: 1h', 'max_duration: 2h'));
    assert.equal((await a.start({ ...GOOD, duration: '90m' })).status, 201);
  });
});

void describe('routes and bodies (T-API-3, T-API-4; DWA-API-003, 009)', () => {
  void it('an unauthenticated request learns nothing about the routes', async () => {
    const a = makeApi();
    for (const [m, p] of [['GET', '/'], ['POST', '/v1/windows'], ['GET', '/v1/windows'], ['DELETE', '/v1/windows/abcdefgh'], ['POST', '/nosuch']] as const) {
      const r = await a.call(m, p, { token: null });
      assert.equal(r.status, 401, `${m} ${p}`);
    }
  });
  void it('an authenticated caller gets 404 for another path and 405 with Allow for another method', async () => {
    const a = makeApi();
    assert.equal((await a.call('GET', '/')).json.error, 'not_found');
    assert.equal((await a.call('GET', '/v2/windows')).status, 404);
    const get = await a.call('GET', '/v1/windows');
    assert.deepEqual([get.status, get.headers.Allow, get.json.error], [405, 'POST', 'method_not_allowed']);
    const post = await a.call('POST', '/v1/windows/abcdefgh', { body: {} });
    assert.deepEqual([post.status, post.headers.Allow], [405, 'DELETE']);
    assert.equal((await a.call('PUT', '/v1/windows')).status, 405);
  });
  void it('every answer is JSON and closes the connection', async () => {
    const a = makeApi();
    for (const r of [await a.start(GOOD), await a.start(GOOD), await a.call('GET', '/x'), await a.call('GET', '/x', { token: null })]) {
      assert.match(r.headers['Content-Type'] ?? '', /^application\/json/);
      assert.equal(r.headers.Connection, 'close');
      assert.equal(typeof r.json, 'object');
    }
  });
  void it('a body that is not JSON, not UTF-8, not an object or has a wrong type is bad_request; a wrong content type is 415', async () => {
    const a = makeApi();
    const bad = async (raw: string | Buffer) => {
      const r = await handleApi(a.deps, { method: 'POST', url: '/v1/windows', headers: { authorization: `Bearer ${API_TOKEN}`, 'content-type': 'application/json' }, body: Buffer.from(raw) });
      return { status: r.status, json: JSON.parse(r.body) as Record<string, any> };
    };
    for (const raw of ['', '{', 'null', '[]', '"x"', '{"targets":"api","duration":"30m"}', '{"targets":["api"],"duration":30}', '{"targets":[],"duration":"30m"}', '{"duration":"30m"}', '{"targets":["api"],"duration":"30m","env":1}', '{"targets":["api"],"duration":"30m","message":5}']) {
      const r = await bad(raw);
      assert.deepEqual([r.status, r.json.error], [400, 'bad_request'], raw);
    }
    const utf8 = await bad(Buffer.from([0x7b, 0xff, 0x7d]));
    assert.equal(utf8.json.detail, 'the body is not valid UTF-8');
    const many = await a.start({ targets: Array.from({ length: 51 }, () => 'api'), duration: '30m' });
    assert.equal(many.json.error, 'bad_request');
    assert.equal((await a.call('POST', '/v1/windows', { body: GOOD, type: 'text/plain' })).status, 415);
    assert.equal((await a.call('POST', '/v1/windows', { body: GOOD, type: null })).status, 415);
    assert.equal((await a.call('POST', '/v1/windows', { body: GOOD, type: 'application/json; charset=utf-8' })).status, 201);
    assert.equal(a.h.grafana.creates.length, 1);
  });
  void it('the channel is never part of a request', async () => {
    const a = makeApi();
    const r = await a.start({ ...GOOD, channel: CH_B });
    assert.deepEqual([r.status, r.json.error, r.json.detail], [400, 'bad_request', 'unknown member (allowed: targets, env, duration, message)']);
    assert.equal(a.h.slack.posts.length, 0);
  });
  void it('a request that is not echoed back: the detail never contains the body', async () => {
    const a = makeApi();
    const r = await a.start({ targets: ['api'], duration: 'secret-looking-value' });
    assert.doesNotMatch(r.text, /secret-looking-value/);
  });
});

void describe('the checks of a start, in order (T-API-7; DWA-API-006)', () => {
  const code = async (a: ReturnType<typeof makeApi>, body: unknown, token = API_TOKEN): Promise<string> => String((await a.start(body, token)).json.error);
  void it('env_required: several environments and none named; the channel default does not apply', async () => {
    const a = makeApi();
    assert.equal(await code(a, { targets: ['api'], duration: '30m' }, ALL_TOKEN), 'env_required');
    assert.equal((await a.start({ targets: ['api'], duration: '30m' }, ALL_TOKEN)).status, 422);
  });
  void it('one environment is implied', async () => {
    const a = makeApi();
    const r = await a.start(GOOD);
    assert.equal(r.status, 201);
    assert.equal(r.json.env, 'integ');
    const b = await a.start({ targets: ['app'], duration: '30m' }, B_TOKEN);
    assert.equal(b.json.env, 'prod');
  });
  void it('env_not_allowed: an environment outside the list and one that does not exist look the same', async () => {
    const a = makeApi();
    const prod = await a.start({ ...GOOD, env: 'prod' });
    const stage = await a.start({ ...GOOD, env: 'stage' });
    assert.equal(prod.status, 403);
    assert.equal(prod.json.error, 'env_not_allowed');
    assert.equal(prod.text, stage.text);
  });
  void it('target_not_allowed: a target outside the list, of another channel, or nonexistent look the same', async () => {
    const a = makeApi();
    const texts = [
      await a.start({ targets: ['web'], duration: '30m' }),
      await a.start({ targets: ['app'], duration: '30m' }),
      await a.start({ targets: ['nosuch'], duration: '30m' }),
      await a.start({ targets: ['api', 'web'], duration: '30m' }),
    ];
    for (const r of texts) {
      assert.equal(r.status, 403);
      assert.equal(r.text, texts[0]?.text);
    }
    assert.equal(a.h.grafana.calls.length, 0);
  });
  void it('names ignore case and a repeated target counts once', async () => {
    const a = makeApi();
    const r = await a.start({ targets: ['API', 'api'], env: 'INTEG', duration: '30M' });
    assert.equal(r.status, 201);
    assert.deepEqual(r.json.targets, ['api']);
    assert.equal(a.h.grafana.creates.length, 1);
  });
  void it('duration_invalid, duration_too_short and duration_too_long', async () => {
    const a = makeApi();
    for (const d of ['', '90', 'abc', '1d', '３０m', '-5m', '1h 30m']) assert.equal(await code(a, { ...GOOD, duration: d }), 'duration_invalid', JSON.stringify(d));
    assert.equal(await code(a, { ...GOOD, duration: '3m' }), 'duration_too_short');
    assert.equal(await code(a, { ...GOOD, duration: '0m' }), 'duration_too_short');
    const long = await a.start({ ...GOOD, duration: '61m' });
    assert.deepEqual([long.status, long.json.error, long.json.detail], [422, 'duration_too_long', 'the maximum for this caller here is 60 minutes']);
    assert.equal((await a.start({ ...GOOD, duration: '1h' })).status, 201);
  });
  void it('the duration cap is the lowest of the caller, global, channel and environment caps', async () => {
    const config = apiConfig('', FIXTURE_YAML.replace('max_duration: 4h', 'max_duration: 4h').replace('    default_environment: integ', '    default_environment: integ\n    env_max_duration: {prod: 45m}'));
    const a = makeApi({ config });
    // caller 3h, global 4h, channel B 2h
    assert.equal((await a.start({ targets: ['app'], duration: '121m' }, B_TOKEN)).json.detail, 'the maximum for this caller here is 120 minutes');
    // caller 3h, global 4h, env cap 45m for prod in channel A
    assert.equal((await a.start({ targets: ['api'], env: 'prod', duration: '46m' }, ALL_TOKEN)).json.detail, 'the maximum for this caller here is 45 minutes');
    assert.equal((await a.start({ targets: ['api'], env: 'integ', duration: '3h' }, ALL_TOKEN)).status, 201);
    // the global cap, below the caller's cap
    const tight = makeApi({ config: apiConfig('', FIXTURE_YAML.replace('max_duration: 4h', 'max_duration: 2h')) });
    assert.equal((await tight.start({ targets: ['api'], env: 'integ', duration: '150m' }, ALL_TOKEN)).json.detail, 'the maximum for this caller here is 120 minutes');
  });
  void it('message_too_long counts code points after the clean-up', async () => {
    const a = makeApi();
    assert.equal(await code(a, { ...GOOD, message: 'x'.repeat(301) }), 'message_too_long');
    assert.equal((await a.start({ ...GOOD, message: 'x'.repeat(300) })).status, 201);
  });
  void it('the first failing check wins: body, env, target, duration, message', async () => {
    const a = makeApi();
    const all = { targets: ['web'], env: 'prod', duration: 'zz', message: 'x'.repeat(999) };
    assert.equal(await code(a, { ...all, extra: 1 }), 'bad_request');
    assert.equal(await code(a, all), 'env_not_allowed');
    assert.equal(await code(a, { ...all, env: 'integ' }), 'target_not_allowed');
    assert.equal(await code(a, { ...all, env: 'integ', targets: ['api'] }), 'duration_invalid');
    assert.equal(await code(a, { ...all, env: 'integ', targets: ['api'], duration: '30m' }), 'message_too_long');
  });
  void it('the message is cleaned like a typed one and escaped in Slack', async () => {
    const a = makeApi();
    const r = await a.start({ ...GOOD, message: 'a‮b\nc <!channel> {$X}' });
    assert.equal(r.status, 201);
    assert.match(a.h.slack.posts[0]?.text ?? '', /> a b c &lt;!channel&gt; \{\$X\}/);
    assert.match(a.h.grafana.creates[0]?.comment ?? '', / \| a b c <!channel> \(X\)$/);
  });
});

void describe('a start is the same as /deploy start (T-API-8; DWA-API-007)', () => {
  void it('same silences, announcement and audit line as a slash start, apart from the actor', async () => {
    const slash = makeHarness({ config: apiConfig() });
    await slash.run('start 30m INTEG api -- release 2.4');
    const a = makeApi();
    const r = await a.start({ ...GOOD, message: 'release 2.4' });
    assert.equal(r.status, 201);
    assert.deepEqual(a.h.grafana.creates[0]?.matchers, slash.grafana.creates[0]?.matchers);
    assert.equal(a.h.grafana.creates[0]?.endsAt.toISOString(), slash.grafana.creates[0]?.endsAt.toISOString());
    assert.equal(a.h.grafana.creates[0]?.startsAt.toISOString(), slash.grafana.creates[0]?.startsAt.toISOString());
    const norm = (s: string) => s.replace(/ u=\S+ /, ' u=X ').replace(/w=\S+/, 'w=W').replace(/ ts=\S+/, ' ts=T');
    assert.equal(norm(a.h.grafana.creates[0]?.comment ?? ''), norm(slash.grafana.creates[0]?.comment ?? ''));
    const text = (s: string) => s.replace(/<@U0EXAMPLE01>|\*ci-api\* \(API\)/, 'WHO').replace(/`\w{8}`/g, '`W`');
    assert.equal(text(a.h.slack.lastUpdate()), text(slash.slack.lastUpdate()));
    assert.equal(a.h.timers.pending.size, slash.timers.pending.size);
    const audit = audits(a.h.lines, 'start')[0];
    const slashAudit = audits(slash.lines, 'start')[0];
    assert.equal(audit?.via, 'api');
    assert.equal(slashAudit?.via, undefined);
    assert.deepEqual({ ...audit, via: undefined, user: undefined, time: undefined, window: undefined, ts: undefined, silences: undefined }, { ...slashAudit, via: undefined, user: undefined, time: undefined, window: undefined, ts: undefined, silences: undefined });
  });
  void it('the response, the marker, the announcement and createdBy name the caller', async () => {
    const a = makeApi();
    const r = await a.start(GOOD);
    assert.equal(r.status, 201);
    assert.match(r.json.window, /^[a-z2-7]{8}$/);
    assert.equal(r.headers.Location, `/v1/windows/${String(r.json.window)}`);
    assert.deepEqual(r.json.targets, ['api']);
    assert.equal(r.json.status, 'active');
    assert.equal(r.json.starts_at, '2026-01-15T10:00:00.000Z');
    assert.equal(r.json.ends_at, '2026-01-15T10:30:00.000Z');
    const create = a.h.grafana.creates[0];
    assert.equal(create?.createdBy, 'api:ci-api');
    assert.match(create?.comment ?? '', / u=@ci-api ts=/);
    assert.match(a.h.slack.lastUpdate(), /started by \*ci-api\* \(API\)/);
    assert.doesNotMatch(a.h.slack.lastUpdate(), /<@/);
    assert.equal(audits(a.h.lines, 'start')[0]?.user, '@ci-api');
  });
  void it('the marker of an API window parses, with and without a signing key, and a forged caller field does not', async () => {
    for (const key of [undefined, Buffer.alloc(32, 7)]) {
      const a = makeApi(key === undefined ? {} : { markerKey: key });
      await a.start(GOOD);
      const comment = a.h.grafana.creates[0]?.comment ?? '';
      const p = parseMarker(comment, 'dwa', key);
      assert.equal(p.kind, 'own');
      assert.equal(p.kind === 'own' ? p.marker.userId : '', '@ci-api');
      assert.equal(parseMarker(comment.replace('u=@ci-api', 'u=@Ci-api'), 'dwa', key).kind, 'foreign');
      if (key !== undefined) assert.equal(parseMarker(comment.replace('u=@ci-api', 'u=@ci-all'), 'dwa', key).kind, 'foreign');
    }
  });
  void it('a window opened over HTTP is listed, ended and blocking like any other', async () => {
    const a = makeApi();
    const r = await a.start(GOOD);
    await a.h.run('list');
    assert.match(a.h.slack.lastEphemeral(), new RegExp(`\`${String(r.json.window)}\` INTEG: API; .* by \\*ci-api\\* \\(API\\)`));
    await a.h.run('start 30m INTEG api');
    assert.match(a.h.slack.lastEphemeral(), /A window is already active for these targets in INTEG: .* by \*ci-api\* \(API\)/);
    await a.h.run('end INTEG api -- done');
    assert.equal(a.h.grafana.active().length, 0);
    assert.match(a.h.slack.posts.at(-1)?.text ?? '', /ended by <@U0EXAMPLE01>/);
  });
  void it('a window that a person opened blocks an API start: 409 with the id', async () => {
    const a = makeApi();
    await a.h.run('start 30m INTEG api');
    const r = await a.start(GOOD);
    assert.equal(r.status, 409);
    assert.equal(r.json.error, 'conflict');
    assert.equal(r.json.conflicting.length, 1);
    assert.equal(a.h.grafana.creates.length, 1);
    assert.equal(audits(a.h.lines, 'start_refused')[0]?.via, 'api');
  });
  void it('two simultaneous starts for one target: one opens, one gets 409', async () => {
    const a = makeApi();
    const [x, y] = await Promise.all([a.start(GOOD), a.start({ ...GOOD, duration: '45m' })]);
    assert.deepEqual([x.status, y.status].sort(), [201, 409]);
    assert.equal(a.h.grafana.active().length, 1);
  });
  void it('the reminder and the end-of-window timer are scheduled, and an end cancels both', async () => {
    const a = makeApi();
    const r = await a.start(GOOD);
    assert.equal(a.h.timers.pending.size, 2, 'the reminder and the end-of-window timer');
    await a.end(r.json.window);
    assert.equal(a.h.timers.pending.size, 0);
  });
  void it('a window over HTTP and one in Slack run side by side in two channels', async () => {
    const a = makeApi();
    assert.equal((await a.start({ targets: ['app'], duration: '30m' }, B_TOKEN)).status, 201);
    assert.equal((await a.start(GOOD)).status, 201);
    assert.equal(a.h.slack.posts.map((p) => p.channel).join(), `${CH_B},${CH_A}`);
  });
});

void describe('failures of a start map to their statuses (T-API-9; DWA-API-011)', () => {
  void it('Grafana down: 502 grafana_unavailable, nothing posted or created', async () => {
    const a = makeApi();
    a.h.grafana.listError = new GrafanaError('timeout', 'Grafana timed out');
    const r = await a.start(GOOD);
    assert.deepEqual([r.status, r.json.error], [502, 'grafana_unavailable']);
    assert.equal(a.h.slack.posts.length, 0);
    assert.equal(a.h.grafana.creates.length, 0);
  });
  void it('the announcement cannot be posted: 502 announcement_failed, no Grafana change', async () => {
    const a = makeApi();
    a.h.slack.failPost = () => 'not_in_channel';
    const r = await a.start(GOOD);
    assert.deepEqual([r.status, r.json.error], [502, 'announcement_failed']);
    assert.equal(a.h.grafana.creates.length, 0);
  });
  void it('every silence rejected: rolled back, 502 window_failed with the window and status', async () => {
    const a = makeApi();
    a.h.grafana.onCreate = () => new GrafanaError('rejected', 'no');
    const r = await a.start(GOOD);
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'window_failed');
    assert.match(r.json.window, /^[a-z2-7]{8}$/);
    assert.equal(r.json.status, 'failed');
    assert.equal(a.h.grafana.active().length, 0);
  });
  void it('on_partial: keep gives 201 with status partial', async () => {
    const config = apiConfig('', FIXTURE_YAML.replace('    default_environment: integ', '    default_environment: integ\n    on_partial: keep'));
    const a = makeApi({ config });
    a.h.grafana.onCreate = (_s, n) => (n === 2 ? new GrafanaError('rejected', 'no') : 'ok');
    const r = await a.start({ targets: ['api'], env: 'prod', duration: '30m' }, ALL_TOKEN);
    assert.deepEqual([r.status, r.json.status], [201, 'partial']);
    assert.equal(a.h.grafana.active().length, 1);
  });
  void it('limits of the app: 409 max_concurrent_windows, 422 max_silences_per_window, 422 limit', async () => {
    const one = makeApi({ config: apiConfig('', FIXTURE_YAML.replace('max_message_length: 300', 'max_message_length: 300, max_concurrent_windows: 1')) });
    assert.equal((await one.start(GOOD)).status, 201);
    const r = await one.start({ targets: ['web'], env: 'integ', duration: '30m' }, ALL_TOKEN);
    assert.deepEqual([r.status, r.json.error], [409, 'max_concurrent_windows']);
    const few = makeApi({ config: apiConfig('', FIXTURE_YAML.replace('max_message_length: 300', 'max_message_length: 300, max_silences_per_window: 1')) });
    const s = await few.start({ targets: ['api'], env: 'prod', duration: '30m' }, ALL_TOKEN);
    assert.deepEqual([s.status, s.json.error], [422, 'max_silences_per_window']);
    const broad = makeApi({ config: apiConfig('', FIXTURE_YAML.replace('max_message_length: 300', 'max_message_length: 300, max_matched: 5')) });
    broad.h.grafana.alertCounts = () => 6;
    const l = await broad.start(GOOD);
    assert.deepEqual([l.status, l.json.error], [422, 'limit']);
    broad.h.grafana.listError = undefined;
    broad.h.grafana.alertCounts = () => { throw new GrafanaError('timeout', 'x'); };
    assert.equal((await broad.start(GOOD)).json.error, 'grafana_unavailable');
  });
  void it('an unexpected failure is 500 internal, logged as api_failed, with no detail of the cause', async () => {
    const a = makeApi();
    const broken = { ...a.deps, app: { apiStart: () => Promise.reject(new Error('boom with Bearer sekrettoken123')), apiEnd: a.h.app.apiEnd.bind(a.h.app) } };
    const r = await handleApi(broken, { method: 'POST', url: '/v1/windows', headers: { authorization: `Bearer ${API_TOKEN}`, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(GOOD)) })
      .then((x) => ({ status: x.status, text: x.body, json: JSON.parse(x.body) as Record<string, any> }));
    assert.deepEqual([r.status, r.json.error], [500, 'internal']);
    assert.doesNotMatch(r.text, /boom/);
    const line = a.h.lines.find((l) => l.event === 'api_failed');
    assert.ok(line);
    assert.doesNotMatch(JSON.stringify(line), /sekrettoken123/);
  });
});

void describe('ending a window (T-API-10; DWA-API-008)', () => {
  void it('ends the window by id: silences expired, reply in the thread, announcement updated, audited', async () => {
    const a = makeApi();
    const { json } = await a.start({ targets: ['api'], env: 'prod', duration: '30m' }, ALL_TOKEN);
    const id = String(json.window);
    const r = await a.end(id, ALL_TOKEN);
    assert.deepEqual([r.status, r.json], [200, { window: id, status: 'ended' }]);
    assert.equal(a.h.grafana.active().length, 0);
    const reply = a.h.slack.posts.at(-1);
    assert.match(reply?.text ?? '', new RegExp(`Window \`${id}\` ended by \\*ci-all\\* \\(API\\)`));
    assert.equal(reply?.threadTs, a.h.slack.posts[0]?.ts);
    assert.equal(reply?.broadcast, false);
    assert.match(a.h.slack.lastUpdate(), /\*ended\*/);
    const audit = audits(a.h.lines, 'end')[0];
    assert.deepEqual([audit?.via, audit?.user, audit?.window, audit?.status], ['api', '@ci-all', id, 'ended']);
  });
  void it('a second end, an unknown id, a malformed id and an id of another channel all give the same 404', async () => {
    const a = makeApi();
    const { json } = await a.start(GOOD);
    const other = await a.start({ targets: ['app'], duration: '30m' }, B_TOKEN);
    await a.end(json.window);
    const answers = [
      await a.end(json.window),
      await a.end('aaaaaaaa'),
      await a.end('XYZ'),
      await a.end('abcdefg1'),
      await a.end(other.json.window), // a live window, in channel B
      await a.call('DELETE', '/v1/windows/'),
      await a.call('DELETE', '/v1/windows/aaaaaaaa/extra'),
    ];
    for (const r of answers.slice(0, 6)) {
      assert.equal(r.status, 404);
      assert.equal(r.json.error, 'window_not_found');
      assert.equal(r.text, answers[0]?.text);
    }
    assert.equal(answers[6]?.json.error, 'not_found');
    assert.equal(a.h.grafana.active().length, 1, 'the window of channel B is untouched');
  });
  void it('a window outside the targets or environments of the caller is 403 and stays active', async () => {
    const a = makeApi();
    await a.h.run('start 30m INTEG web');
    await a.h.run('start 30m PROD api');
    await a.h.run('end INTEG web -- x'); // frees nothing for ci-api: just for the next case
    const prod = audits(a.h.lines, 'start').find((l) => l.env === 'prod');
    assert.ok(prod);
    const id = String(prod.window);
    const refused = await a.end(id);
    assert.deepEqual([refused.status, refused.json.error], [403, 'window_not_allowed']);
    assert.equal(a.h.grafana.active().length, 2);
    assert.equal(audits(a.h.lines, 'api_refused').at(-1)?.code, 'window_not_allowed');
    // One target in scope and one outside is outside.
    await a.h.run('end PROD api');
    await a.h.run('start 30m INTEG');
    const both = String(audits(a.h.lines, 'start').at(-1)?.window);
    assert.equal((await a.end(both)).status, 403);
    assert.equal((await a.end(both, ALL_TOKEN)).status, 200);
  });
  void it('a window that a person opened, inside the scope, may be ended', async () => {
    const a = makeApi();
    await a.h.run('start 30m INTEG api');
    const id = String(audits(a.h.lines, 'start')[0]?.window);
    assert.equal((await a.end(id)).status, 200);
    assert.equal(a.h.grafana.active().length, 0);
    assert.match(a.h.slack.lastUpdate(), /\*ended\*/);
  });
  void it('a malformed id writes the end_none audit line, like an unknown id, without the text sent', async () => {
    const a = makeApi();
    await a.end('aaaaaaaa');
    await a.end('NOT-AN-ID<script>');
    const [unknown, malformed] = audits(a.h.lines, 'end_none');
    assert.equal(unknown?.window, 'aaaaaaaa');
    assert.deepEqual([malformed?.malformed_id, malformed?.user, malformed?.via, malformed?.window], [true, '@ci-api', 'api', undefined]);
    assert.ok(!JSON.stringify(a.h.lines).includes('script'));
  });
  void it('a silence that cannot be expired: 502 end_incomplete, status partly ended, no silence id in the answer', async () => {
    const a = makeApi();
    const { json } = await a.start({ targets: ['api'], env: 'prod', duration: '30m' }, ALL_TOKEN);
    a.h.grafana.onExpire = (id) => (id === 'sil0002' ? new GrafanaError('rejected', 'no') : undefined);
    const r = await a.end(json.window, ALL_TOKEN);
    assert.deepEqual([r.status, r.json.error, r.json.status], [502, 'end_incomplete', 'partly ended']);
    assert.doesNotMatch(r.text, /sil000/);
    assert.equal(a.h.grafana.active().length, 1);
  });
  void it('Grafana down at end: 502 grafana_unavailable', async () => {
    const a = makeApi();
    const { json } = await a.start(GOOD);
    a.h.grafana.listError = new GrafanaError('timeout', 'x');
    assert.equal((await a.end(json.window)).json.error, 'grafana_unavailable');
  });
});

void describe('limits of the API (T-API-11; DWA-API-010)', () => {
  void it('11 starts of one caller within an hour: the 11th is 429 with Retry-After; another caller is unaffected', async () => {
    const a = makeApi();
    for (let i = 0; i < 10; i++) {
      const r = await a.start(GOOD);
      assert.equal(r.status, 201, `start ${String(i)}`);
      assert.equal((await a.end(r.json.window)).status, 200);
    }
    const over = await a.start(GOOD);
    assert.deepEqual([over.status, over.json.error], [429, 'rate_limited']);
    assert.equal(over.headers['Retry-After'], '3600');
    assert.equal((await a.start({ targets: ['web'], env: 'integ', duration: '30m' }, ALL_TOKEN)).status, 201);
    // The Slack user ids are another key space.
    await a.h.run('start 30m INTEG api');
    assert.equal(audits(a.h.lines, 'start').filter((l) => l.user === USER).length, 1);
    await a.h.run('end INTEG api');
    a.h.clock.t += 3_600_001;
    assert.equal((await a.start(GOOD)).status, 201);
  });
  void it('max_starts_per_hour sets the limit of one caller; a reload changes it at once and Retry-After follows', async () => {
    const withLimit = (n: number) => parseConfigText(FIXTURE_YAML + HTTP_YAML.replace('max_duration: 1h', `max_duration: 1h\n      max_starts_per_hour: ${String(n)}`));
    const a = makeApi({ config: withLimit(13) });
    for (let i = 0; i < 13; i++) {
      const r = await a.start(GOOD);
      assert.equal(r.status, 201, `start ${String(i)}`);
      assert.equal((await a.end(r.json.window)).status, 200);
      a.h.clock.t += 60_000;
    }
    const over = await a.start(GOOD);
    assert.deepEqual([over.status, over.json.error, over.headers['Retry-After']], [429, 'rate_limited', String(3600 - 13 * 60)]);
    a.live.config = withLimit(14);
    const raised = await a.start(GOOD);
    assert.equal(raised.status, 201);
    assert.equal((await a.end(raised.json.window)).status, 200);
    // Lowered to 2: 13 of the 14 starts must leave the hour first, and Retry-After names exactly that moment.
    a.live.config = withLimit(2);
    assert.equal((await a.start(GOOD)).headers['Retry-After'], String(3600 - 60));
    a.h.clock.t += (3600 - 60 - 1) * 1000;
    assert.equal((await a.start(GOOD)).status, 429);
    a.h.clock.t += 1000;
    assert.equal((await a.start(GOOD)).status, 201);
  });
  void it('more than 20 failed authentications in 60 seconds: failing requests are 429, a correct token still works', async () => {
    const a = makeApi();
    for (let i = 0; i < 20; i++) assert.equal((await a.start(GOOD, 'wrong-token-0123456789abcdefghijklmnopqrstuv')).status, 401);
    assert.equal((await a.start(GOOD)).status, 201, 'the 20th failure does not block yet');
    assert.equal((await a.start(GOOD, 'wrong-token-0123456789abcdefghijklmnopqrstuv')).status, 401);
    const blocked = await a.start(GOOD, 'wrong-token-0123456789abcdefghijklmnopqrstuv');
    assert.deepEqual([blocked.status, blocked.json.error], [429, 'too_many_requests']);
    assert.equal(blocked.headers['Retry-After'], '60');
    assert.equal((await a.call('GET', '/x', { token: null })).status, 429);
    assert.equal(audits(a.h.lines, 'api_unauthorized').length, 21, 'a blocked request writes no audit line');
    // A valid token is never limited by the failure counter.
    assert.equal((await a.end('aaaaaaaa')).status, 404);
    a.h.clock.t += 59_000;
    assert.equal((await a.call('GET', '/x', { token: null })).status, 429);
    a.h.clock.t += 2_000;
    assert.equal((await a.call('GET', '/x', { token: null })).status, 401);
  });
  void it('FailureCounter counts in a sliding window', () => {
    let t = 0;
    const f = new FailureCounter(2, 1000, () => t);
    f.record(); f.record();
    assert.equal(f.blockedFor(), undefined);
    f.record();
    assert.equal(f.blockedFor(), 1);
    t = 1001;
    assert.equal(f.blockedFor(), undefined);
  });
});

void describe('answers and logs (T-API-12; DWA-API-011, 012)', () => {
  void it('every code of the table has the status that the specification gives', () => {
    const spec = readFileSync('docs/spec.md', 'utf8');
    const section = spec.slice(spec.indexOf('The codes:'), spec.indexOf('- **DWA-API-012**'));
    const rows = section.split('\n').filter((l) => /^ {2}\| `/.test(l)).map((l) => l.split('|').map((c) => c.trim()));
    for (const [code, status] of Object.entries(API_STATUS)) {
      const row = rows.find((r) => (r[1] ?? '').split(',').map((c) => c.trim()).includes(`\`${code}\``));
      assert.ok(row, `${code} is in the table of DWA-API-011`);
      assert.equal(row[2], String(status), code);
    }
    for (const row of rows) {
      for (const c of (row[1] ?? '').split(',').map((x) => x.trim().replace(/`/g, ''))) assert.ok(c in API_STATUS, `${c} is a code`);
    }
  });
  void it('an error answer has exactly error and detail (plus the fields named in the table)', async () => {
    const a = makeApi();
    const r = await a.start({ ...GOOD, env: 'prod' });
    assert.deepEqual(Object.keys(r.json), ['error', 'detail']);
  });
  void it('no token appears in an answer or a log line, also for requests that fail', async () => {
    const a = makeApi();
    const wrong = 'wrong-token-0123456789abcdefghijklmnopqrstuv';
    const results = [
      await a.start(GOOD),
      await a.start(GOOD, wrong),
      await a.call('POST', `/v1/windows?token=${wrong}`, { body: GOOD, token: null }),
      await a.call('POST', '/v1/windows', { raw: `{"token":"${API_TOKEN}"`, token: API_TOKEN }),
      await a.start({ ...GOOD, extra: API_TOKEN }),
    ];
    const everything = JSON.stringify([results.map((r) => r.text), a.h.lines, a.h.slack.posts, a.h.slack.updates, a.h.grafana.creates]);
    for (const secret of [...Object.values(TOKENS), wrong]) assert.ok(!everything.includes(secret), 'no token in any output');
  });
  void it('one api_request line per request, with the route as a template and nothing of the request', async () => {
    const a = makeApi();
    await a.start(GOOD);
    await a.call('DELETE', '/v1/windows/abcdefgh?secret=zzzz');
    await a.call('GET', '/some/secret/path', { token: null });
    const lines = a.h.lines.filter((l) => l.event === 'api_request');
    assert.equal(lines.length, 3);
    assert.deepEqual(lines.map((l) => [l.method, l.route, l.status, l.caller]), [
      ['POST', '/v1/windows', 201, 'ci-api'],
      ['DELETE', '/v1/windows/{id}', 404, 'ci-api'],
      ['GET', '-', 401, null],
    ]);
    for (const l of lines) assert.deepEqual(Object.keys(l).sort(), ['caller', 'event', 'level', 'method', 'ms', 'route', 'status', 'time']);
    const text = JSON.stringify(lines);
    for (const leak of ['abcdefgh', 'zzzz', '/some/secret', 'Bearer']) assert.ok(!text.includes(leak), leak);
    assert.ok(!JSON.stringify(a.h.lines.filter((l) => l.event !== 'end_none')).includes('zzzz'));
  });
  void it('refusals are audited: api_unauthorized with a reason class, api_refused with caller, route and code', async () => {
    const a = makeApi();
    await a.call('POST', '/v1/windows', { token: null, body: GOOD });
    await a.call('POST', '/v1/windows', { token: null, body: GOOD, headers: { authorization: 'Basic x' } });
    await a.start(GOOD, 'wrong-token-0123456789abcdefghijklmnopqrstuv');
    assert.deepEqual(audits(a.h.lines, 'api_unauthorized').map((l) => l.reason), ['missing', 'malformed', 'unknown']);
    for (const l of audits(a.h.lines, 'api_unauthorized')) assert.deepEqual(Object.keys(l).sort(), ['audit', 'event', 'level', 'reason', 'time']);
    await a.start({ ...GOOD, env: 'prod' });
    await a.start({ ...GOOD, duration: '2h' });
    await a.call('POST', '/v1/windows', { body: GOOD, type: 'text/plain' });
    await a.start('{');
    const refused = audits(a.h.lines, 'api_refused').map((l) => [l.caller, l.route, l.code]);
    assert.deepEqual(refused, [
      ['ci-api', '/v1/windows', 'env_not_allowed'],
      ['ci-api', '/v1/windows', 'duration_too_long'],
      ['ci-api', '/v1/windows', 'unsupported_media_type'],
      ['ci-api', '/v1/windows', 'bad_request'],
    ]);
  });
  void it('a denial does not reveal other callers, targets, matchers or channels', async () => {
    const a = makeApi();
    const r = await a.start({ targets: ['web'], duration: '30m' });
    for (const secret of ['ci-all', 'ci-b', 'web', 'example-', CH_A, CH_B, 'target_id']) assert.ok(!r.text.includes(secret), secret);
  });
});

void describe('the listener (T-API-2, T-API-4, T-API-13; DWA-API-002, 009, 013)', () => {
  const live = async (over: Partial<Config['http']> = {}) => {
    const a = makeApi();
    const config: Config = { ...a.deps.config(), http: { ...a.deps.config().http, port: 0, ...over } };
    const server = await startApiServer(config, a.deps);
    assert.ok(server);
    return { a, server, port: server.address().port };
  };
  const http = (port: number, method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => { resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }); });
      });
      req.on('error', reject);
      req.end(body);
    });

  void it('binds to the configured loopback address and answers there', async () => {
    const { server, port } = await live();
    try {
      assert.equal(server.address().host, '127.0.0.1');
      const r = await http(port, 'POST', '/v1/windows', JSON.stringify(GOOD), { authorization: `Bearer ${API_TOKEN}`, 'content-type': 'application/json' });
      assert.equal(r.status, 201);
      assert.equal(r.headers.connection, 'close');
      assert.match(r.headers['content-type'] as string, /^application\/json/);
      const none = await http(port, 'GET', '/');
      assert.equal(none.status, 401);
    } finally {
      await server.close();
    }
  });
  void it('binds to ::1 when configured, and not to another address', async () => {
    const { server, port } = await live({ listen: '::1' });
    try {
      assert.equal(server.address().host, '::1');
      await assert.rejects(http(port, 'GET', '/'), 'not reachable over IPv4 loopback');
    } finally {
      await server.close();
    }
  });
  void it('a port in use is a start error', async () => {
    const { server, port } = await live();
    try {
      const a = makeApi();
      await assert.rejects(startApiServer({ ...a.deps.config(), http: { ...a.deps.config().http, port } }, a.deps), /EADDRINUSE/);
    } finally {
      await server.close();
    }
  });
  void it('a body larger than 8 KiB is 413 and is not read (declared length)', async () => {
    const { a, server, port } = await live();
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        const s = connect(port, '127.0.0.1', () => {
          s.write(`POST /v1/windows HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${String(MAX_BODY_BYTES + 1)}\r\n\r\n`);
        });
        let text = '';
        s.on('data', (c: Buffer) => { text += c.toString('utf8'); });
        s.on('close', () => { resolve(text); });
        s.on('error', reject);
      });
      assert.match(answer, /^HTTP\/1\.1 413 /);
      assert.match(answer, /"error":"payload_too_large"/);
      const line = a.h.lines.find((l) => l.event === 'api_request' && l.status === 413);
      assert.ok(line);
      assert.deepEqual([line.method, line.route, line.caller], ['POST', '-', null]);
      assert.equal(typeof line.ms, 'number');
    } finally {
      await server.close();
    }
  });
  void it('a body that grows past 8 KiB without a declared length is 413 as well', async () => {
    const { server, port } = await live();
    try {
      const answer = await new Promise<string>((resolve) => {
        const s = connect(port, '127.0.0.1', () => {
          s.write('POST /v1/windows HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n');
          const chunk = 'x'.repeat(MAX_BODY_BYTES + 1);
          s.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
        });
        let text = '';
        s.on('data', (c: Buffer) => { text += c.toString('utf8'); });
        s.on('close', () => { resolve(text); });
        s.on('error', () => { resolve(text); });
      });
      assert.match(answer, /^HTTP\/1\.1 413 /);
    } finally {
      await server.close();
    }
  });
  void it('a request that Node itself refuses gets a JSON 400 (DWA-API-003)', async () => {
    const { server, port } = await live();
    try {
      const answer = await new Promise<string>((resolve) => {
        const s = connect(port, '127.0.0.1', () => { s.write('THIS IS NOT HTTP\r\n\r\n'); });
        let text = '';
        s.on('data', (c: Buffer) => { text += c.toString('utf8'); });
        s.on('close', () => { resolve(text); });
        s.on('error', () => { resolve(text); });
      });
      assert.match(answer, /^HTTP\/1\.1 400 /);
      assert.match(answer, /Content-Type: application\/json/);
      assert.match(answer, /"error":"bad_request"/);
    } finally {
      await server.close();
    }
  });
  void it('a request that is running when the server closes finishes, and drain waits for it', async () => {
    const { a, server, port } = await live();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    a.h.grafana.listSilences = async () => { await gate; return []; };
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    a.h.grafana.listSilences = async () => { entered(); await gate; return []; };
    const pending = http(port, 'POST', '/v1/windows', JSON.stringify(GOOD), { authorization: `Bearer ${API_TOKEN}`, 'content-type': 'application/json' });
    await inside;
    const closed = server.close(5000).then(() => 'closed');
    const drained = a.h.app.drain(2000).then(() => 'drained');
    await new Promise((r) => setTimeout(r, 50));
    await assert.rejects(http(port, 'GET', '/'), 'the listener no longer accepts new connections');
    const first = await Promise.race([closed, drained, new Promise((r) => setTimeout(() => { r('waiting'); }, 50))]);
    assert.equal(first, 'waiting');
    release();
    assert.equal((await pending).status, 201);
    assert.equal(await closed, 'closed');
    assert.equal(await drained, 'drained');
  });
  void it('drain waits for an API call that began', async () => {
    const a = makeApi();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    a.h.grafana.listSilences = async () => { await gate; return []; };
    const call = a.start(GOOD);
    const drained = a.h.app.drain(2000).then(() => 'drained');
    assert.equal(await Promise.race([drained, new Promise((r) => setTimeout(() => { r('waiting'); }, 30))]), 'waiting');
    release();
    await call;
    assert.equal(await drained, 'drained');
  });
});

void describe('the code opens a listener in one place only (T-SLK-2; DWA-SLK-001, DWA-API-002)', () => {
  void it('only src/api.ts listens, and only on the configured address', async () => {
    const { readdirSync } = await import('node:fs');
    const hits = readdirSync('src').filter((f) => /createServer|\.listen\(/.test(readFileSync(`src/${f}`, 'utf8')));
    assert.deepEqual(hits, ['api.ts']);
    const api = readFileSync('src/api.ts', 'utf8');
    assert.equal(api.match(/\.listen\(/g)?.length, 1);
    assert.match(api, /server\.listen\(\{ host: listen, port \}/);
    assert.doesNotMatch(api, /0\.0\.0\.0|'::'|x-forwarded/i);
    assert.match(readFileSync('src/main.ts', 'utf8'), /apiTokens !== undefined/);
  });
  void it('the Slack side is unchanged: STRANGER and USER ids are still plain Slack ids', () => {
    assert.match(USER, /^U[A-Z0-9]+$/);
    assert.match(STRANGER, /^U[A-Z0-9]+$/);
  });
});
