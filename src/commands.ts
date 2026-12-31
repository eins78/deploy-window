// Command handling: start, end, list, help (spec sections 5.2, 6, 8, 9, 10).
import { AsyncLocalStorage } from 'node:async_hooks';
import { type Announcement, renderAnnouncement, plain, slackDate, type SilenceLine, type WindowStatus } from './announce.js';
import type { Authorizer } from './auth.js';
import type { ApiCaller, ChannelConfig, Config, Entry } from './config.js';
import { formatDuration } from './duration.js';
import { type FailureClass, GrafanaError, type GrafanaApi } from './grafana.js';
import { type Command, helpText, parseCommand } from './grammar.js';
import type { Logger } from './log.js';
import { formatMarker } from './marker.js';
import type { ChannelLocks, RateLimit } from './memory.js';
import { actorText, commentSafe, shown, shownList, slackEscape } from './message.js';
import { type SlackOut, SlackApiError } from './slack.js';
import { classify, type FindResult, type OwnSilence, sameMatchers, type WindowView, windowsOf } from './state.js';

export interface SlashCommand {
  channelId: string;
  userId: string;
  userName: string | undefined;
  text: string;
  responseUrl: string;
  triggerId: string | undefined;
  /** Set when the command came from an app_mention: replies go to this thread, not ephemeral. */
  mention?: { ts: string; threadTs: string };
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface Deps {
  config: () => Config;
  grafana: GrafanaApi;
  slack: SlackOut;
  auth: Authorizer;
  log: Logger;
  locks: ChannelLocks;
  rateLimit: RateLimit;
  now: () => number;
  newId: () => string;
  markerKey: Buffer | undefined;
  sleep: (ms: number) => Promise<void>;
  timers: Timers;
  /** DWA-SLK-006: "still working" after this long. */
  stillWorkingMs?: number;
  /** DWA-LIM-008: reminder this long before the end. */
  reminderLeadMs?: number;
  /** DWA-ANN-004: look in Grafana this long after the end time, so that Grafana has expired the silences. */
  endedGraceMs?: number;
}

const UNMAPPED = 'This channel is not set up for deploy windows.';
const DENIED = 'You are not allowed to run this command in this channel.';
const STARTING_BACKDATE_MS = 60_000;
const CREATE_ATTEMPTS = 3;
/** DWA-ANN-004: how often DWA looks again when Grafana still shows a live silence after the end time. */
const FINISH_RETRIES = 3;
/** setTimeout cannot wait longer (about 24.8 days); a longer delay would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;

interface PlanItem {
  target: string;
  entry: Entry;
  entries: number;
}

interface CreateResult {
  target: string;
  id?: string;
  failure?: FailureClass;
}

/** Who opens or ends a window, and how a refusal reaches them (DWA-API-007). */
interface Actor {
  /** A Slack user id, or `@name` for an API caller; the marker field `u`. */
  userId: string;
  /** `createdBy` of the silences. */
  createdBy: string;
  mention: SlashCommand['mention'];
  /** The actor's own start limit per hour; undefined: the default (DWA-LIM-004). */
  maxStarts?: number | undefined;
  /** Tells the actor about a refusal or failure: an ephemeral reply or thread reply; nothing for the API. */
  say(text: string): Promise<void>;
}

export type StartRefusal =
  | 'targets_required'
  | 'max_silences_per_window'
  | 'rate_limited'
  | 'grafana_unavailable'
  | 'max_concurrent_windows'
  | 'conflict'
  | 'max_matched_unchecked'
  | 'limit'
  | 'announcement_failed'
  | 'window_failed';

export type StartOutcome =
  | { ok: true; windowId: string; status: 'active' | 'partial'; env: string; targets: string[]; startsAt: Date; endsAt: Date }
  | {
      ok: false;
      reason: StartRefusal;
      text: string;
      windowId?: string;
      status?: WindowStatus;
      /** The windows in the way (DWA-LIM-003, DWA-LIM-005). */
      conflicting?: string[];
      /** Seconds, for `rate_limited`. */
      retryAfter?: number;
    };

export type EndOutcome =
  | { ok: true; windowId: string; status: 'ended' | 'partly ended'; incomplete: boolean }
  | { ok: false; reason: 'none' | 'ambiguous' | 'targets_required' | 'grafana_unavailable' | 'not_found' | 'not_allowed'; text: string };

/** What the HTTP layer asks for after it validated the request (DWA-API-006). */
export interface ApiStartRequest {
  env: string;
  /** Canonical target names, deduplicated. */
  targets: string[];
  /** Minutes. */
  duration: number;
  message: string;
}

/** The route of the command being handled; every audit line gets it as `via` (DWA-MEN-006, DWA-API-012). */
const route = new AsyncLocalStorage<'mention' | 'api'>();

function routeLogger(log: Logger): Logger {
  return {
    log: (level, event, fields) => { log.log(level, event, fields); },
    audit: (event, fields, level) => {
      const via = route.getStore();
      log.audit(event, via === undefined ? fields : { ...fields, via }, level);
    },
  };
}

function failureOf(e: unknown): FailureClass {
  return e instanceof GrafanaError ? e.failure : 'rejected';
}

export class DeployWindowApp {
  private readonly reminders = new Map<string, unknown>();
  /** DWA-ANN-004: the timers that mark a window "ended" at its end time. */
  private readonly finishers = new Map<string, unknown>();
  private readonly running = new Set<Promise<void>>();

