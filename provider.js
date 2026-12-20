import { randomUUID } from 'node:crypto';

const modes = ['TRAM', 'BUS', 'SUBWAY', 'REGIONAL_RAIL', 'SUBURBAN'];
const express = /(?:^|[^a-z])(?:ICE|IC|EC|ECE|EN|NJ|RJX?|TGV|THA|FLX|ES|AVE|EIP|EIC|IR)(?![a-z])|(?:inter|euro)[ -]?city|eurostar|nightjet|railjet|thalys|flix(?:train|bus)|fern(?:verkehr|bus|zug)|long[ -]?distance|high[ -]?speed/i;

async function request(path, params) {
  // Keep through services split: every boarded trip must pass the local-only check.
  const query = new URLSearchParams({ ...params, joinInterlinedLegs: false, language: 'en' });
  const response = await fetch(`https://api.transitous.org/api/${path}?${query}`, {
    headers: { 'User-Agent': 'Rail/1.0 (+https://github.com/berkulutas/rail)', Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Transitous returned HTTP ${response.status}`);
  return response.json();
}

function local(leg, tripLookup = false) {
  // v1 calls v6's SUBURBAN mode METRO. Never request generic RAIL or TRANSIT.
  const mode = tripLookup && leg.mode === 'METRO' ? 'SUBURBAN' : leg.mode;
  if (!modes.includes(mode) || typeof leg.tripId !== 'string' || !leg.tripId.trim()) return false;
  const type = Number(leg.routeType);
  // Extended GTFS rail types must be regional/suburban. Coaches are not local buses.
  if (type >= 100 && type < 200 && ![106, 109].includes(type)) return false;
  if (type >= 200 && type < 300) return false;
  return ![leg.routeShortName, leg.routeLongName, leg.displayName, leg.tripShortName, leg.agencyName]
    .some(name => name && express.test(name));
}

function epoch(value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('Invalid Transitous time');
  return ms;
}

function coord(stop) {
  if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) throw new Error('Invalid Transitous stop');
  return `${stop.lat},${stop.lon}`;
}

function alertText(leg, stops) {
  const messages = new Set();
  for (const item of [leg, ...stops]) {
    for (const alert of item.alerts ?? []) {
      for (const text of [alert.headerText, alert.descriptionText]) {
        if (text?.trim()) messages.add(text.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi,'&').replace(/\s+/g,' ').trim());
      }
    }
  }
  return [...messages].join(' · ');
}

function stopsOf(leg) {
  return [leg.from, ...(leg.intermediateStops ?? []), leg.to];
}

function normalize(leg, stops, original) {
  const from = stops[0];
  const to = stops.at(-1);
  const walk = leg.mode === 'WALK';
  // Trip-level timestamps refer to the termini, not necessarily our segment.
  const start = from.departure ?? (from === leg.from ? leg.startTime : undefined);
  const end = to.arrival ?? (to === leg.to ? leg.endTime : undefined);
  const sd = original?.sd ?? epoch(from.scheduledDeparture ?? leg.scheduledStartTime ?? start);
  const sa = original?.sa ?? epoch(to.scheduledArrival ?? leg.scheduledEndTime ?? end);
  return {
    ...original,
    mode: original?.mode ?? leg.mode,
    trip: walk ? '' : leg.tripId,
    line: original?.line ?? (walk ? 'Walk' : leg.routeShortName || leg.displayName || leg.routeLongName || leg.mode),
    head: leg.headsign || original?.head || '',
    from: from.name === 'START' ? 'Start' : from.name, to: to.name === 'END' ? 'Destination' : to.name,
    origin: coord(from), dest: coord(to),
    fromId: from.stopId, toId: to.stopId, fromParent: from.parentId, toParent: to.parentId,
    sd, sa, dep: start == null ? sd : epoch(start), arr: end == null ? sa : epoch(end),
    platform: String(from.track || from.scheduledTrack || ''),
    arrivalPlatform: String(to.track || to.scheduledTrack || ''),
    live: !walk && leg.realTime === true && start != null && end != null &&
      [from.departureTimestampReason, to.arrivalTimestampReason].every(reason =>
        reason == null || ['PREDICTED', 'PROPAGATED', 'OBSERVED'].includes(reason)),
    cancelled: [leg, from, to].some(item => item.cancelled === true),
    alert: alertText(leg, stops),
  };
}

export async function plan(fromPlace, toPlace, epochMs, targetId) {
  const data = await request('v6/plan', {
    fromPlace, toPlace, time: new Date(epochMs).toISOString(), transitModes: modes.join(','),
    preTransitModes: 'WALK', postTransitModes: 'WALK', directModes: '',
  });
  if (!Array.isArray(data?.itineraries)) throw new Error('Invalid Transitous plan');
  const routes = [];
  for (const itinerary of data.itineraries) {
    const rides = itinerary.legs.filter(leg => leg.mode !== 'WALK');
    if (!rides.length || !rides.every(leg => local(leg))) continue;
    const legs = itinerary.legs.map(leg => normalize(leg, stopsOf(leg)));
    routes.push({ id: randomUUID(), legs, to: targetId, start: legs[0].dep, end: legs.at(-1).arr });
  }
  return routes;
}

function matches(stop, id, parent, name, scheduled, expected) {
  // A platform change can change the stop ID. Scheduled time distinguishes repeated calls.
  if (scheduled != null && epoch(scheduled) !== expected) return false;
  return (id && stop.stopId === id) || (parent && stop.parentId === parent) ||
    (scheduled != null && name && stop.name === name);
}

export async function refresh(leg) {
  if (!leg.trip) throw new Error('Missing transit trip');
  const data = await request('v1/trip', { tripId: leg.trip });
  const trip = data?.legs?.find(item => item.tripId === leg.trip);
  if (!trip || !local(trip, true)) throw new Error('Unknown local trip');
  const stops = stopsOf(trip);
  const start = stops.findIndex(s => matches(s, leg.fromId, leg.fromParent, leg.from, s.scheduledDeparture, leg.sd));
  const end = stops.findIndex((s, i) => i > start && matches(s, leg.toId, leg.toParent, leg.to, s.scheduledArrival, leg.sa));
  if (start < 0 || end < 0) throw new Error('Unknown trip segment');
  return normalize(trip, stops.slice(start, end + 1), leg);
}
