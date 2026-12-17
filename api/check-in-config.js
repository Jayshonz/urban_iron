// The public race token is deliberately read-only for the staff-owned Miami pilot.
export const STAFF_CHECK_IN_RACE_IDS = new Set(['miami-2026-12-20']);

export function staffCheckInRace(raceId) {
  return STAFF_CHECK_IN_RACE_IDS.has(String(raceId || '').trim());
}

export function checkInWritesEnabled() {
  return process.env.CHECK_IN_WRITES_ENABLED === 'true';
}

export const CHECK_IN_KEYS_TAB = 'Check-in Keys';
export const CHECK_IN_TAB = 'Check-in Morning';

/** Private deployment configuration; never commit actual athlete exceptions to this public repository. */
export function waiverImportConfiguration(env = process.env) {
  try {
    const input = JSON.parse(String(env.CHECK_IN_WAIVER_EXCEPTIONS_JSON || ''));
    const validList = (items) => Array.isArray(items) && items.length > 0 && items.length <= 500
      && items.every((value) => typeof value === 'string' && value.trim() && value.length <= 200);
    if (!input || typeof input !== 'object' || !staffCheckInRace(input.raceId)
      || !validList(input.exceptions) || !validList(input.pendingGuestRegistrationNames)) return null;
    const normalized = (items) => items.map((value) => value.trim());
    const exceptions = normalized(input.exceptions);
    const pendingGuestRegistrationNames = normalized(input.pendingGuestRegistrationNames);
    const unique = (items) => new Set(items.map((value) => value.toLowerCase().replace(/\s+/g, ' '))).size === items.length;
    if (!unique(exceptions) || !unique(pendingGuestRegistrationNames)) return null;
    return { raceId: input.raceId, exceptions, pendingGuestRegistrationNames };
  } catch { return null; }
}