  private readonly d: Deps;

  constructor(d: Deps) {
    this.d = { ...d, log: routeLogger(d.log) };
  }

  /** Entry point for one slash command, called after the envelope was acknowledged. */
  handle(cmd: SlashCommand): Promise<void> {
    const p = cmd.mention === undefined ? this.handleOne(cmd) : route.run('mention', () => this.handleOne(cmd));
    this.running.add(p);
    void p.finally(() => this.running.delete(p));
    return p;
  }

  /** Waits for running commands (on shutdown), at most `ms`. */
  async drain(ms: number): Promise<void> {
    if (this.running.size === 0) return;
    await Promise.race([Promise.allSettled([...this.running]), new Promise((r) => setTimeout(r, ms))]);
  }

  private async handleOne(cmd: SlashCommand): Promise<void> {
    const slow = this.d.timers.set(() => {
      void this.reply(cmd, 'Still working on it…');
    }, this.d.stillWorkingMs ?? 30_000);
    try {
      await this.dispatch(cmd);
    } catch (e) {
      this.d.log.log('error', 'command_failed', { channel: cmd.channelId, user: cmd.userId, error: e });
      await this.reply(cmd, 'The command failed. Run `list` to see the current state, and check the silences in Grafana.');
    } finally {
      this.d.timers.clear(slow);
    }
  }

  private async dispatch(cmd: SlashCommand): Promise<void> {
    const config = this.d.config(); // a running command keeps the configuration it started with
    const base = { channel: cmd.channelId, user: cmd.userId };
    // DWA-AUTH-007: DMs and unmapped conversations are refused; ids come from the envelope only.
    const ch = cmd.channelId.startsWith('D') ? undefined : config.channels.get(cmd.channelId);
    if (!ch) {
      this.d.log.audit('refused_unmapped_channel', base, 'warning');
      // A mention is public in its channel: stay silent where the app is not set up (DWA-MEN-007).
      if (cmd.mention === undefined) await this.reply(cmd, UNMAPPED);
      return;
    }

    const parsed = parseCommand(cmd.text, ch, config.limits);
    if (!parsed.ok) {
      this.d.log.audit('grammar_error', { ...base, code: parsed.code }, 'warning');
      const help = parsed.code === 'unknown_subcommand' ? `\n${helpText(config.slack.command, ch)}` : '';
      await this.reply(cmd, `\`${parsed.code}\`: ${slackEscape(parsed.detail)}${help}`);
      return;
    }
    const c = parsed.command;
    if (c.kind === 'help') {
      this.d.log.audit('help', base);
      await this.reply(cmd, helpText(config.slack.command, ch));
      return;
    }

    const decision = await this.d.auth.decide(ch.auth, cmd.userId, c.kind);
    if (!decision.allowed) {
      this.d.log.audit('denied', { ...base, action: c.kind, reason: decision.reason }, 'warning');
      await this.reply(cmd, DENIED);
      return;
    }

    const actor = this.slackActor(cmd);
    await this.d.locks.run(ch.id, async () => {
      switch (c.kind) {
        case 'start':
          await this.start(actor, c, ch, config);
          return;
        case 'end':
          await this.end(actor, c, ch, config);
          return;
        case 'list':
          await this.list(cmd, ch, config);
          return;
      }
    });
  }

  // ---- shared helpers ----

  private slackActor(cmd: SlashCommand): Actor {
    return {
      userId: cmd.userId,
      createdBy: `slack:${cmd.userId}${cmd.userName === undefined ? '' : ` (${cmd.userName})`}`,
      mention: cmd.mention,
      say: (text) => this.reply(cmd, text),
    };
  }

  private apiActor(caller: ApiCaller): Actor {
    // DWA-API-007, 014: the identity comes from the configuration entry of the token, never from the request.
    return { userId: `@${caller.name}`, createdBy: `api:${caller.name}`, mention: undefined, maxStarts: caller.maxStartsPerHour, say: () => Promise.resolve() };
  }

  /** Ephemeral reply with chat.postEphemeral; response_url is the fallback (DWA-CMD-008). */
  private async reply(cmd: SlashCommand, text: string, threaded = true): Promise<void> {
    if (cmd.mention !== undefined && threaded) {
      // DWA-MEN-004: a caller that posted a message (an agent, a script) cannot read ephemeral replies, so a
      // mention is answered in its thread, without broadcast.
      try {
        const r = plain(text);
        await this.d.slack.post(cmd.channelId, r.text, r.blocks, cmd.mention.threadTs);
        return;
      } catch (e) {
        this.d.log.log('warning', 'thread_reply_failed', { channel: cmd.channelId, error: e });
      }
    }
    try {
      await this.d.slack.ephemeral(cmd.channelId, cmd.userId, text);
      return;
    } catch (e) {
      this.d.log.log('warning', 'ephemeral_failed', { channel: cmd.channelId, error: e });
    }
    try {
      await this.d.slack.respond(cmd.responseUrl, text);
    } catch (e) {
      this.d.log.log('error', 'reply_failed', { channel: cmd.channelId, error: e });
    }
  }

  private async find(config: Config): Promise<FindResult> {
    return classify(await this.d.grafana.listSilences(), config.limits.instance, this.d.markerKey, config.limits);
  }

