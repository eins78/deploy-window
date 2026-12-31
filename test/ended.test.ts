// covers: DWA-ANN-004, DWA-LIM-008 (T-ANN-3, T-LIM-8), DWA-API-007
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GrafanaError } from '../src/grafana.js';
import { parseConfigText } from '../src/config.js';
import { CH_A, FIXTURE_YAML, makeHarness, T0 } from './helpers.js';

const MIN = 60_000;
const GRACE = 5_000;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
type H = ReturnType<typeof makeHarness>;
/** Grafana expires every silence at its end time. */
const expireAll = (h: H) => { for (const s of h.grafana.silences) s.state = 'expired'; };

void describe('a window that ends by itself says "ended" (T-ANN-3, DWA-ANN-004)', () => {
  void it('at the end time the announcement becomes "ended", with every silence ended', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG');
    const updates = h.slack.updates.length;
    h.timers.advance(30 * MIN - 1000);
    await settle();
    assert.equal(h.slack.updates.length, updates, 'nothing before the end time');
    expireAll(h);
    h.timers.advance(1000 + GRACE);
    await settle();
    assert.equal(h.slack.updates.length, updates + 1);
    const last = h.slack.updates.at(-1);
    assert.equal(last?.ts, h.slack.posts[0]?.ts, 'the announcement itself is edited');
    assert.match(last?.text ?? '', /\*ended\*/);
    assert.doesNotMatch(last?.text ?? '', /\*active\*|silenced/);
    assert.match(last?.text ?? '', /API: ended `sil0001`/);
    assert.match(last?.text ?? '', /WEB: ended `sil0002`/);
    assert.ok(h.lines.some((l) => l.event === 'window_ended_by_time'));
    assert.equal(h.timers.pending.size, 0);
  });

  void it('a window that `end` ended earlier gets no second update, and no timer is left', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG');
    await h.run('end');
    const updates = h.slack.updates.length;
    assert.equal(h.timers.pending.size, 0);
    expireAll(h);
    h.timers.advance(31 * MIN);
    await settle();
    assert.equal(h.slack.updates.length, updates);
  });

  void it('a window that `end` ended for some targets only becomes "ended" at the end time', async () => {
    const h = makeHarness();
    await h.run('start 30m PROD');
    await h.run('end PROD api');
    assert.match(h.slack.lastUpdate(), /\*partly ended\*/);
    expireAll(h);
    h.timers.advance(30 * MIN + GRACE);
    await settle();
    const last = h.slack.updates.at(-1);
    assert.match(last?.text ?? '', /\*ended\*/);
    assert.doesNotMatch(last?.text ?? '', /silenced|still active/);
  });

  void it('a window that somebody extended in Grafana stays "active" and is checked again at the new end', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG api');
    const updates = h.slack.updates.length;
    for (const s of h.grafana.silences) s.endsAt = new Date(T0 + 40 * MIN).toISOString();
    h.timers.advance(30 * MIN + GRACE);
    await settle();
    assert.equal(h.slack.updates.length, updates, 'still running: no update');
    assert.equal(h.timers.pending.size, 1, 'checked again later');
    h.timers.advance(10 * MIN);
    await settle();
    assert.equal(h.slack.updates.length, updates, 'not before the new end time');
    expireAll(h);
    h.timers.advance(GRACE);
    await settle();
    assert.match(h.slack.updates.at(-1)?.text ?? '', /\*ended\*/);
    assert.match(h.slack.updates.at(-1)?.text ?? '', /<!date\^1768473600\^/, 'the new end time');
  });

  void it('Grafana that is slow to expire is asked again a few times, then DWA gives up without a wrong update', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG api');
    const updates = h.slack.updates.length;
    h.timers.advance(30 * MIN + GRACE);
    for (let i = 0; i < 4; i++) {
      await settle();
      h.timers.advance(GRACE);
    }
    await settle();
    assert.equal(h.slack.updates.length, updates);
    assert.ok(h.lines.some((l) => l.event === 'ended_check_gave_up'));
    assert.equal(h.timers.pending.size, 0);
  });

  void it('one late expiry within the retries still ends the announcement', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG api');
    h.timers.advance(30 * MIN + GRACE);
    await settle();
    expireAll(h);
    h.timers.advance(GRACE);
    await settle();
    assert.match(h.slack.updates.at(-1)?.text ?? '', /\*ended\*/);
  });

  void it('Grafana down at the end time: logged, no update, no crash', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG api');
    const updates = h.slack.updates.length;
    h.grafana.listError = new GrafanaError('timeout', 'x');
    h.timers.advance(30 * MIN + GRACE);
    await settle();
    assert.equal(h.slack.updates.length, updates);
    assert.ok(h.lines.some((l) => l.event === 'ended_update_failed'));
  });

  void it('a silence that is live but no longer counts as ours blocks the "ended" edit', async () => {
    const h = makeHarness({ markerKey: Buffer.alloc(32, 3) });
    await h.run('start 30m INTEG api');
    const updates = h.slack.updates.length;
    // The signature no longer verifies, so the silence is foreign, but it is still active in Grafana.
    for (const sil of h.grafana.silences) sil.comment = sil.comment.replace(/ u=\S+ /, ' u=U0EXAMPLE02 ');
    h.timers.advance(30 * MIN + GRACE);
    await settle();
    assert.equal(h.slack.updates.length, updates);
    assert.ok(h.lines.some((l) => l.event === 'ended_silence_still_live'));
  });

  void it('a listed silence whose marker was edited away blocks the "ended" edit too', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG api');
    const updates = h.slack.updates.length;
    for (const sil of h.grafana.silences) sil.comment = 'maintenance by hand';
    h.timers.advance(30 * MIN + GRACE);
    await settle();
    assert.equal(h.slack.updates.length, updates);
    assert.ok(h.lines.some((l) => l.event === 'ended_silence_still_live'));
    // Once it has really expired, the window is over.
    expireAll(h);
    h.timers.advance(GRACE);
    await settle();
    assert.equal(h.slack.updates.length, updates, 'the timer is not re-armed: no live silence was ours');
  });

  void it('a window extended beyond what a timer can wait for is checked at the timer limit, not at once', async () => {
    const limit = 2_147_483_647;
    const h = makeHarness();
    await h.run('start 30m INTEG api');
    for (const sil of h.grafana.silences) sil.endsAt = new Date(T0 + 40 * 24 * 60 * MIN).toISOString();
    h.timers.advance(30 * MIN + GRACE);
    await settle();
    const waits = [...h.timers.pending.values()].map((p) => p.at - h.clock.t);
    assert.equal(waits.length, 1);
    assert.ok((waits[0] ?? 0) > 20 * 24 * 60 * MIN && (waits[0] ?? 0) <= limit, `waits ${String(waits[0])} ms`);
    // After a restart the same window gets the end timer, within the limit, and no reminder.
    const h2 = makeHarness();
    h2.grafana.silences = h.grafana.silences;
    await h2.app.logActiveAtStart();
    const waits2 = [...h2.timers.pending.values()].map((p) => p.at - h2.clock.t);
    assert.equal(waits2.length, 1);
    assert.ok((waits2[0] ?? 0) <= limit);
  });

  void it('a window that failed to open has no timer', async () => {
    const h = makeHarness();
    h.grafana.onCreate = () => new GrafanaError('rejected', 'no', 400);
    await h.run('start 30m INTEG');
    assert.equal(h.timers.pending.size, 0);
  });

  void it('the end-of-window check waits for a running command of its channel (lock) and for drain', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG api');
    expireAll(h);
    h.timers.advance(30 * MIN + GRACE);
    const drained = h.app.drain(1000).then(() => 'drained');
    await settle();
    assert.equal(await drained, 'drained');
    assert.match(h.slack.updates.at(-1)?.text ?? '', /\*ended\*/);
  });
});

