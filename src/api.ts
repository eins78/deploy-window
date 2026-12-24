// HTTP API (spec section 10.2): open and end a window from a CI system or a deploy script.
// Off unless `http.enabled`; binds to a loopback address only; a reverse proxy faces the network.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import type { ApiStartRequest, DeployWindowApp, EndOutcome, StartOutcome } from './commands.js';
import type { ApiCaller, Config } from './config.js';
import { parseDuration } from './duration.js';
import { capFor } from './grammar.js';
import type { Logger } from './log.js';
import type { FailureCounter } from './memory.js';
import { codePointLength, normalizeMessage } from './message.js';

/** DWA-API-009: a request body is at most this large. */
export const MAX_BODY_BYTES = 8 * 1024;
/** DWA-API-004: a token is at least this long (`openssl rand -hex 32` gives 64). */
export const MIN_TOKEN_LENGTH = 32;
/** DWA-API-004: a longer token could never authenticate, so a start refuses it. */
export const MAX_TOKEN_LENGTH = 512;
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const WINDOW_ID = /^[a-z2-7]{8}$/;
const TOKEN_CHARS = /^[A-Za-z0-9._~+/=-]+$/;

/** DWA-API-011: the error codes are fixed in version 1; the code decides the status. */
export const API_STATUS = {
  bad_request: 400,
  unauthorized: 401,
  env_not_allowed: 403,
  target_not_allowed: 403,
  window_not_allowed: 403,
  not_found: 404,
  window_not_found: 404,
  method_not_allowed: 405,
  conflict: 409,
  max_concurrent_windows: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  env_required: 422,
  duration_invalid: 422,
  duration_too_short: 422,
  duration_too_long: 422,
  message_too_long: 422,
  max_silences_per_window: 422,
  limit: 422,
  rate_limited: 429,
  too_many_requests: 429,
  internal: 500,
  grafana_unavailable: 502,
  announcement_failed: 502,
  window_failed: 502,
  end_incomplete: 502,
} as const;
export type ApiErrorCode = keyof typeof API_STATUS;

/** Fixed texts: no token, no other caller, no matcher, no silence id, no echo of the request (DWA-API-011). */
const DETAIL: Record<ApiErrorCode, string> = {
  bad_request: 'the request is not valid',
  unauthorized: 'authentication failed',
  env_not_allowed: 'this environment is not allowed for this caller',
  target_not_allowed: 'a target is not allowed for this caller',
  window_not_allowed: 'this window is outside the scope of this caller',
  not_found: 'no such route',
  window_not_found: 'no active window with this id',
  method_not_allowed: 'method not allowed on this route',
  conflict: 'a window is already active for these targets in this environment',
  max_concurrent_windows: 'too many windows are active',
  payload_too_large: `the body is larger than ${String(MAX_BODY_BYTES)} bytes`,
  unsupported_media_type: 'send the body as application/json',
  env_required: 'name an environment',
  duration_invalid: 'give a duration such as 30m, 2h or 1h30m',
  duration_too_short: 'the duration is below the minimum',
  duration_too_long: 'the duration is above the maximum',
  message_too_long: 'the message is too long',
  max_silences_per_window: 'the window would need too many silences',
  limit: 'the matchers of a target match more alerts than the limit allows',
  rate_limited: 'too many starts for this caller',
  too_many_requests: 'too many failed authentications; try again later',
  internal: 'unexpected failure',
  grafana_unavailable: 'Grafana is not reachable; nothing was changed',
  announcement_failed: 'the announcement could not be posted; nothing was changed',
  window_failed: 'the window was not opened',
  end_incomplete: 'some silences could not be ended; check them in Grafana',
};

export interface ApiRequest {
  method: string;
  /** The request target as sent: path and optional query. Never logged. */
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface ApiDeps {
  /** Read once per request: a reload applies to the next request. */
  config: () => Config;
  app: Pick<DeployWindowApp, 'apiStart' | 'apiEnd'>;
  log: Logger;
  /** Caller name → SHA-256 digest of its token, read at start (DWA-API-004). */
  tokens: Map<string, Buffer>;
  failures: FailureCounter;
  now?: () => number;
}

export class ApiTokenError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('\n'));
  }
}

const digestOf = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest();