  /** Logs, tells the actor and returns the text. */
  private async grafanaDown(channelId: string, say: (text: string) => Promise<void>, e: unknown): Promise<string> {
    this.d.log.log('error', 'grafana_unavailable', { channel: channelId, error: e });
    const text = `Grafana is not reachable (${failureOf(e)}). Nothing was changed.`;
    await say(text);
    return text;
  }

  /** Expires every live silence of a window, found by window id (DWA-FAIL-002, DWA-LIM-005). */
  private async expireWindow(
    config: Config,
    windowId: string,
    targets?: string[],
  ): Promise<{ expired: OwnSilence[]; failed: { s: OwnSilence; failure: FailureClass }[] }> {
    const state = await this.find(config);
    const mine = state.own.filter(
      (o) => o.marker.windowId === windowId && (targets === undefined || targets.includes(o.marker.target)),
    );
    const expired: OwnSilence[] = [];
    const failed: { s: OwnSilence; failure: FailureClass }[] = [];
    for (const s of mine) {
      try {
        await this.d.grafana.expireSilence(s.silence.id);
        expired.push(s);
      } catch (e) {
        failed.push({ s, failure: failureOf(e) });
      }
    }
    return { expired, failed };
  }

  private async publish(channel: string, ts: string, a: Announcement): Promise<void> {
    const r = renderAnnouncement(a);
    try {
      await this.d.slack.update(channel, ts, r.text, r.blocks);
    } catch (e) {
      // DWA-FAIL-004: post the result as a new message.
      this.d.log.log('error', 'announcement_update_failed', { channel, ts, error: e });
      try {
        await this.d.slack.post(channel, r.text, r.blocks);
      } catch (e2) {
        this.d.log.log('error', 'announcement_post_failed', { channel, error: e2 });
      }
    }
  }

  // ---- start ----