void describe('a window opened through the HTTP API ends the same way (DWA-API-007, DWA-ANN-004)', () => {
  const config = parseConfigText(`${FIXTURE_YAML}
http:
  enabled: true
  port: 18080
  callers:
    ci-api:
      token_env: T_CI_API
      channel: ${CH_A}
      targets: [api]
      environments: [integ]
      max_duration: 1h
`);
  const caller = config.http.callers.get('ci-api');

  void it('the announcement says "ended" at the end time, and DELETE leaves no timer', async () => {
    assert.ok(caller);
    const h = makeHarness({ config });
    const r = await h.app.apiStart(config, caller, { env: 'integ', targets: ['api'], duration: 30, message: '' });
    assert.ok(r.ok);
    expireAll(h);
    h.timers.advance(30 * MIN + GRACE);
    await settle();
    assert.match(h.slack.updates.at(-1)?.text ?? '', /\*ended\*/);
    assert.match(h.slack.updates.at(-1)?.text ?? '', /\*ci-api\* \(API\)/);

    const h2 = makeHarness({ config });
    const r2 = await h2.app.apiStart(config, caller, { env: 'integ', targets: ['api'], duration: 30, message: '' });
    assert.ok(r2.ok);
    assert.equal(h2.timers.pending.size, 2, 'a reminder and an end-of-window timer, as for a slash start');
    await h2.app.apiEnd(config, caller, r2.windowId);
    assert.equal(h2.timers.pending.size, 0);
    const updates = h2.slack.updates.length;
    expireAll(h2);
    h2.timers.advance(31 * MIN);
    await settle();
    assert.equal(h2.slack.updates.length, updates);
  });
});