/** DWA-API-004: every caller's token must be set, long enough, well-formed and unique. */
export function loadApiTokens(config: Config, env: NodeJS.ProcessEnv): Map<string, Buffer> {
  const problems: string[] = [];
  const tokens = new Map<string, Buffer>();
  const owner = new Map<string, string>();
  for (const caller of config.http.callers.values()) {
    const value = env[caller.tokenEnv];
    if (value === undefined || value === '') {
      problems.push(`environment variable ${caller.tokenEnv} is not set (caller ${caller.name})`);
      continue;
    }
    if (value.length < MIN_TOKEN_LENGTH || value.length > MAX_TOKEN_LENGTH || !TOKEN_CHARS.test(value)) {
      problems.push(`${caller.tokenEnv} must hold ${String(MIN_TOKEN_LENGTH)} to ${String(MAX_TOKEN_LENGTH)} characters of [A-Za-z0-9._~+/=-] (caller ${caller.name})`);
      continue;
    }
    const digest = digestOf(value);
    const key = digest.toString('hex');
    const other = owner.get(key);
    if (other !== undefined) {
      problems.push(`${caller.tokenEnv} holds the same token as caller ${other}; every caller has its own token`);
      continue;
    }
    owner.set(key, caller.name);
    tokens.set(caller.name, digest);
  }
  if (problems.length > 0) throw new ApiTokenError(problems);
  return tokens;
}

type Auth = { ok: true; caller: string } | { ok: false; reason: 'missing' | 'malformed' | 'unknown' };

/** Compares with every caller's digest in constant time, without an early exit (DWA-API-004). */
function authenticate(header: string | string[] | undefined, tokens: Map<string, Buffer>): Auth {
  if (header === undefined) return { ok: false, reason: 'missing' };
  const m = typeof header === 'string' ? /^bearer ([^\s]+)$/i.exec(header) : null;
  const token = m?.[1];
  if (token === undefined || token.length > MAX_TOKEN_LENGTH || !TOKEN_CHARS.test(token)) return { ok: false, reason: 'malformed' };
  const presented = digestOf(token);
  let found: string | undefined;
  for (const [name, digest] of tokens) {
    if (timingSafeEqual(digest, presented)) found = name;
  }
  return found === undefined ? { ok: false, reason: 'unknown' } : { ok: true, caller: found };
}

function respond(status: number, body: unknown, extra: Record<string, string> = {}): ApiResponse {
  return {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close', ...extra },
    body: JSON.stringify(body),
  };
}

function failure(code: ApiErrorCode, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): ApiResponse {
  return respond(API_STATUS[code], { error: code, detail: DETAIL[code], ...extra }, headers);
}

const startSchema = z.strictObject({
  targets: z.array(z.string()).min(1).max(50),
  env: z.string().optional(),
  duration: z.string(),
  message: z.string().optional(),
});

/** What is wrong with a body, without echoing any of it (DWA-API-011). */
function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return DETAIL.bad_request;
  if (issue.code === 'unrecognized_keys') return 'unknown member (allowed: targets, env, duration, message)';
  const path = issue.path.map(String).join('.');
  return `${path === '' ? 'body' : path}: ${issue.message}`;
}

function parseBody(req: ApiRequest): { ok: true; value: z.infer<typeof startSchema> } | { ok: false; response: ApiResponse; code: ApiErrorCode } {
  const ct = req.headers['content-type'];
  if (typeof ct !== 'string' || !/^application\/json\s*(?:;\s*charset=utf-8\s*)?$/i.test(ct)) {
    return { ok: false, code: 'unsupported_media_type', response: failure('unsupported_media_type') };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(req.body);
  } catch {
    return { ok: false, code: 'bad_request', response: failure('bad_request', { detail: 'the body is not valid UTF-8' }) };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, code: 'bad_request', response: failure('bad_request', { detail: 'the body is not valid JSON' }) };
  }
  const parsed = startSchema.safeParse(json);
  if (!parsed.success) return { ok: false, code: 'bad_request', response: failure('bad_request', { detail: describeIssue(parsed.error) }) };
  return { ok: true, value: parsed.data };
}

interface Context {
  route: string;
  caller: string | undefined;
}

/** Only a known method is logged as sent (DWA-API-012). */
function methodLabel(method: string): string {
  return ['GET', 'POST', 'DELETE', 'PUT', 'PATCH', 'HEAD', 'OPTIONS'].includes(method) ? method : 'other';
}

export async function handleApi(d: ApiDeps, req: ApiRequest): Promise<ApiResponse> {
  const now = d.now ?? Date.now;
  const t0 = now();
  const ctx: Context = { route: '-', caller: undefined };
  let res: ApiResponse;
  try {
    res = await dispatch(d, req, ctx);
  } catch (e) {
    d.log.log('error', 'api_failed', { route: ctx.route, caller: ctx.caller, error: e });
    res = failure('internal');
  }
  d.log.log('info', 'api_request', { method: methodLabel(req.method), route: ctx.route, status: res.status, caller: ctx.caller ?? null, ms: now() - t0 });
  return res;
}