  private async start(actor: Actor, c: Extract<Command, { kind: 'start' }>, ch: ChannelConfig, config: Config): Promise<StartOutcome> {
    const base = {
      channel: ch.id,
      user: actor.userId,
      env: c.env,
      duration: formatDuration(c.duration),
      message: c.message,
    };
    const refuse = async (
      reason: StartRefusal,
      text: string,
      extra: Record<string, unknown> = {},
      conflicting?: string[],
    ): Promise<StartOutcome> => {
      this.d.log.audit('start_refused', { ...base, reason, ...extra }, 'warning');
      await actor.say(text);
      return conflicting === undefined ? { ok: false, reason, text } : { ok: false, reason, text, conflicting };
    };

    const targets = c.targets.length > 0 ? c.targets : ch.select === 'all' ? [...ch.targets.keys()] : [];
    if (targets.length === 0) {
      return refuse('targets_required', `Name at least one target: ${shownList(ch.targets.keys())}`);
    }
    const plan: PlanItem[] = [];
    for (const t of targets) {
      const entries = ch.targets.get(t)?.get(c.env) ?? [];
      for (const entry of entries) plan.push({ target: t, entry, entries: entries.length });
    }
    if (plan.length > config.limits.maxSilencesPerWindow) {
      return refuse('max_silences_per_window', `This window would need ${String(plan.length)} silences; the limit is ${String(config.limits.maxSilencesPerWindow)}.`);
    }

    // DWA-LIM-004: counted before the first Grafana call, so the limit also bounds the load on Grafana.
    const rl = this.d.rateLimit;
    const maxStarts = actor.maxStarts ?? rl.max;
    if (!rl.take(actor.userId, maxStarts)) {
      const out = await refuse('rate_limited', `Too many starts: at most ${String(maxStarts)} per ${formatDuration(Math.round(rl.windowMs / 60_000))} per user.`);
      return out.ok ? out : { ...out, retryAfter: rl.retryAfter(actor.userId, maxStarts) };
    }

    let state: FindResult;
    try {
      state = await this.find(config);
    } catch (e) {
      return { ok: false, reason: 'grafana_unavailable', text: await this.grafanaDown(ch.id, (t) => actor.say(t), e) };
    }
    const windows = windowsOf(state.own);
    if (windows.size >= config.limits.maxConcurrentWindows) {
      return refuse('max_concurrent_windows', `${String(windows.size)} windows are active; the limit is ${String(config.limits.maxConcurrentWindows)}.`);
    }
    // DWA-LIM-003: one active window per (channel, target, env); a conflict blocks every target.
    const conflicts = [...windows.values()].filter(
      (w) => w.channelId === ch.id && w.env === c.env && targets.some((t) => w.targets.has(t)),
    );
    if (conflicts.length > 0) {
      const list = conflicts.map((w) => `\`${w.id}\` by ${actorText(w.userId)} until ${slackDate(w.endsAt)}`).join('; ');
      return refuse(
        'conflict',
        `A window is already active for these targets in ${shown(c.env)}: ${list}. Nothing was changed.`,
        { conflicting: conflicts.map((w) => w.id) },
        conflicts.map((w) => w.id),
      );
    }
    // DWA-CFG-009: refuse when a matcher became broader than allowed.
    const maxMatched = config.limits.maxMatched;
    if (maxMatched !== undefined) {
      for (const p of plan) {
        let count: number;
        try {
          count = await this.d.grafana.countAlerts(p.entry.matchers);
        } catch (e) {
          return refuse('max_matched_unchecked', `Could not count the alerts that the matchers of ${shown(p.target)} match (${failureOf(e)}). Nothing was changed.`);
        }
        if (count > maxMatched) {
          return refuse('limit', `The matchers of ${shown(p.target)} match ${String(count)} alerts; the limit is ${String(maxMatched)}. Nothing was changed.`);
        }
      }
    }

    let windowId = this.d.newId();
    for (let i = 0; i < 5 && windows.has(windowId); i++) windowId = this.d.newId();
    if (windows.has(windowId)) throw new Error('window id collision');

    const now = this.d.now();
    const startsAt = new Date(now);
    const endsAt = new Date(now + c.duration * 60_000);
    const announcement: Announcement = {
      command: config.slack.command,
      status: 'starting',
      windowId,
      env: c.env,
      targets,
      startsAt,
      endsAt,
      userId: actor.userId,
      message: c.message,
      silences: [],
    };

    // DWA-SLK-004: announce first; if that fails, change nothing in Grafana.
    let ts: string;
    try {
      const r = renderAnnouncement(announcement);
      ts = await this.d.slack.post(ch.id, r.text, r.blocks);
    } catch (e) {
      const code = e instanceof SlackApiError ? e.code : 'unknown';
      this.d.log.audit('start_failed', { ...base, window: windowId, reason: 'announcement', slack_error: code }, 'warning');
      const text =
        code === 'not_in_channel'
          ? 'The app is not a member of this channel. Invite it, then try again. Nothing was changed.'
          : 'Could not post the announcement. Nothing was changed.';
      await actor.say(text);
      return { ok: false, reason: 'announcement_failed', text };
    }

    const comment = (p: PlanItem) =>
      formatMarker(
        {
          instance: config.limits.instance,
          windowId,
          channelId: ch.id,
          env: c.env,
          target: p.target,
          entries: p.entries,
          userId: actor.userId,
          ts,
        },
        commentSafe(c.message),
        this.d.markerKey,
      );
    const createdBy = actor.createdBy;

    const results: CreateResult[] = [];
    for (const p of plan) {
      results.push(
        await this.createOne(config, p, {
          matchers: p.entry.matchers,
          startsAt: new Date(now - STARTING_BACKDATE_MS),
          endsAt,
          createdBy,
          comment: comment(p),
        }, windowId),
      );
    }

    const created = results.filter((r) => r.id !== undefined);
    const failedCount = results.length - created.length;
    let status: WindowStatus = 'active';
    let lines: SilenceLine[] = results.map((r) =>
      r.id !== undefined
        ? { target: r.target, state: 'created', id: r.id }
        : { target: r.target, state: 'failed', failure: r.failure ?? 'rejected' },
    );
    let note: string | undefined;
    let lostRace: WindowView | undefined;

    if (failedCount > 0) {
      if (created.length > 0 && ch.onPartial === 'keep') {
        status = 'partial';
        note = 'Some silences failed; the others stay active (on_partial: keep).';
      } else {
        const rb = await this.rollback(config, windowId);
        lines = [
          ...lines.filter((l) => l.state === 'failed'),
          ...rb.lines,
        ];
        status = rb.stillActive ? 'failed, silences still active' : 'failed';
        if (created.length > 0) note = 'Some silences failed, so the window was rolled back (on_partial: rollback).';
      }
    }

    // DWA-LIM-005: after creation, the lexically lower window id wins a race on the same pair. Either side acts:
    // the loser withdraws itself, and the winner withdraws a higher window that finished its own check first.
    if (status === 'active' || status === 'partial') {
      const race = await this.raceRivals(config, ch.id, c.env, targets, windowId);
      if (race.winner !== undefined) {
        const rb = await this.rollback(config, windowId);
        lines = rb.lines;
        status = rb.stillActive ? 'failed, silences still active' : 'failed';
        note = `Window \`${race.winner.id}\` by ${actorText(race.winner.userId)} started for the same targets at the same time and wins; this one was withdrawn.`;
        lostRace = race.winner;
      } else if (race.beaten.length > 0) {
        note = await this.withdrawBeaten(config, ch.id, windowId, actor.userId, race.beaten);
      }
    }

    announcement.status = status;
    announcement.silences = lines;
    if (note !== undefined) announcement.note = note;
    await this.publish(ch.id, ts, announcement);

    if (status === 'active' || status === 'partial') {
      this.scheduleReminder(config, ch.id, windowId, ts, endsAt);
      this.scheduleEnded(ch.id, ts, announcement);
    }
    this.d.log.audit('start', {
      ...base,
      window: windowId,
      targets,
      status,
      ts,
      silences: lines.map((l) => ({ target: l.target, id: l.id, result: l.state, failure: l.failure })),
    }, status === 'active' ? 'info' : 'warning');
    if (status !== 'active' && status !== 'partial') {
      const text = `The window \`${windowId}\` was not opened: ${status}. See the announcement.`;
      await actor.say(text);
      if (lostRace !== undefined) return { ok: false, reason: 'conflict', text, windowId, status, conflicting: [lostRace.id] };
      return { ok: false, reason: 'window_failed', text, windowId, status };
    }
    if (actor.mention !== undefined) {
      // DWA-MEN-005: the final result of start goes to the channel as well ("also send to the channel").
      const r = plain(`Window \`${windowId}\` is ${status} for ${shown(c.env)}: ${shownList(targets)}, until ${slackDate(endsAt)}.`);
      try {
        await this.d.slack.post(ch.id, r.text, r.blocks, actor.mention.threadTs, true);
      } catch (e) {
        this.d.log.log('warning', 'final_reply_failed', { channel: ch.id, window: windowId, error: e });
      }
    }
    return { ok: true, windowId, status, env: c.env, targets, startsAt, endsAt };
  }

