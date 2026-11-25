// Window state derived from marked silences only (spec 8.2). No database, no memory between commands.
import type { Config, Matcher } from './config.js';
import type { Silence } from './grafana.js';
import { type ParsedMarker, parseMarker } from './marker.js';
import { normalizeMessage } from './message.js';

export interface OwnSilence {
  silence: Silence;
  marker: ParsedMarker;
}

export interface ForeignSilence {
  silence: Silence;
  channelId: string | undefined;
}

export interface FindResult {
  own: OwnSilence[];
  foreign: ForeignSilence[];
}

export interface WindowView {
  id: string;
  channelId: string;
  env: string;
  userId: string;
  /** The announcement. Undefined when the silences of the window name different ones: none can be trusted. */
  ts: string | undefined;
  message: string;
  startsAt: Date;
  endsAt: Date;
  /** Target → live silences and the expected count `n`. */
  targets: Map<string, { live: OwnSilence[]; expected: number }>;
}

const LIVE = new Set(['active', 'pending']);

/** How far Slack's clock and ours may differ, and how long the creation of one window may take. */
const TS_SKEW_MS = 10 * 60_000;

/**
 * DWA-ST-006: a silence that DWA created ends within `max_duration` of the announcement (`ts`). With a key, a
 * signed marker on a silence that ends later is a copy: the signature covers the header only, not the silence.
 */
function outlivesWindow(marker: ParsedMarker, silence: Silence, maxDuration: number): boolean {
  const end = Date.parse(silence.endsAt);
  return !(end <= Number(marker.ts) * 1000 + maxDuration * 60_000 + TS_SKEW_MS);
}

/** DWA-MSG-002: the text after the separator is unsigned, so it gets the clean-up a typed message gets. */
function readBack(message: string, limits?: Pick<Config['limits'], 'maxMessageLength'>): string {
  const clean = normalizeMessage(message);
  return limits === undefined ? clean : Array.from(clean).slice(0, limits.maxMessageLength).join('').trim();
}

/** DWA-GRA-004/005: keep only live silences with this deployment's marker prefix. */
export function classify(
  silences: Silence[],
  instance: string,
  key?: Buffer,
  limits?: Pick<Config['limits'], 'maxDuration' | 'maxMessageLength'>,
): FindResult {
  const own: OwnSilence[] = [];
  const foreign: ForeignSilence[] = [];
  for (const s of silences) {
    if (!LIVE.has(s.state)) continue;
    const p = parseMarker(s.comment, instance, key);
    if (p.kind === 'own' && key !== undefined && limits !== undefined && outlivesWindow(p.marker, s, limits.maxDuration)) {
      foreign.push({ silence: s, channelId: p.marker.channelId });
    } else if (p.kind === 'own') own.push({ silence: s, marker: { ...p.marker, message: readBack(p.marker.message, limits) } });
    else if (p.kind === 'foreign') foreign.push({ silence: s, channelId: p.channelId });
  }
  return { own, foreign };
}

/** Groups own silences into windows. End time comes from `endsAt`, never from the comment (DWA-ST-002). */
export function windowsOf(own: OwnSilence[]): Map<string, WindowView> {
  const out = new Map<string, WindowView>();
  for (const o of own) {
    const m = o.marker;
    let w = out.get(m.windowId);
    if (!w) {
      w = {
        id: m.windowId,
        channelId: m.channelId,
        // Silences made before config names were lowercase carry `env=PROD`; the config says `prod`.
        env: m.env.toLowerCase(),
        userId: m.userId,
        ts: m.ts,
        message: m.message,
        startsAt: new Date(o.silence.startsAt),
        endsAt: new Date(o.silence.endsAt),
        targets: new Map(),
      };
      out.set(m.windowId, w);
    }
    if (w.ts !== m.ts) w.ts = undefined;
    const start = new Date(o.silence.startsAt);
    const end = new Date(o.silence.endsAt);
    if (start < w.startsAt) w.startsAt = start;
    if (end > w.endsAt) w.endsAt = end;
    const t = w.targets.get(m.target) ?? { live: [], expected: m.entries };
    t.live.push(o);
    w.targets.set(m.target, t);
  }
  return out;
}

export function sameMatchers(a: Matcher[], b: Matcher[]): boolean {
  const key = (ms: Matcher[]) =>
    JSON.stringify(ms.map((m) => JSON.stringify([m.name, m.value, m.isRegex])).sort());
  return key(a) === key(b);
}