async function dispatch(d: ApiDeps, req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const config = d.config();
  const auth = authenticate(req.headers.authorization, d.tokens);
  const caller = auth.ok ? config.http.callers.get(auth.caller) : undefined;
  if (!auth.ok || caller === undefined) {
    // DWA-API-010: a valid token always passes; only a request that fails authentication is limited.
    const blocked = d.failures.blockedFor();
    if (blocked !== undefined) return failure('too_many_requests', {}, { 'Retry-After': String(blocked) });
    d.failures.record();
    // A caller that a reload removed still has its token in memory: it is refused like an unknown token.
    d.log.audit('api_unauthorized', { reason: auth.ok ? 'unknown' : auth.reason }, 'warning');
    return failure('unauthorized', {}, { 'WWW-Authenticate': 'Bearer' });
  }
  ctx.caller = caller.name;

  const path = req.url.split('?', 1)[0] ?? '';
  const refused = (code: ApiErrorCode, response: ApiResponse): ApiResponse => {
    d.log.audit('api_refused', { caller: caller.name, route: ctx.route, code }, 'warning');
    return response;
  };

  if (path === '/v1/windows') {
    ctx.route = '/v1/windows';
    if (req.method !== 'POST') return failure('method_not_allowed', {}, { Allow: 'POST' });
    return startWindow(d, req, config, caller, refused);
  }
  const m = /^\/v1\/windows\/([^/]*)$/.exec(path);
  if (m !== null) {
    ctx.route = '/v1/windows/{id}';
    if (req.method !== 'DELETE') return failure('method_not_allowed', {}, { Allow: 'DELETE' });
    return endWindow(d, config, caller, m[1] ?? '', refused);
  }
  return failure('not_found');
}

type Refused = (code: ApiErrorCode, response: ApiResponse) => ApiResponse;

async function startWindow(d: ApiDeps, req: ApiRequest, config: Config, caller: ApiCaller, refused: Refused): Promise<ApiResponse> {
  const parsed = parseBody(req);
  if (!parsed.ok) return refused(parsed.code, parsed.response);
  const body = parsed.value;
  const deny = (code: ApiErrorCode, extra: Record<string, unknown> = {}): ApiResponse => refused(code, failure(code, extra));

  const ch = config.channels.get(caller.channelId);
  if (ch === undefined) throw new Error('caller channel is not configured');

  // DWA-API-006: the order of the checks.
  let env: string | undefined;
  if (body.env === undefined) {
    if (caller.environments.length !== 1) return deny('env_required');
    env = caller.environments[0];
  } else {
    const wanted = body.env.toLowerCase();
    env = caller.environments.find((e) => e === wanted);
    if (env === undefined) return deny('env_not_allowed');
  }
  if (env === undefined) return deny('env_required');

  const targets: string[] = [];
  for (const t of body.targets) {
    const wanted = t.toLowerCase();
    const canonical = caller.targets.find((x) => x === wanted);
    if (canonical === undefined) return deny('target_not_allowed');
    if (!targets.includes(canonical)) targets.push(canonical);
  }

  const duration = parseDuration(body.duration);
  if (duration === undefined) return deny('duration_invalid');
  if (duration < config.limits.minDuration) {
    return deny('duration_too_short', { detail: `the minimum is ${String(config.limits.minDuration)} minutes` });
  }
  const cap = Math.min(capFor(ch, config.limits, env), caller.maxDuration);
  if (duration > cap) return deny('duration_too_long', { detail: `the maximum for this caller here is ${String(cap)} minutes` });

  const message = normalizeMessage(body.message ?? '');
  if (codePointLength(message) > config.limits.maxMessageLength) {
    return deny('message_too_long', { detail: `the message has more than ${String(config.limits.maxMessageLength)} characters` });
  }

  const request: ApiStartRequest = { env, targets, duration, message };
  return startResponse(await d.app.apiStart(config, caller, request));
}

function startResponse(o: StartOutcome): ApiResponse {
  if (o.ok) {
    return respond(
      201,
      {
        window: o.windowId,
        status: o.status,
        env: o.env,
        targets: o.targets,
        starts_at: o.startsAt.toISOString(),
        ends_at: o.endsAt.toISOString(),
      },
      { Location: `/v1/windows/${o.windowId}` },
    );
  }
  switch (o.reason) {
    case 'conflict':
      return failure('conflict', { conflicting: o.conflicting ?? [] });
    case 'max_concurrent_windows':
      return failure('max_concurrent_windows');
    case 'max_silences_per_window':
      return failure('max_silences_per_window');
    case 'limit':
      return failure('limit');
    case 'rate_limited':
      return failure('rate_limited', {}, { 'Retry-After': String(o.retryAfter ?? 60) });
    case 'grafana_unavailable':
    case 'max_matched_unchecked':
      return failure('grafana_unavailable');
    case 'announcement_failed':
      return failure('announcement_failed');
    case 'window_failed':
      return failure('window_failed', { window: o.windowId, status: o.status });
    case 'targets_required':
      return failure('internal');
  }
}