  /** One silence; retries only after a find shows it does not exist (DWA-GRA-007). */
  private async createOne(
    config: Config,
    p: PlanItem,
    s: Parameters<GrafanaApi['createSilence']>[0],
    windowId: string,
  ): Promise<CreateResult> {
    let last: FailureClass = 'timeout';
    for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt++) {
      if (attempt > 0) await this.d.sleep(500 * 3 ** (attempt - 1));
      try {
        return { target: p.target, id: await this.d.grafana.createSilence(s) };
      } catch (e) {
        if (!(e instanceof GrafanaError) || !e.retryable) return { target: p.target, failure: failureOf(e) };
        last = e.failure;
      }
      try {
        const state = await this.find(config);
        const existing = state.own.find(
          (o) =>
            o.marker.windowId === windowId &&
            o.marker.target === p.target &&
            sameMatchers(o.silence.matchers, p.entry.matchers),
        );
        if (existing) return { target: p.target, id: existing.silence.id };
      } catch {
        // Without a find we cannot prove the silence is absent, so we do not create again.
        // Rollback (or keep) still sweeps the window id afterwards.
        return { target: p.target, failure: last };
      }
    }
    return { target: p.target, failure: last };
  }

  private async rollback(config: Config, windowId: string): Promise<{ lines: SilenceLine[]; stillActive: boolean }> {
    try {
      const r = await this.expireWindow(config, windowId);
      return {
        lines: [
          ...r.expired.map((s): SilenceLine => ({ target: s.marker.target, state: 'expired', id: s.silence.id })),
          ...r.failed.map((f): SilenceLine => ({ target: f.s.marker.target, state: 'expire failed', id: f.s.silence.id, failure: f.failure })),
        ],
        stillActive: r.failed.length > 0,
      };
    } catch (e) {
      this.d.log.log('error', 'rollback_failed', { window: windowId, error: e });
      return { lines: [], stillActive: true };
    }
  }

  /** The windows of the same channel, env and a common target: the lowest id wins (DWA-LIM-005). */
  private async raceRivals(
    config: Config,
    channelId: string,
    env: string,
    targets: string[],
    windowId: string,
  ): Promise<{ winner: WindowView | undefined; beaten: WindowView[] }> {
    let state: FindResult;
    try {
      state = await this.find(config);
    } catch (e) {
      this.d.log.log('warning', 'race_check_failed', { window: windowId, error: e });
      return { winner: undefined, beaten: [] };
    }
    const rivals = [...windowsOf(state.own).values()]
      .filter((w) => w.id !== windowId && w.channelId === channelId && w.env === env)
      .filter((w) => targets.some((t) => w.targets.has(t)))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const first = rivals[0];
    if (first !== undefined && first.id < windowId) return { winner: first, beaten: [] };
    return { winner: undefined, beaten: rivals };
  }

  /** The winner of a race expires every silence of the higher windows, by window id, and says so in their thread. */
  private async withdrawBeaten(
    config: Config,
    channelId: string,
    windowId: string,
    userId: string,
    beaten: WindowView[],
  ): Promise<string> {
    const notes: string[] = [];
    for (const r of beaten) {
      let stillActive: boolean;
      try {
        stillActive = (await this.expireWindow(config, r.id)).failed.length > 0;
      } catch (e) {
        this.d.log.log('error', 'race_withdraw_failed', { window: windowId, rival: r.id, error: e });
        stillActive = true;
      }
      this.d.log.audit('race_withdrew', { channel: channelId, window: windowId, withdrawn: r.id, still_active: stillActive }, 'warning');
      const text = stillActive
        ? `Window \`${r.id}\` started for the same targets at the same time, but window \`${windowId}\` by ${actorText(userId)} wins. Some of its silences could not be ended: check them in Grafana.`
        : `Window \`${r.id}\` was withdrawn: window \`${windowId}\` by ${actorText(userId)} started for the same targets at the same time and wins.`;
      const post = plain(text);
      try {
        await this.d.slack.post(channelId, post.text, post.blocks, r.ts);
      } catch (e) {
        this.d.log.log('warning', 'race_notice_failed', { channel: channelId, rival: r.id, error: e });
      }
      notes.push(
        stillActive
          ? `Window \`${r.id}\` by ${actorText(r.userId)} started for the same targets at the same time and loses, but could not be fully ended: check Grafana.`
          : `Window \`${r.id}\` by ${actorText(r.userId)} started for the same targets at the same time and was withdrawn; this one wins.`,
      );
    }
    return notes.join('\n');
  }

  // ---- reminder (DWA-LIM-008): best effort, in process only ----

