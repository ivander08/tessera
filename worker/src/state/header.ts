/**
 * Reading Freaky Frankenstein's header line, for derived world state.
 *
 * Every FF family (5.x Internal States, 6.x Micro) opens each reply with the same
 * bracketed line its Time and Place prompt prescribes:
 *
 *   [ 🕰️ Time 7:01 PM | 🗓️ Day #1 - Wednesday, February 19, 2025 AD | 📍 UNTAR Sports Hall - Main Court, Jakarta | ⛅ Humid, 82°F ]
 *
 * In derived mode that header is the scene's clock of record. Tessera copies the time
 * into the same per-message snapshot the extractor writes (`messages.state_json`), so
 * memory keeps its dates without a second model call, a second clock, or anything
 * injected into the prompt. Location and weather are parsed for completeness but the
 * derived patch stores the time only — FF owns place and weather in its own states.
 *
 * The composed `time` is the shape `parseStateTime` accepts ("Weekday, Month D, YYYY,
 * HH:MM"), so the backwards-clock guard and memory ordering treat it exactly like an
 * extractor reading. A date that does not fit that shape (a fantasy era, say) is stored
 * raw: displayable, and ordering falls back to turn sequence.
 */

export interface FfHeader {
  /** Tessera-shaped clock reading, or the raw joined string when the date is free-form. */
  time: string;
  location: string | null;
  weather: string | null;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const MONTH_RE = MONTHS.join('|');

/** The header must open the reply. FF prescribes it first; a bracket mid-prose is prose. */
export function parseFfHeader(content: string): FfHeader | null {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith('[')) return null;
  const end = trimmed.indexOf(']');
  if (end === -1) return null;

  const inner = trimmed.slice(1, end);
  const segments = inner
    .split('|')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  // Content-shaped detection, not emoji-shaped: the prompt prescribes 🕰️/🗓️, but models
  // substitute glyphs freely (⏰, a bare "Day 1" with no `#`). The words and figures are
  // the contract; the emoji are decoration.
  const timeSegment = segments.find((segment) => /\bTime\s+\d{1,2}:\d{2}/i.test(segment));
  if (!timeSegment) return null;
  const timeToken = timeSegment.replace(/^.*?\bTime\s*/i, '').trim();
  if (!/^\d{1,2}:\d{2}/.test(timeToken)) return null;

  const dateSegment = segments.find((segment) => /\bDay\s*#?\s*\d+\s*-/i.test(segment));
  const time = dateSegment ? composeTime(readDatePart(dateSegment), timeToken) : timeToken;

  const locationSegment =
    segments.find((segment) => segment.includes('📍')) ??
    segments.find(
      (segment) =>
        segment !== timeSegment && segment !== dateSegment && !/°[FC]\b/.test(segment),
    );
  const location = locationSegment
    ? locationSegment.replace(/^.*?📍\s*/, '').replace(/^[^\p{L}]+/u, '').trim() || null
    : null;

  const weatherSegment =
    segments.find((segment) => /°[FC]\b/.test(segment)) ??
    segments.find(
      (segment) =>
        segment !== timeSegment &&
        segment !== dateSegment &&
        segment !== locationSegment,
    );
  const weather = weatherSegment
    ? weatherSegment.replace(/^[^\p{L}\p{N}]+/u, '').trim() || null
    : null;

  return { time, location, weather };
}

/** "🗓️ Day #1 - Wednesday, February 19, 2025 AD" → "Wednesday, February 19, 2025". */
function readDatePart(segment: string): string {
  return segment
    .replace(/^[^\p{L}]+/u, '')
    .replace(/^Day\s*#?\s*\d+\s*-\s*/i, '')
    .replace(/\s+(AD|BC)\s*$/i, '')
    .trim();
}

/**
 * Joins FF's separate date and clock fields into the one reading Tessera stores.
 *
 * "Wednesday, February 19, 2025" + "7:01 PM" → "Wednesday, February 19, 2025, 19:01".
 * When the date carries no month-name calendar date (a fantasy era), the raw join is
 * stored instead — still a clock reading of record, just not a sortable one.
 */
function composeTime(datePart: string, timeToken: string): string {
  const clock = /(\d{1,2}):(\d{2})\s*([AaPp]\.?[Mm]\.?)?/.exec(timeToken);
  const date = new RegExp(
    `^([A-Za-z]+,\\s*)?((?:${MONTH_RE})\\s+\\d{1,2},\\s*\\d{4})\\s*$`,
    'i',
  ).exec(datePart);
  if (!clock || !date) return `${datePart}, ${timeToken}`;

  let hours = Number(clock[1]);
  const minutes = clock[2];
  const meridiem = clock[3]?.toLowerCase();
  if (meridiem) {
    if (hours === 12) hours = 0;
    if (meridiem.startsWith('p')) hours += 12;
  }
  const hh = String(hours).padStart(2, '0');
  return `${date[1] ?? ''}${date[2]}, ${hh}:${minutes}`;
}
