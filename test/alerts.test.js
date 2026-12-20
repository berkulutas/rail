import test from 'node:test';
import assert from 'node:assert/strict';
import { events, ALIGHT_WINDOW_MS, TIGHT_TRANSFER_MS, DELAY_CHANGE_MS } from '../alerts.js';

const BASE = Date.UTC(2026, 0, 15, 8, 0, 0);
const m = (minutes) => BASE + minutes * 60000;

function makeLeg(overrides = {}) {
  return {
    trip: 'T1',
    line: 'RE1',
    head: 'Central',
    from: 'Alpha',
    to: 'Bravo',
    dep: m(0),
    arr: m(10),
    sd: m(0),
    sa: m(10),
    platform: '1',
    arrivalPlatform: '2',
    live: true,
    cancelled: false,
    origin: 'o',
    dest: 'd',
    alert: '',
    ...overrides,
  };
}

function makeRoute(legs, id = 'R1') {
  return {
    id,
    legs,
    to: 'target',
    start: legs[0] ? legs[0].dep : BASE,
    end: legs[legs.length - 1] ? legs[legs.length - 1].arr : BASE,
  };
}

function makeActive(legs, index = 0, extra = {}) {
  return { route: makeRoute(legs), index, checked: BASE, stale: false, ...extra };
}

function ids(list) {
  return list.map((e) => e.id);
}

