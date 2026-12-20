import test from 'node:test';
import assert from 'node:assert/strict';
import { plan, refresh } from '../provider.js';

const time = minute => `2030-01-01T10:${minute}:00Z`;
const ms = minute => Date.parse(time(minute));
const from = { name: 'Park', stopId: 'park-1', parentId: 'park', lat: 1, lon: 2,
  scheduledDeparture: time(10), departure: time(12), scheduledTrack: '1', track: '2' };
const to = { name: 'Museum', stopId: 'museum', lat: 3, lon: 4,
  scheduledArrival: time(30), arrival: time(31), scheduledTrack: '3' };
const train = { tripId: 'test/+&:1', mode: 'REGIONAL_RAIL', routeShortName: 'RE1',
  displayName: 'RE1 (123)', headsign: 'Port', from, to, realTime: true, routeType: 106 };
const walk = { mode: 'WALK', from: { name: 'START', lat: 0, lon: 1 }, to: from,
  startTime: time('05'), endTime: time(10), realTime: false };
const search = () => plan('0,1', '3,4', ms('05'), 'b');
const result = (...legs) => ({ itineraries: [{ legs }] });

function mock(t, ...responses) {
  return t.mock.method(globalThis, 'fetch', async () => {
    assert.ok(responses.length, 'unexpected request');
    const data = responses.shift();
    return data instanceof Response ? data : Response.json(data);
  });
}

function request(call, path) {
  const [url, options] = call.arguments;
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, `https://api.transitous.org/api/${path}`);
  assert.match(new Headers(options.headers).get('user-agent'), /Rail\/\d.*https:\/\/github\.com\/berkulutas\/rail/);
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(parsed.searchParams.get('joinInterlinedLegs'), 'false');
  return parsed.searchParams;
}

test('plan requests only local transit, preserves walks, timings, tracks and target', async t => {
  const fetch = mock(t, result(walk, train));
  const [route] = await search();
  const q = request(fetch.mock.calls[0], 'v6/plan');
  assert.equal(q.get('fromPlace'), '0,1');
  assert.equal(q.get('toPlace'), '3,4');
  assert.equal(Date.parse(q.get('time')), ms('05'));
  assert.deepEqual(q.get('transitModes').split(',').sort(), ['BUS', 'REGIONAL_RAIL', 'SUBURBAN', 'SUBWAY', 'TRAM']);
  assert.equal(q.get('preTransitModes'), 'WALK');
  assert.equal(q.get('postTransitModes'), 'WALK');
  assert.ok(route.id && typeof route.id === 'string');
  assert.deepEqual([route.to, route.start, route.end], ['b', ms('05'), ms(31)]);
  const [foot, ride] = route.legs;
  assert.deepEqual([foot.trip, foot.live, foot.dep, foot.arr], ['', false, ms('05'), ms(10)]);
  assert.deepEqual([ride.trip, ride.line, ride.head, ride.from, ride.to], [train.tripId, 'RE1', 'Port', 'Park', 'Museum']);
  assert.deepEqual([ride.dep, ride.arr, ride.sd, ride.sa], [ms(12), ms(31), ms(10), ms(30)]);
  assert.deepEqual([ride.platform, ride.arrivalPlatform, ride.origin, ride.dest], ['2', '3', '1,2', '3,4']);
  assert.deepEqual([ride.live, ride.cancelled, ride.alert], [true, false, '']);
});

test('discards the entire itinerary for disallowed modes or conflicting long-distance metadata', async t => {
  const bad = [
    ...['AIRPLANE', 'RAIL', 'COACH', 'LONG_DISTANCE', 'HIGH_SPEED_RAIL', 'CAR', 'FERRY', 'METRO'].map(mode => ({ mode })),
    { routeShortName: 'ICE123' }, { displayName: 'RE1 / IC 42' }, { routeLongName: 'InterCity' },
    { agencyName: 'DB Fernverkehr AG' }, { tripShortName: 'EC9' }, { routeType: 101 }, { routeType: 102 },
    { mode: 'BUS', routeType: 202 }, { mode: 'BUS', routeType: 3, agencyName: 'FlixBus' }, { tripId: '' },
  ];
  const good = ['BUS', 'SUBWAY', 'TRAM', 'REGIONAL_RAIL', 'SUBURBAN'];
  mock(t, { itineraries: [
    ...bad.map(overrides => ({ legs: [train, walk, { ...train, ...overrides }] })),
    { legs: [walk] }, ...good.map(mode => ({ legs: [{ ...train, routeType: undefined, mode, tripId: mode }] })),
  ] });
  const routes = await search();
  assert.deepEqual(routes.map(r => r.legs[0].trip), good);
  assert.equal(new Set(routes.map(r => r.id)).size, good.length);
});

