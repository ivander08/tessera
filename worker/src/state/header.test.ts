import { describe, expect, test } from 'bun:test';
import { parseFfHeader } from './header';
import { parseStateTime } from './time';

const HEADER =
  '[ 🕰️ Time 7:01 PM | 🗓️ Day #1 - Wednesday, February 19, 2025 AD | 📍 UNTAR Sports Hall - Main Court, Jakarta | ⛅ Humid, 82°F ]';

describe('parseFfHeader', () => {
  test('reads the canonical FF5/FF6 header into a Tessera clock reading', () => {
    const parsed = parseFfHeader(`${HEADER}\nThe whistle blows.`);
    expect(parsed).not.toBeNull();
    expect(parsed!.time).toBe('Wednesday, February 19, 2025, 19:01');
    // The composed reading is exactly the shape the clock parser accepts, so the
    // backwards-clock guard and memory ordering can compare it.
    expect(parseStateTime(parsed!.time)).not.toBeNull();
    expect(parsed!.location).toBe('UNTAR Sports Hall - Main Court, Jakarta');
    expect(parsed!.weather).toBe('Humid, 82°F');
  });

  test('midnight/noon edges follow 12-hour rules', () => {
    const at = (clock: string) =>
      parseFfHeader(
        `[ 🕰️ Time ${clock} | 🗓️ Day #2 - Thursday, February 20, 2025 AD | 📍 Court | ☀️ Warm, 80°F ]`,
      )?.time;
    expect(at('12:05 AM')).toBe('Thursday, February 20, 2025, 00:05');
    expect(at('12:05 PM')).toBe('Thursday, February 20, 2025, 12:05');
    expect(at('11:59 PM')).toBe('Thursday, February 20, 2025, 23:59');
  });

  test('a fantasy-era date is stored raw rather than dropped', () => {
    const parsed = parseFfHeader(
      '[ 🕰️ Time 6:30 PM | 🗓️ Day #3 - Last Seed, 3E 433 | 📍 Bravil - Castle District | 🌧️ Rain, 54°F ]',
    );
    expect(parsed!.time).toBe('Last Seed, 3E 433, 6:30 PM');
    expect(parseStateTime(parsed!.time)).toBeNull();
  });

  test('reads the variants models actually emit: no #, substituted emoji', () => {
    // Measured on a live FF 5.8 reply: "Day 1 -" with no hash, glyphs swapped.
    const parsed = parseFfHeader(
      '[ ⏰ Time 11:49 PM | 📅 Day 1 - Thursday, March 6, 2025 AD | 📍 Universitas Tarumanagara - 3rd Floor Study Room | 🌧️ Rain, 76°F ]',
    );
    expect(parsed!.time).toBe('Thursday, March 6, 2025, 23:49');
    expect(parseStateTime(parsed!.time)).not.toBeNull();
    expect(parsed!.location).toBe('Universitas Tarumanagara - 3rd Floor Study Room');
    expect(parsed!.weather).toBe('Rain, 76°F');
  });

  test('prose without a leading header has no derived reading', () => {
    expect(parseFfHeader('She sets the mug down.')).toBeNull();
    expect(parseFfHeader('')).toBeNull();
    // A bracket later in the reply is dialogue or markup, not the scene header.
    expect(parseFfHeader(`Intro.\n${HEADER}`)).toBeNull();
  });

  test('missing optional segments still yield the clock', () => {
    const parsed = parseFfHeader(
      '[ 🕰️ Time 7:01 PM | 🗓️ Day #1 - Wednesday, February 19, 2025 AD ]',
    );
    expect(parsed!.time).toBe('Wednesday, February 19, 2025, 19:01');
    expect(parsed!.location).toBeNull();
    expect(parsed!.weather).toBeNull();
  });
});