function findByPrefix(list, prefix) {
  return list.filter((e) => e.id.startsWith(prefix));
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

test('returns nothing for invalid active or out-of-range index', () => {
  assert.deepEqual(events(null, null, BASE), []);
  assert.deepEqual(events({ route: { legs: 'nope' }, index: 0 }, null, BASE), []);
  assert.deepEqual(events(makeActive([makeLeg()], 3), null, BASE), []);
  assert.deepEqual(events(makeActive([makeLeg()], -1), null, BASE), []);
  assert.deepEqual(events(makeActive([makeLeg({ trip: '' })], 0), null, BASE), []);
  assert.deepEqual(events(makeActive([makeLeg()], 0), null, Number.NaN), []);
});

test('alight reminder fires in the last 5 minutes with next platform', () => {
  const first = makeLeg({ to: 'Charlie', arr: m(10), sa: m(10) });
  const next = makeLeg({
    trip: 'T2',
    line: 'S3',
    head: 'Delta',
    from: 'Charlie',
    to: 'Delta',
    dep: m(16),
    arr: m(30),
    sd: m(16),
    sa: m(30),
    platform: '7',
  });
  const active = makeActive([first, next], 0);

  assert.equal(events(active, null, m(10) - ALIGHT_WINDOW_MS - 1000).filter((e) => e.id.startsWith('alight:')).length, 0);

  const atFive = events(active, null, m(10) - ALIGHT_WINDOW_MS);
  const alight = findByPrefix(atFive, 'alight:');
  assert.equal(alight.length, 1);
  assert.match(alight[0].title, /5 min/);
  assert.match(alight[0].title, /Charlie/);
  assert.match(alight[0].body, /Charlie/);
  assert.match(alight[0].body, /platform 7/);

  const atFour = events(active, null, m(6));
  const alightFour = findByPrefix(atFour, 'alight:');
  assert.equal(alightFour.length, 1);
  assert.match(alightFour[0].title, /4 min/);
  assert.equal(alightFour[0].id, alight[0].id);

  const atArrival = events(active, null, m(10));
  assert.equal(findByPrefix(atArrival, 'alight:').length, 0);

  const after = events(active, null, m(12));
  assert.equal(findByPrefix(after, 'alight:').length, 0);
});

test('final-leg alight reminder mentions arrival platform and not a next platform', () => {
  const active = makeActive([makeLeg({ to: 'Bravo', arrivalPlatform: '9' })], 0);
  const list = events(active, null, m(7));
  const alight = findByPrefix(list, 'alight:');
  assert.equal(alight.length, 1);
  assert.match(alight[0].body, /Bravo/);
  assert.match(alight[0].body, /Arrival platform 9/);
  assert.doesNotMatch(alight[0].body, /Next connection/);
});

test('alight reminder uses scheduled time when active is stale and suppresses live claims', () => {
  // Live data claims arrival at 20 with a 10 minute delay and platform 9,
  // but the feed is stale: schedule says arrival 10 and platform was 1.
  const leg = makeLeg({
    live: true,
    arr: m(20),
    sa: m(10),
    platform: '9',
  });
  const previous = makeLeg({ live: true, arr: m(20), sa: m(10), platform: '1' });
  const active = makeActive([leg], 0, { stale: true });
  const prevActive = makeActive([previous], 0);
  const list = events(active, prevActive, m(6));
  const alight = findByPrefix(list, 'alight:');
  assert.equal(alight.length, 1);
  assert.match(alight[0].title, /4 min/);
  assert.equal(findByPrefix(list, 'delay:').length, 0);
  assert.equal(findByPrefix(list, 'platform:').length, 0);

  // 14 minutes before the stale live arrival, but only 4 before schedule -> remind.
  // 12 minutes before schedule and 22 before live arrival comes via m(?), check no reminder early:
  const early = events(active, null, m(1));
  assert.equal(findByPrefix(early, 'alight:').length, 0);
});

test('alight reminder is not emitted for a cancelled leg', () => {
  const active = makeActive([makeLeg({ cancelled: true })], 0);
  const list = events(active, null, m(8));
  assert.equal(findByPrefix(list, 'alight:').length, 0);
  assert.equal(findByPrefix(list, 'cancel:').length, 1);
});

test('alight reminder mentions a cancelled next connection instead of its platform', () => {
  const first = makeLeg({ to: 'Charlie' });
  const next = makeLeg({ trip: 'T2', from: 'Charlie', platform: '7', dep: m(16), cancelled: true });
  const active = makeActive([first, next], 0);
  const list = events(active, null, m(7));
  const alight = findByPrefix(list, 'alight:');
  assert.equal(alight.length, 1);
  assert.match(alight[0].body, /cancelled/);
  assert.doesNotMatch(alight[0].body, /platform 7/);
});

test('delay change of at least 3 minutes is reported, smaller changes are ignored', () => {
  const previous = makeLeg({ arr: m(10), sa: m(10) });
  const prevActive = makeActive([previous], 0);

  const plusTwo = makeLeg({ arr: m(12), sa: m(10) });
  assert.equal(findByPrefix(events(makeActive([plusTwo], 0), prevActive, m(1)), 'delay:').length, 0);

  // Exactly 3 minutes later: threshold is inclusive.
  const plusThree = makeLeg({ arr: m(13), sa: m(10) });
  const list = events(makeActive([plusThree], 0), prevActive, m(1));
  const delay = findByPrefix(list, 'delay:');
  assert.equal(delay.length, 1);
  assert.match(delay[0].title, /3 min/);
  assert.match(delay[0].body, /3 min/);
  assert.equal(delay[0].id.includes(':3'), true);

  // Same state again yields the same stable ID.
  const again = events(makeActive([plusThree], 0), makeActive([plusThree], 0), m(1));
  assert.equal(findByPrefix(again, 'delay:').length, 0);
  assert.equal(events(makeActive([plusThree], 0), prevActive, m(2))[0].id, delay[0].id);
});

test('delay reduction is reported and returning to schedule is distinct', () => {
  const prevActive = makeActive([makeLeg({ arr: m(15), sa: m(10) })], 0); // 5 min late
  const reduced = makeLeg({ arr: m(11), sa: m(10) }); // 1 min late
  const listReduced = events(makeActive([reduced], 0), prevActive, m(1));
  const reducedEvent = findByPrefix(listReduced, 'delay:');
  assert.equal(reducedEvent.length, 1);
  assert.match(reducedEvent[0].title, /reduced/i);
  assert.match(reducedEvent[0].body, /1 min late instead of 5 min/);

  const onTime = makeLeg({ arr: m(10), sa: m(10) });
  const listOnTime = events(makeActive([onTime], 0), makeActive([makeLeg({ arr: m(10) + DELAY_CHANGE_MS, sa: m(10) })], 0), m(1));
  const onTimeEvent = findByPrefix(listOnTime, 'delay:');
  assert.equal(onTimeEvent.length, 1);
  assert.match(onTimeEvent[0].title, /Back on schedule/i);
  assert.equal(onTimeEvent[0].id.includes(':0'), true);
});

test('no delay or platform claims without a baseline or when live data is absent/stale', () => {
  const delayed = makeLeg({ arr: m(15), sa: m(10), platform: '4' });
  // No previous active: no change baseline.
  const initial = events(makeActive([delayed], 0), null, m(1));
  assert.equal(findByPrefix(initial, 'delay:').length, 0);
  assert.equal(findByPrefix(initial, 'platform:').length, 0);

  // Current not live: do not treat feed loss as "back on schedule".
  const prev = makeActive([makeLeg({ arr: m(15), sa: m(10), live: true, platform: '4' })], 0);
  const notLive = makeLeg({ arr: m(10), sa: m(10), live: false, platform: '4' });
  const list = events(makeActive([notLive], 0), prev, m(1));
  assert.equal(findByPrefix(list, 'delay:').length, 0);

  // Previous snapshot stale: no change comparison.
  const stalePrev = makeActive([makeLeg({ platform: '1' })], 0, { stale: true });
  const curr = makeActive([makeLeg({ platform: '4' })], 0);
  assert.equal(findByPrefix(events(curr, stalePrev, m(1)), 'platform:').length, 0);
});

test('platform changes are reported for the current ride and upcoming connections', () => {
  const first = makeLeg({ platform: '2', to: 'Charlie' });
  const next = makeLeg({ trip: 'T2', from: 'Charlie', dep: m(16), platform: '5' });
  const active = makeActive([first, next], 0);

  const prevFirst = makeLeg({ platform: '1', to: 'Charlie' });
  const prevNext = makeLeg({ trip: 'T2', from: 'Charlie', dep: m(16), platform: '4' });
  const prevActive = makeActive([prevFirst, prevNext], 0);

  const list = events(active, prevActive, m(1));
  const platforms = findByPrefix(list, 'platform:');
  assert.equal(platforms.length, 2);
  assert.equal(platforms.some((e) => /platform 2 instead of 1/.test(e.body)), true);
  assert.equal(platforms.some((e) => /Charlie.*platform 5 instead of 4/.test(e.body)), true);

  // Unchanged platforms produce nothing.
  const same = events(active, makeActive([first, next], 0), m(1));
  assert.equal(findByPrefix(same, 'platform:').length, 0);
});

test('cancellations are reported for current and upcoming legs with stable IDs', () => {
  const current = makeLeg({ trip: 'T1', cancelled: true });
  const future = makeLeg({ trip: 'T2', line: 'S2', head: 'Delta', from: 'Bravo', to: 'Delta', cancelled: true });
  const active = makeActive([current, future], 0);

  const list = events(active, null, m(1));
  const cancellations = findByPrefix(list, 'cancel:');
  assert.equal(cancellations.length, 2);
  assert.match(cancellations[0].title, /cancelled/i);
  assert.match(cancellations[1].body, /S2 Delta/);

  const again = events(active, null, m(2));
  assert.deepEqual(ids(cancellations), ids(findByPrefix(again, 'cancel:')));
});

test('tight and missed transfers are detected from arriving to next departure', () => {
  const first = makeLeg({ to: 'Charlie', arr: m(10), sa: m(10) });
  const tightNext = makeLeg({ trip: 'T2', from: 'Charlie', dep: m(12), platform: '6' });
  const tight = findByPrefix(events(makeActive([first, tightNext], 0), null, m(1)), 'transfer:');
  assert.equal(tight.length, 1);
  assert.match(tight[0].title, /Tight transfer/i);
  assert.match(tight[0].body, /2 min/);
  assert.match(tight[0].body, /platform 6/);
  assert.match(tight[0].body, /Charlie/);

  const comfortableNext = makeLeg({ trip: 'T2', from: 'Charlie', dep: m(10) + TIGHT_TRANSFER_MS });
  assert.equal(findByPrefix(events(makeActive([first, comfortableNext], 0), null, m(1)), 'transfer:').length, 0);

  const missedNext = makeLeg({ trip: 'T2', from: 'Charlie', dep: m(9) });
  const missed = findByPrefix(events(makeActive([first, missedNext], 0), null, m(1)), 'transfer:');
  assert.equal(missed.length, 1);
  assert.match(missed[0].title, /Missed connection/i);
  assert.equal(missed[0].id.startsWith('transfer:missed:'), true);
});

test('transfer checks skip walk legs and cancelled connections', () => {
  const first = makeLeg({ to: 'Charlie', arr: m(10), sa: m(10) });
  const walk = makeLeg({
    trip: '',
    line: '',
    head: '',
    from: 'Charlie',
    to: 'Charlie Platform',
    dep: m(10),
    arr: m(12),
    sd: m(10),
    sa: m(12),
    platform: '',
  });
  const next = makeLeg({ trip: 'T2', from: 'Charlie Platform', to: 'Delta', dep: m(13), platform: '3' });
  const active = makeActive([first, walk, next], 0);
  const list = events(active, null, m(1));
  const transfer = findByPrefix(list, 'transfer:');
  assert.equal(transfer.length, 1);
  assert.match(transfer[0].title, /Tight transfer/i);

  const cancelledNext = makeLeg({ trip: 'T2', from: 'Charlie Platform', dep: m(13), cancelled: true });
  const listCancelled = events(makeActive([first, walk, cancelledNext], 0), null, m(1));
  assert.equal(findByPrefix(listCancelled, 'transfer:').length, 0);
  assert.equal(findByPrefix(listCancelled, 'cancel:').length, 1);
});

test('stale transfer uses scheduled times instead of stale live times', () => {
  const first = makeLeg({ live: true, arr: m(20), sa: m(10) });
  const next = makeLeg({ trip: 'T2', from: 'Bravo', live: true, dep: m(8), sd: m(14) });
  const active = makeActive([first, next], 0, { stale: true });
  const transfer = findByPrefix(events(active, null, m(1)), 'transfer:');
  assert.equal(transfer.length, 1);
  assert.equal(transfer[0].id.startsWith('transfer:tight:'), true);
});

test('service alerts are surfaced once per leg and change ID when text changes', () => {
  const alertText = 'Buses replace trains between Alpha and Echo.';
  const first = makeLeg({ trip: 'T1', alert: alertText, arr: m(30), sa: m(30) });
  const next = makeLeg({ trip: 'T2', from: 'Bravo', dep: m(40), alert: 'Delays of about 10 minutes.' });
  const active = makeActive([first, next], 0);

  const list = events(active, null, m(1));
  const alerts = findByPrefix(list, 'alert:');
  assert.equal(alerts.length, 2);
  assert.match(alerts[0].body, /Buses replace trains/);
  assert.match(alerts[1].body, /Delays of about 10 minutes/);

  const again = events(active, null, m(2));
  assert.deepEqual(ids(alerts), ids(findByPrefix(again, 'alert:')));

  const changed = makeActive([makeLeg({ trip: 'T1', alert: 'Line closed. Use replacement bus.', arr: m(30), sa: m(30) })], 0);
  const changedAlerts = findByPrefix(events(changed, null, m(1)), 'alert:');
  assert.equal(changedAlerts.length, 1);
  assert.notEqual(changedAlerts[0].id, alerts[0].id);
  assert.match(changedAlerts[0].body, /replacement bus/);
});

test('event IDs are deterministic across ticks and inputs are not mutated', () => {
  const first = makeLeg({ to: 'Charlie', arr: m(10), sa: m(10), platform: '2' });
  const next = makeLeg({ trip: 'T2', from: 'Charlie', dep: m(12), sd: m(12), platform: '6' });
  const active = makeActive([first, next], 0);
  const previous = makeActive([
    makeLeg({ to: 'Charlie', arr: m(10), sa: m(10), platform: '1' }),
    makeLeg({ trip: 'T2', from: 'Charlie', dep: m(12), sd: m(12), platform: '5' }),
  ], 0);

  deepFreeze(active);
  deepFreeze(previous);

  const a = events(active, previous, m(6));
  const b = events(active, previous, m(7));
  assert.deepEqual(ids(a), ids(b));
  const unique = new Set(ids(a));
  assert.equal(unique.size, ids(a).length);
  for (const event of a) {
    assert.deepEqual(Object.keys(event).sort(), ['body', 'id', 'title']);
    assert.equal(typeof event.id, 'string');
    assert.equal(typeof event.title, 'string');
    assert.equal(typeof event.body, 'string');
    assert.ok(event.title.length > 0);
    assert.ok(event.body.length > 0);
  }
});