  private scheduleReminder(config: Config, channelId: string, windowId: string, ts: string, endsAt: Date): void {
    const lead = this.d.reminderLeadMs ?? 5 * 60_000;
    const delay = endsAt.getTime() - lead - this.d.now();
    // No reminder for a window that somebody extended beyond what a timer can wait for.
    if (delay <= 0 || delay > MAX_TIMER_MS) return;
    const handle = this.d.timers.set(() => {
      this.reminders.delete(windowId);
      void this.remind(config, channelId, windowId, ts);
    }, delay);
    this.reminders.set(windowId, handle);
  }

  private async remind(config: Config, channelId: string, windowId: string, ts: string): Promise<void> {
    try {
      const w = windowsOf((await this.find(config)).own).get(windowId);
      if (!w) return;
      const r = plain(`Deploy window \`${windowId}\` ends ${slackDate(w.endsAt)}. Run \`${config.slack.command} end\` when the deploy is done.`);
      await this.d.slack.post(channelId, r.text, r.blocks, ts);
    } catch (e) {
      this.d.log.log('warning', 'reminder_failed', { window: windowId, error: e });
    }
  }

  /** Cancels the reminder and the end-of-window timer of a window that `end` ended (DWA-LIM-008, DWA-ANN-004). */
  private cancelReminder(windowId: string): void {
    for (const timers of [this.reminders, this.finishers]) {
      const h = timers.get(windowId);
      if (h !== undefined) this.d.timers.clear(h);
      timers.delete(windowId);
    }
  }

  // ---- a window that ends by itself (DWA-ANN-004): best effort, in process, rebuilt at start ----

