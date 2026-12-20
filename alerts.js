// Pure alert event generation for the currently followed journey.
// events(active, previousActiveOrNull, nowMs) -> [{ id, title, body }]
// No imports; English copy only; deterministic IDs (caller dedupes per boarding).

const MIN = 60000;
export const ALIGHT_WINDOW_MS = 5 * MIN;
export const TIGHT_TRANSFER_MS = 5 * MIN;
export const DELAY_CHANGE_MS = 3 * MIN;

function isTransit(leg) {
  return Boolean(leg) && typeof leg.trip === 'string' && leg.trip.trim() !== '';
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function effectiveDep(leg, stale) {
  if (stale) return finite(leg.sd) ? leg.sd : leg.dep;
  return finite(leg.dep) ? leg.dep : leg.sd;
}

function effectiveArr(leg, stale) {
  if (stale) return finite(leg.sa) ? leg.sa : leg.arr;
  return finite(leg.arr) ? leg.arr : leg.sa;
}

// Delay relative to schedule, preferring the arrival (what the traveller feels).
// Returns milliseconds; live values are only meaningful when the feed is fresh.
function delayOf(leg) {
  if (finite(leg.arr) && finite(leg.sa)) return leg.arr - leg.sa;
  if (finite(leg.dep) && finite(leg.sd)) return leg.dep - leg.sd;
  return 0;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function platformOf(leg) {
  return text(leg && leg.platform);
}

function serviceName(leg) {
  const line = text(leg.line);
  const head = text(leg.head);
  const name = [line, head].filter(Boolean).join(' ');
  if (name) return name;
  const trip = text(leg.trip);
  return trip ? `Trip ${trip}` : 'Service';
}

function ends(leg) {
  const from = text(leg.from);
  const to = text(leg.to);
  if (from && to) return `from ${from} to ${to}`;
  if (to) return `to ${to}`;
  if (from) return `from ${from}`;
  return '';
}

function hashText(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function scopeOf(route, index) {
  const id = route && route.id != null ? String(route.id) : '';
  return `${id}:${index}`;
}

function nextTransitLeg(legs, fromIndex) {
  for (let j = fromIndex + 1; j < legs.length; j += 1) {
    if (isTransit(legs[j])) return { leg: legs[j], index: j };
  }
  return null;
}

export function events(active, previousActiveOrNull, nowMs) {
  if (!active || !active.route || !Array.isArray(active.route.legs)) return [];
  if (!Number.isFinite(nowMs)) return [];

  const route = active.route;
  const legs = route.legs;
  const index = active.index;
  if (!Number.isInteger(index) || index < 0 || index >= legs.length) return [];

  const leg = legs[index];
  if (!isTransit(leg)) return [];

  const stale = Boolean(active.stale);
  const prev = previousActiveOrNull && typeof previousActiveOrNull === 'object' ? previousActiveOrNull : null;
  const prevRoute = prev && prev.route && Array.isArray(prev.route.legs) ? prev.route : null;
  const prevLegs = prevRoute ? prevRoute.legs : null;
  const prevStale = Boolean(prev && prev.stale);
  const scope = scopeOf(route, index);

  const result = [];

  // --- Cancellations (current ride and any upcoming transit legs) ---
  for (let j = index; j < legs.length; j += 1) {
    const candidate = legs[j];
    if (!isTransit(candidate) || candidate.cancelled !== true) continue;
    const where = ends(candidate);
    const detail = where
      ? `${serviceName(candidate)} ${where} is cancelled.`
      : `${serviceName(candidate)} is cancelled.`;
    if (j === index) {
      result.push({
        id: `cancel:${scope}:${candidate.trip}`,
        title: 'Trip cancelled',
        body: `${detail} Plan a new journey.`,
      });
    } else {
      result.push({
        id: `cancel:${scope}:${j}:${candidate.trip}`,
        title: 'Connection cancelled',
        body: `${detail} Check for another connection.`,
      });
    }
  }

  // --- Platform changes (current ride and upcoming connections) ---
  // Only compare fresh snapshots; stale platform values are not trustworthy.
  if (prevLegs && !stale && !prevStale) {
    const stop = Math.min(legs.length, prevLegs.length);
    for (let j = index; j < stop; j += 1) {
      const current = legs[j];
      const old = prevLegs[j];
      if (!isTransit(current) || !isTransit(old) || current.cancelled === true) continue;
      if (current.trip !== old.trip) continue;
      const currentPlatform = platformOf(current);
      const oldPlatform = platformOf(old);
      if (!currentPlatform || !oldPlatform || currentPlatform === oldPlatform) continue;
      const body =
        j === index
          ? `Depart from platform ${currentPlatform} instead of ${oldPlatform}.`
          : `Connection at ${text(current.from) || 'your transfer'} departs from platform ${currentPlatform} instead of ${oldPlatform}.`;
      result.push({
        id: `platform:${scope}:${j}:${current.trip}:${oldPlatform}->${currentPlatform}`,
        title: 'Platform changed',
        body,
      });
    }
  }

  // --- Delay change for the train we are on ---
  if (
    !stale &&
    !prevStale &&
    prev &&
    prev.index === index &&
    prevLegs &&
    isTransit(prevLegs[index]) &&
    prevLegs[index].trip === leg.trip &&
    leg.live === true
  ) {
    const previous = prevLegs[index];
    const currentDelay = delayOf(leg);
    const previousDelay = delayOf(previous);
    const delta = currentDelay - previousDelay;
    if (Math.abs(delta) >= DELAY_CHANGE_MS) {
      const currentMinutes = Math.round(currentDelay / MIN);
      const previousMinutes = Math.round(previousDelay / MIN);
      const deltaMinutes = Math.round(Math.abs(delta) / MIN);
      if (delta > 0) {
        result.push({
          id: `delay:${scope}:${leg.trip}:${currentMinutes}`,
          title: `Delayed ${Math.max(1, currentMinutes)} min`,
          body: `Now ${Math.max(1, currentMinutes)} min later than scheduled (${deltaMinutes} min later than before).`,
        });
      } else if (currentDelay <= 0) {
        result.push({
          id: `delay:${scope}:${leg.trip}:${currentMinutes}`,
          title: 'Back on schedule',
          body: `Arrival is back on schedule (was ${Math.max(1, previousMinutes)} min late).`,
        });
      } else {
        result.push({
          id: `delay:${scope}:${leg.trip}:${currentMinutes}`,
          title: 'Delay reduced',
          body: `Now ${currentMinutes} min late instead of ${previousMinutes} min.`,
        });
      }
    }
  }

  // --- Tight or missed transfer at the end of the current ride ---
  const nextInfo = nextTransitLeg(legs, index);
  if (!leg.cancelled && nextInfo) {
    const next = nextInfo.leg;
    if (next.cancelled !== true) {
      const arrival = effectiveArr(leg, stale);
      const nextDeparture = effectiveDep(next, stale);
      if (finite(arrival) && finite(nextDeparture)) {
        const buffer = nextDeparture - arrival;
        const station = text(leg.to) || text(next.from) || 'your transfer';
        const platform = platformOf(next);
        const fromPlatform = platform ? ` from platform ${platform}` : '';
        let transferEvent = null;
        if (buffer < 0) {
          transferEvent = {
            id: `transfer:missed:${scope}:${leg.trip}:${next.trip}:${nextDeparture}`,
            title: 'Missed connection',
            body: `You arrive at ${station} after the ${serviceName(next)}${fromPlatform} has departed. Find another connection.`,
          };
        } else if (buffer < TIGHT_TRANSFER_MS) {
          const minutes = Math.max(0, Math.floor(buffer / MIN));
          const timePhrase = minutes === 0 ? 'less than a minute' : `${minutes} min`;
          transferEvent = {
            id: `transfer:tight:${scope}:${leg.trip}:${next.trip}:${nextDeparture}`,
            title: 'Tight transfer',
            body: `Only ${timePhrase} to change at ${station} for the ${serviceName(next)}${fromPlatform}.`,
          };
        }
        if (transferEvent) result.push(transferEvent);
      }
    }
  }

  // --- Service alerts on the current ride and upcoming connections ---
  for (let j = index; j < legs.length; j += 1) {
    const candidate = legs[j];
    if (!isTransit(candidate) || candidate.cancelled === true) continue;
    const alert = text(candidate.alert);
    if (!alert) continue;
    const name = serviceName(candidate);
    const where = ends(candidate);
    const prefix = j === index ? name : where ? `${name} ${where}` : name;
    result.push({
      id: `alert:${scope}:${j}:${candidate.trip}:${hashText(alert)}`,
      title: j === index ? 'Service alert' : `Service alert: ${name}`,
      body: `${prefix}: ${alert}`,
    });
  }

  // --- Alight reminder within 5 minutes of arrival ---
  if (!leg.cancelled) {
    const arrival = effectiveArr(leg, stale);
    if (finite(arrival)) {
      const remaining = arrival - nowMs;
      if (remaining > 0 && remaining <= ALIGHT_WINDOW_MS) {
        const minutes = Math.max(1, Math.round(remaining / MIN));
        const station = text(leg.to) || 'your stop';
        let body = `Arriving at ${station}.`;
        if (nextInfo) {
          const next = nextInfo.leg;
          if (next.cancelled === true) {
            body += ' Next connection is cancelled.';
          } else {
            const nextPlatform = platformOf(next);
            const nextName = serviceName(next);
            if (nextPlatform) {
              body += ` Next connection ${nextName} departs from platform ${nextPlatform}.`;
            } else {
              body += ` Next connection ${nextName} departs shortly.`;
            }
          }
        } else {
          const arrivalPlatform = text(leg.arrivalPlatform);
          if (arrivalPlatform) body += ` Arrival platform ${arrivalPlatform}.`;
        }
        result.push({
          id: `alight:${scope}:${leg.trip}:${text(leg.to)}`,
          title: `Get off in ${minutes} min: ${station}`,
          body,
        });
      }
    }
  }

  return result;
}