void describe('after a restart (DWA-ANN-004, DWA-LIM-008)', () => {
  void it('the timers of a running window are rebuilt from Grafana: reminder and "ended"', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG');
    const ts = h.slack.posts[0]?.ts;
    const h2 = makeHarness();
    h2.grafana.silences = h.grafana.silences;
    await h2.app.logActiveAtStart();
    assert.equal(h2.timers.pending.size, 2);
    h2.timers.advance(25 * MIN);
    await settle();
    assert.equal(h2.slack.posts.at(-1)?.threadTs, ts, 'the reminder is posted in the thread');
    expireAll(h2);
    h2.timers.advance(5 * MIN + GRACE);
    await settle();
    const last = h2.slack.updates.at(-1);
    assert.equal(last?.ts, ts);
    assert.match(last?.text ?? '', /\*ended\*/);
    assert.match(last?.text ?? '', /API: ended `sil0001`/);
  });

  void it('a window that already ran out, a foreign silence and a window of an unmapped channel get no timer', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG');
    const h2 = makeHarness();
    h2.grafana.silences = h.grafana.silences.map((s) => ({ ...s, endsAt: new Date(T0 - MIN).toISOString() }));
    h2.grafana.addForeign('maintenance by hand');
    await h2.app.logActiveAtStart();
    assert.equal(h2.timers.pending.size, 0);
    const h3 = makeHarness();
    h3.grafana.silences = h.grafana.silences.map((s) => ({ ...s, comment: s.comment.replace(`ch=${CH_A}`, 'ch=C0UNMAPPED1') }));
    await h3.app.logActiveAtStart();
    assert.equal(h3.timers.pending.size, 0);
  });

  void it('a window whose silences name different announcements gets no timer', async () => {
    const h = makeHarness();
    await h.run('start 30m INTEG');
    const h2 = makeHarness();
    h2.grafana.silences = h.grafana.silences.map((s, i) => (i === 0 ? { ...s, comment: s.comment.replace(/ ts=\S+/, ' ts=1.1') } : s));
    await h2.app.logActiveAtStart();
    assert.equal(h2.timers.pending.size, 0);
  });
});