test('v1 refresh follows the booked stops inside a longer trip, not the termini or an earlier visit', async t => {
  const full = { ...train, mode: 'METRO', routeType: 109, routeShortName: 'S1 (123)',
    from: { ...from, scheduledDeparture: time('01'), departure: time('02') },
    to: { ...to, name: 'Port', stopId: 'port', arrival: time(50), scheduledArrival: time(50) },
    alerts: [{ headerText: 'Works' }], intermediateStops: [
      { ...from, stopId: 'park-5', track: '5', departure: time(15) },
      { name: 'Bridge', cancelled: true, alerts: [{ headerText: 'Works' }] },
      { ...to, arrival: time(37), track: '6', alerts: [{ descriptionText: 'Use stairs' }] },
      { name: 'Far away', alerts: [{ headerText: 'Outside segment' }] },
    ] };
  const fetch = mock(t, result({ ...train, mode: 'SUBURBAN', routeType: 109, routeShortName: 'S1' }),
    { legs: [{ ...train, tripId: 'other' }, full] });
  const [route] = await search();
  const before = { ...route.legs[0], extra: 'preserved' };
  const updated = await refresh(before);
  assert.equal(request(fetch.mock.calls[1], 'v1/trip').get('tripId'), train.tripId);
  assert.deepEqual([updated.line, updated.extra, updated.from, updated.to], ['S1', 'preserved', 'Park', 'Museum']);
  assert.deepEqual([updated.dep, updated.arr, updated.sd, updated.sa], [ms(15), ms(37), ms(10), ms(30)]);
  assert.deepEqual([updated.platform, updated.arrivalPlatform, updated.live, updated.cancelled], ['5', '6', true, false]);
  assert.equal(updated.alert.match(/Works/g).length, 1);
  assert.match(updated.alert, /Use stairs/);
  assert.doesNotMatch(updated.alert, /Outside/);
  assert.equal(before.dep, ms(12));
});

test('explicit cancellation on trip or either booked stop; no inferred realtime or stale predictions', async t => {
  const scheduled = { ...train, realTime: undefined, from: { ...from, departure: undefined, track: undefined },
    to: { ...to, arrival: undefined } };
  mock(t, result(train), { legs: [scheduled] }, ...[
    { cancelled: true }, { from: { ...from, cancelled: true } }, { to: { ...to, cancelled: true } },
  ].map(patch => ({ legs: [{ ...train, ...patch }] })));
  const [route] = await search();
  const leg = await refresh(route.legs[0]);
  assert.deepEqual([leg.live, leg.dep, leg.arr, leg.platform], [false, ms(10), ms(30), '1']);
  for (let i = 0; i < 3; i++) assert.equal((await refresh(leg)).cancelled, true);
});

test('trip-level realtime never overrides missing or inconsistent data for this segment', async t => {
  mock(t, { itineraries: ['NO_RT_DATA', 'INCONSISTENT_RT', 'PREDICTED'].map(arrivalTimestampReason =>
    ({ legs: [{ ...train, to: { ...to, arrivalTimestampReason } }] })) });
  assert.deepEqual((await search()).map(route => route.legs[0].live), [false, false, true]);
});

test('unknown, reversed, non-local and unmatched trips fail rather than reusing the plan', async t => {
  const invalid = [{ tripId: 'other' }, { from: to, to: from }, { mode: 'LONG_DISTANCE' },
    { to: { ...to, name: 'Unrelated', stopId: 'unrelated' } }, { to: { ...to, scheduledArrival: time(44) } }];
  mock(t, result(train), ...invalid.map(patch => ({ legs: [{ ...train, ...patch }] })), { legs: [] });
  const [route] = await search();
  for (let i = 0; i <= invalid.length; i++) await assert.rejects(refresh(route.legs[0]));
  await assert.rejects(refresh({ trip: '' }));
});

test('no connections is distinct from HTTP failure or malformed upstream data', async t => {
  mock(t, { itineraries: [] }, new Response('do not expose', { status: 503 }), {},
    result({ ...train, from: { ...from, departure: 'invalid' } }));
  assert.deepEqual(await search(), []);
  await assert.rejects(search(), error => /503/.test(error.message) && !error.message.includes('do not expose'));
  await assert.rejects(search());
  await assert.rejects(search());
});
