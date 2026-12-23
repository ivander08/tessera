import { describe, expect, test } from 'bun:test';
import { parseDiagnoseFix } from './chatDiagnose';

describe('parseDiagnoseFix — scene.patch', () => {
  test('accepts a numeric ceiling for responseLength', () => {
    expect(
      parseDiagnoseFix({ kind: 'scene.patch', field: 'responseLength', value: 5, label: 'x' }),
    ).toMatchObject({ kind: 'scene.patch', field: 'responseLength', value: 5 });
  });

  test('accepts the named length values', () => {
    expect(
      parseDiagnoseFix({ kind: 'scene.patch', field: 'responseLength', value: 'off', label: 'x' }),
    ).toMatchObject({ value: 'off' });
    expect(
      parseDiagnoseFix({
        kind: 'scene.patch',
        field: 'responseLength',
        value: 'noLimit',
        label: 'x',
      }),
    ).toMatchObject({ value: 'noLimit' });
  });

  test('rejects out-of-range, fractional, and legacy band values', () => {
    for (const value of [0, 99, 2.5, 'short', 'adaptiveMedium', '']) {
      expect(
        parseDiagnoseFix({ kind: 'scene.patch', field: 'responseLength', value, label: 'x' }),
      ).toBeNull();
    }
  });

  test('rejects invented enum levels instead of passing them to Apply', () => {
    // The reported case: the model proposed proseGuard "strict", a level that does not
    // exist (off | button | auto). It must die here, not in the dock.
    for (const [field, value] of [
      ['proseGuard', 'strict'],
      ['memoryMode', 'strict'],
      ['dialogueFrequency', 'loud'],
      ['density', 'strict'],
      ['momentum', 'strict'],
    ] as const) {
      expect(parseDiagnoseFix({ kind: 'scene.patch', field, value, label: 'x' })).toBeNull();
    }
    for (const value of ['off', 'button', 'auto']) {
      expect(
        parseDiagnoseFix({ kind: 'scene.patch', field: 'proseGuard', value, label: 'x' }),
      ).toMatchObject({ field: 'proseGuard', value });
    }
    expect(
      parseDiagnoseFix({ kind: 'scene.patch', field: 'memoryMode', value: 'box', label: 'x' }),
    ).toMatchObject({ field: 'memoryMode', value: 'box' });
    expect(
      parseDiagnoseFix({
        kind: 'scene.patch',
        field: 'momentum',
        value: 'driving',
        label: 'x',
      }),
    ).toMatchObject({ field: 'momentum', value: 'driving' });
  });

  test('still accepts enum strings for the other fields', () => {
    expect(
      parseDiagnoseFix({ kind: 'scene.patch', field: 'density', value: 'light', label: 'x' }),
    ).toMatchObject({ field: 'density', value: 'light' });
    expect(
      parseDiagnoseFix({ kind: 'scene.patch', field: 'density', value: '', label: 'x' }),
    ).toBeNull();
    expect(
      parseDiagnoseFix({ kind: 'scene.patch', field: 'nonsense', value: 'light', label: 'x' }),
    ).toBeNull();
  });
});
