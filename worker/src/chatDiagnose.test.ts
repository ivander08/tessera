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