  private scheduleEnded(channelId: string, ts: string, a: Announcement, retries = 0): void {
    // Clamped: when it fires early, finishWindow sees the window still running and sets the timer again.
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, a.endsAt.getTime() - this.d.now()) + (this.d.endedGraceMs ?? 5_000));
    // A copy: the caller goes on to edit its announcement.
    const snapshot: Announcement = { ...a, silences: [...a.silences] };
    const handle = this.d.timers.set(() => {
      this.finishers.delete(a.windowId);
      void this.track(this.d.locks.run(channelId, () => this.finishWindow(channelId, ts, snapshot, retries)));
    }, delay);
    this.finishers.set(a.windowId, handle);
  }

  /** At the end time: if Grafana holds no live silence of the window, the announcement says "ended". */
  private async finishWindow(channelId: string, ts: string, a: Announcement, retries: number): Promise<void> {
    const config = this.d.config();
    try {
      const raw = await this.d.grafana.listSilences();
      const state = classify(raw, config.limits.instance, this.d.markerKey, config.limits);
      // A silence that the announcement lists and that is live in Grafana, but no longer counts as part of this
      // window (its comment was edited: no marker, a bad signature, another window), may still be muting alerts:
      // never say "ended" over it (DWA-ANN-004). Checked by id on the raw list, before the marker is read.
      const ids = new Set(a.silences.flatMap((l) => (l.id === undefined ? [] : [l.id])));
      const mine = new Set(state.own.filter((o) => o.marker.windowId === a.windowId).map((o) => o.silence.id));
      if (raw.some((s) => (s.state === 'active' || s.state === 'pending') && ids.has(s.id) && !mine.has(s.id))) {
        this.d.log.log('warning', 'ended_silence_still_live', { window: a.windowId, channel: channelId });
        return;
      }
      const live = windowsOf(state.own).get(a.windowId);
      if (live !== undefined) {
        // Somebody extended the silences in Grafana (the window is still running), or Grafana has not expired them yet.
        const running = live.endsAt.getTime() > this.d.now();
        if (running || retries < FINISH_RETRIES) {
          this.scheduleEnded(channelId, ts, { ...a, endsAt: live.endsAt }, running ? retries : retries + 1);
        } else {
          this.d.log.log('warning', 'ended_check_gave_up', { window: a.windowId, channel: channelId });
        }
        return;
      }
      const silences = a.silences.map((l): SilenceLine => (l.state === 'failed' ? l : { ...l, state: 'expired' }));
      await this.publish(channelId, ts, { ...a, status: 'ended', silences });
      this.d.log.log('info', 'window_ended_by_time', { window: a.windowId, channel: channelId });
    } catch (e) {
      this.d.log.log('warning', 'ended_update_failed', { window: a.windowId, error: e });
    }
  }

  // ---- end ----

  private async end(actor: Actor, c: Extract<Command, { kind: 'end' }>, ch: ChannelConfig, config: Config): Promise<EndOutcome> {
    const base = { channel: ch.id, user: actor.userId, env: c.env, targets: c.targets, message: c.message };
    if (c.targets.length === 0 && ch.select === 'explicit') {
      this.d.log.audit('end_refused', { ...base, reason: 'targets_required' }, 'warning');
      const text = `Name at least one target: ${shownList(ch.targets.keys())}`;
      await actor.say(text);
      return { ok: false, reason: 'targets_required', text };
    }
    let state: FindResult;
    try {
      state = await this.find(config);
    } catch (e) {
      return { ok: false, reason: 'grafana_unavailable', text: await this.grafanaDown(ch.id, (t) => actor.say(t), e) };
    }
    const matching = [...windowsOf(state.own).values()].filter(
      (w) =>
        w.channelId === ch.id &&
        (c.env === undefined || w.env === c.env) &&
        (c.targets.length === 0 || c.targets.some((t) => w.targets.has(t))),
    );
    if (matching.length === 0) {
      this.d.log.audit('end_none', base);
      const text = 'No active window matches.';
      await actor.say(text);
      return { ok: false, reason: 'none', text };
    }
    if (matching.length > 1) {
      this.d.log.audit('end_ambiguous', { ...base, windows: matching.map((w) => w.id) });
      const lines = matching.map((w) => `• \`${w.id}\` ${shown(w.env)}: ${shownList(w.targets.keys())}, by ${actorText(w.userId)}, until ${slackDate(w.endsAt)}`);
      const text = `Several windows match; nothing was ended. Repeat \`end\` with an environment or targets:\n${lines.join('\n')}`;
      await actor.say(text);
      return { ok: false, reason: 'ambiguous', text };
    }
    const w = matching[0];
    if (w === undefined) return { ok: false, reason: 'none', text: 'No active window matches.' };
    return this.endWindow(actor, c, ch, config, w, base);
  }

  /** Ends the selected silences of one window, replies in its thread, updates the announcement, audits. */
  private async endWindow(
    actor: Actor,
    c: { targets: string[]; message: string },
    ch: ChannelConfig,
    config: Config,
    w: WindowView,
    base: Record<string, unknown>,
  ): Promise<EndOutcome> {
    const selected = c.targets.length === 0 ? undefined : c.targets.filter((t) => w.targets.has(t));
    const notInWindow = c.targets.filter((t) => !w.targets.has(t));
    // DWA-FAIL-003: try every silence, report the ones that remain.
    const all = [...w.targets.values()].flatMap((t) => t.live);
    const toEnd = all.filter((o) => selected === undefined || selected.includes(o.marker.target));
    if (toEnd.length === 0) {
      this.d.log.audit('end_none', { ...base, window: w.id });
      const text = `Window \`${w.id}\` has no active silence for ${shownList(c.targets)}. Nothing was ended.`;
      await actor.say(text);
      return { ok: false, reason: 'none', text };
    }
    const expired: OwnSilence[] = [];
    const failed: { s: OwnSilence; failure: FailureClass }[] = [];
    for (const o of toEnd) {
      try {
        await this.d.grafana.expireSilence(o.silence.id);
        expired.push(o);
      } catch (e) {
        failed.push({ s: o, failure: failureOf(e) });
      }
    }
    const remaining = all.filter((o) => !expired.includes(o));
    const status = remaining.length === 0 ? 'ended' : 'partly ended';
    if (status === 'ended') this.cancelReminder(w.id);

    const endedTargets = [...new Set(expired.map((o) => o.marker.target))];
    const replyLines = [`Window \`${w.id}\` ${status} by ${actorText(actor.userId)}${endedTargets.length > 0 ? `: ${shownList(endedTargets)}` : ''}.`];
    if (c.message !== '') replyLines.push(`> ${slackEscape(c.message)}`);
    if (notInWindow.length > 0) replyLines.push(`Not part of this window, so not ended: ${shownList(notInWindow)}.`);
    for (const f of failed) replyLines.push(`• ${shown(f.s.marker.target)}: could not end \`${f.s.silence.id}\` (${f.failure})`);
    const r = plain(replyLines.join('\n'));
    try {
      await this.d.slack.post(ch.id, r.text, r.blocks, w.ts, actor.mention !== undefined);
    } catch (e) {
      this.d.log.log('warning', 'thread_reply_failed', { channel: ch.id, window: w.id, error: e });
      try {
        await this.d.slack.post(ch.id, r.text, r.blocks);
      } catch (e2) {
        this.d.log.log('error', 'end_reply_failed', { channel: ch.id, window: w.id, error: e2 });
        await actor.say(r.text);
      }
    }

    const ended: Announcement = {
      command: config.slack.command,
      status,
      windowId: w.id,
      env: w.env,
      targets: [...w.targets.keys()],
      startsAt: w.startsAt,
      endsAt: w.endsAt,
      userId: w.userId,
      message: w.message,
      silences: [
        ...expired.map((o): SilenceLine => ({ target: o.marker.target, state: 'expired', id: o.silence.id })),
        ...failed.map((f): SilenceLine => ({ target: f.s.marker.target, state: 'expire failed', id: f.s.silence.id, failure: f.failure })),
        ...remaining
          .filter((o) => !failed.some((f) => f.s === o))
          .map((o): SilenceLine => ({ target: o.marker.target, state: 'created', id: o.silence.id })),
      ],
    };
    if (w.ts === undefined) {
      // DWA-ST-004: the silences of this window name more than one announcement, so none is edited.
      this.d.log.log('warning', 'announcement_unverified', { channel: ch.id, window: w.id });
    } else {
      await this.publish(ch.id, w.ts, ended);
    }

    this.d.log.audit('end', {
      ...base,
      window: w.id,
      status,
      silences: [
        ...expired.map((o) => ({ target: o.marker.target, id: o.silence.id, result: 'expired' })),
        ...failed.map((f) => ({ target: f.s.marker.target, id: f.s.silence.id, result: 'failed', failure: f.failure })),
      ],
    }, failed.length > 0 ? 'warning' : 'info');
    return { ok: true, windowId: w.id, status, incomplete: failed.length > 0 };
  }

  // ---- HTTP API (DWA-API-006 to 008): the same start and end, for a caller that is not a Slack user ----

  /** Counts the call as a running command, so `drain` waits for it (DWA-API-013). */
  private track<T>(work: Promise<T>): Promise<T> {
    const done = work.then(() => undefined, () => undefined);
    this.running.add(done);
    void done.finally(() => this.running.delete(done));
    return work;
  }

  /** Opens a window for a caller whose request the HTTP layer already checked against its scope. */
  apiStart(config: Config, caller: ApiCaller, req: ApiStartRequest): Promise<StartOutcome> {
    const ch = config.channels.get(caller.channelId);
    if (ch === undefined) return Promise.reject(new Error('caller channel is not configured'));
    const actor = this.apiActor(caller);
    const c: Extract<Command, { kind: 'start' }> = { kind: 'start', duration: req.duration, env: req.env, envImplied: false, targets: req.targets, message: req.message };
    return this.track(route.run('api', () => this.d.locks.run(ch.id, () => this.start(actor, c, ch, config))));
  }

  /** Ends the window with this id when it is in the caller's channel and inside its scope (DWA-API-008). */
  apiEnd(config: Config, caller: ApiCaller, windowId: string): Promise<EndOutcome> {
    const ch = config.channels.get(caller.channelId);
    if (ch === undefined) return Promise.reject(new Error('caller channel is not configured'));
    const actor = this.apiActor(caller);
    return this.track(
      route.run('api', () =>
        this.d.locks.run(ch.id, async (): Promise<EndOutcome> => {
          const base = { channel: ch.id, user: actor.userId, window: windowId };
          let state: FindResult;
          try {
            state = await this.find(config);
          } catch (e) {
            return { ok: false, reason: 'grafana_unavailable', text: await this.grafanaDown(ch.id, (t) => actor.say(t), e) };
          }
          const w = windowsOf(state.own).get(windowId);
          if (w?.channelId !== ch.id) {
            this.d.log.audit('end_none', base);
            return { ok: false, reason: 'not_found', text: 'No active window with this id.' };
          }
          const inScope = caller.environments.includes(w.env) && [...w.targets.keys()].every((t) => caller.targets.includes(t));
          if (!inScope) return { ok: false, reason: 'not_allowed', text: 'This window is outside the scope of the caller.' };
          return this.endWindow(actor, { targets: [], message: '' }, ch, config, w, { channel: ch.id, user: actor.userId, env: w.env, targets: [], message: '' });
        }),
      ),
    );
  }

  // ---- list ----

  private async list(cmd: SlashCommand, ch: ChannelConfig, config: Config): Promise<void> {
    let state: FindResult;
    try {
      state = await this.find(config);
    } catch (e) {
      await this.grafanaDown(cmd.channelId, (t) => this.reply(cmd, t), e);
      return;
    }
    const windows = [...windowsOf(state.own).values()].filter((w) => w.channelId === ch.id);
    const foreign = state.foreign.filter((f) => f.channelId === ch.id).length;
    this.d.log.audit('list', { channel: ch.id, user: cmd.userId, windows: windows.map((w) => w.id), foreign });
    const lines = windows.map((w) => {
      const targets = [...w.targets.entries()]
        .map(([t, v]) => (v.live.length < v.expected ? `${shown(t)} (incomplete: ${String(v.live.length)} of ${String(v.expected)})` : shown(t)))
        .join(', ');
      const msg = w.message === '' ? '' : ` — ${slackEscape(w.message)}`;
      return `• \`${w.id}\` ${shown(w.env)}: ${targets}; until ${slackDate(w.endsAt)}; by ${actorText(w.userId)}${msg}`;
    });
    if (foreign > 0) lines.push(`• ${String(foreign)} silence(s) with a foreign marker (wrong format or signature); check them in Grafana.`);
    await this.reply(cmd, lines.length === 0 ? 'No active window in this channel.' : lines.join('\n'), false);
  }

  /** DWA-ST-007: after a restart, one audit line per active marked silence. */
  async logActiveAtStart(): Promise<void> {
    const config = this.d.config();
    try {
      const state = await this.find(config);
      for (const o of state.own) {
        this.d.log.audit('active_at_start', {
          window: o.marker.windowId,
          channel: o.marker.channelId,
          target: o.marker.target,
          ts: o.marker.ts,
          ends: o.silence.endsAt,
          silence: o.silence.id,
        });
      }
      // DWA-ANN-004, DWA-LIM-008: the timers of the running windows are rebuilt from what Grafana holds.
      for (const w of windowsOf(state.own).values()) {
        if (w.ts === undefined || !config.channels.has(w.channelId) || w.endsAt.getTime() <= this.d.now()) continue;
        const silences = [...w.targets.values()].flatMap((t) => t.live).map((o): SilenceLine => ({ target: o.marker.target, state: 'created', id: o.silence.id }));
        this.scheduleReminder(config, w.channelId, w.id, w.ts, w.endsAt);
        this.scheduleEnded(w.channelId, w.ts, {
          command: config.slack.command,
          status: 'active',
          windowId: w.id,
          env: w.env,
          targets: [...w.targets.keys()],
          startsAt: w.startsAt,
          endsAt: w.endsAt,
          userId: w.userId,
          message: w.message,
          silences,
        });
      }
    } catch (e) {
      this.d.log.log('warning', 'active_at_start_failed', { error: e });
    }
  }
}