async function endWindow(d: ApiDeps, config: Config, caller: ApiCaller, id: string, refused: Refused): Promise<ApiResponse> {
  // A malformed id and an unknown one look the same (DWA-API-008).
  if (!WINDOW_ID.test(id)) {
    // Audited like an unknown id (DWA-API-012); the text that was sent is not written.
    d.log.audit('end_none', { channel: caller.channelId, user: `@${caller.name}`, malformed_id: true, via: 'api' });
    return failure('window_not_found');
  }
  return endResponse(await d.app.apiEnd(config, caller, id), id, refused);
}

function endResponse(o: EndOutcome, id: string, refused: Refused): ApiResponse {
  if (o.ok) {
    return o.incomplete
      ? failure('end_incomplete', { window: o.windowId, status: o.status })
      : respond(200, { window: o.windowId, status: o.status });
  }
  switch (o.reason) {
    case 'not_found':
    case 'none':
      return failure('window_not_found');
    case 'not_allowed':
      return refused('window_not_allowed', failure('window_not_allowed'));
    case 'grafana_unavailable':
      return failure('grafana_unavailable');
    case 'ambiguous':
    case 'targets_required':
      return failure('internal', { window: id });
  }
}

export interface ApiServer {
  address(): { host: string; port: number };
  /** Stops accepting connections and waits for the requests in flight, at most `graceMs` (DWA-API-013). */
  close(graceMs?: number): Promise<void>;
}

function send(res: ServerResponse, r: ApiResponse): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(r.status, { ...r.headers, 'Content-Length': Buffer.byteLength(r.body) });
  res.end(r.body);
}

/** Reads at most MAX_BODY_BYTES, then hands the request to `handleApi` (DWA-API-009). */
function serve(d: ApiDeps, req: IncomingMessage, res: ServerResponse): void {
  const t0 = (d.now ?? Date.now)();
  const chunks: Buffer[] = [];
  let size = 0;
  let over = false;
  const tooLarge = (): void => {
    if (over) return;
    over = true;
    d.log.log('info', 'api_request', { method: methodLabel(req.method ?? ''), route: '-', status: 413, caller: null, ms: (d.now ?? Date.now)() - t0 });
    send(res, failure('payload_too_large'));
    // Stop reading: the rest of the body is not wanted. The connection closes after the response.
    res.once('finish', () => { req.destroy(); });
  };
  const declared = Number(req.headers['content-length'] ?? '0');
  if (declared > MAX_BODY_BYTES) {
    tooLarge();
    return;
  }
  req.on('data', (chunk: Buffer) => {
    if (over) return;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) tooLarge();
    else chunks.push(chunk);
  });
  req.on('error', () => undefined);
  req.on('end', () => {
    if (over) return;
    void handleApi(d, {
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
      body: Buffer.concat(chunks),
    }).then((r) => { send(res, r); });
  });
}

/**
 * Starts the listener, or does nothing when the API is off (DWA-API-001). It binds to the configured loopback
 * address only (DWA-API-002). Rejects when the port cannot be bound.
 */
export async function startApiServer(config: Config, d: ApiDeps): Promise<ApiServer | undefined> {
  const { enabled, listen, port } = config.http;
  if (!enabled || port === undefined) return undefined;
  const server = createServer({ maxHeaderSize: 8 * 1024 }, (req, res) => { serve(d, req, res); });
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = 1;
  server.maxRequestsPerSocket = 1;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: listen, port }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', (e) => { d.log.log('error', 'api_server_error', { error: e }); });
  // A request that Node itself refuses (bad request line, header timeout) also gets the JSON answer (DWA-API-003).
  server.on('clientError', (_e, socket) => {
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    const r = failure('bad_request', { detail: 'the request could not be read' });
    socket.end(`HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\nContent-Length: ${String(Buffer.byteLength(r.body))}\r\n\r\n${r.body}`);
  });
  return {
    address() {
      const a = server.address();
      if (a === null || typeof a === 'string') return { host: listen, port };
      return { host: a.address, port: a.port };
    },
    close(graceMs = 20_000) {
      return new Promise<void>((resolve) => {
        server.close(() => { resolve(); });
        server.closeIdleConnections();
        // A request in flight finishes; a stuck one does not hold the shutdown longer than the drain of commands.
        setTimeout(() => { server.closeAllConnections(); }, graceMs).unref();
      });
    },
  };
}
