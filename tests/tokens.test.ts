import { describe, expect, it } from 'vitest';
import {
  DARK_TOKENS,
  INTENDED_PAIR_DEFINITIONS,
  LIGHT_TOKENS,
  contrastRatio,
  evaluateIntendedPairs,
  relativeLuminance,
  type ThemeTokens,
} from '../src/shared/tokens';

const EXPECTED_LIGHT_TOKENS: ThemeTokens = {
  canvas: '#FAFAF8',
  row: '#FFFFFF',
  borderSubtle: '#D6D9DF',
  borderStrong: '#6B7280',
  textPrimary: '#111827',
  textSecondary: '#4B5563',
  textMuted: '#525B67',
  accentText: '#0F5C56',
  accentStrong: '#072C2C',
  emergencyText: '#B91C1C',
  highText: '#9A3412',
  doneText: '#156B33',
  focusRing: '#0F766E',
  primaryBtnBg: '#0F5C56',
  primaryBtnText: '#FFFFFF',
  emergencyBar: '#DC2626',
  highBar: '#D97706',
  doneBar: '#16A34A',
  accentBar: '#0D9488',
  emergencyTint: '#FEF2F2',
  highTint: '#FFF7ED',
  doneTint: '#F0FDF4',
  accentTint: '#F0FDFA',
};

const EXPECTED_DARK_TOKENS: ThemeTokens = {
  canvas: '#121519',
  row: '#191E24',
  borderSubtle: '#2C3440',
  borderStrong: '#6E7A8A',
  textPrimary: '#F3F4F6',
  textSecondary: '#B4BDC9',
  textMuted: '#9AA5B4',
  accentText: '#2DD4BF',
  accentStrong: '#5EEAD4',
  emergencyText: '#F87171',
  highText: '#FBBF24',
  doneText: '#4ADE80',
  focusRing: '#2DD4BF',
  primaryBtnBg: '#2DD4BF',
  primaryBtnText: '#061D1C',
  emergencyBar: '#EF4444',
  highBar: '#F59E0B',
  doneBar: '#22C55E',
  accentBar: '#14B8A6',
  emergencyTint: '#331619',
  highTint: '#332410',
  doneTint: '#122B1D',
  accentTint: '#112A2B',
};

describe('theme token tables', () => {
  it('matches all frozen Phase 1 light and dark hex token values', () => {
    expect(LIGHT_TOKENS).toEqual(EXPECTED_LIGHT_TOKENS);
    expect(DARK_TOKENS).toEqual(EXPECTED_DARK_TOKENS);
    expect(Object.keys(LIGHT_TOKENS)).toHaveLength(23);
    expect(Object.keys(DARK_TOKENS)).toHaveLength(23);
  });
});

describe('WCAG luminance and contrast helpers', () => {
  it('computes accurate relative luminance values for sRGB endpoints and primaries', () => {
    expect(relativeLuminance('#000000')).toBe(0);
    expect(relativeLuminance('#FFFFFF')).toBe(1);
    expect(relativeLuminance('#fff')).toBe(1);
    expect(relativeLuminance('#FF0000')).toBeCloseTo(0.2126, 6);
    expect(relativeLuminance('#00FF00')).toBeCloseTo(0.7152, 6);
    expect(relativeLuminance('#0000FF')).toBeCloseTo(0.0722, 6);
    expect(() => relativeLuminance('not-hex')).toThrow(RangeError);
  });

  it('computes symmetric WCAG contrast ratios', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 6);
    expect(contrastRatio('#FFFFFF', '#000000')).toBeCloseTo(21, 6);
    expect(contrastRatio('#111827', '#111827')).toBe(1);
  });
});

describe('evaluateIntendedPairs WCAG AA compliance', () => {
  it('evaluates every intended text (>= 4.5) and non-text (>= 3.0) pair in both light and dark themes', () => {
    const evaluations = evaluateIntendedPairs();
    expect(evaluations).toHaveLength(INTENDED_PAIR_DEFINITIONS.length * 2);

    const lightResults = evaluations.filter((entry) => entry.theme === 'light');
    const darkResults = evaluations.filter((entry) => entry.theme === 'dark');
    expect(lightResults).toHaveLength(INTENDED_PAIR_DEFINITIONS.length);
    expect(darkResults).toHaveLength(INTENDED_PAIR_DEFINITIONS.length);

    for (const entry of evaluations) {
      expect(entry.passes, `${entry.theme} ${entry.name} (${entry.ratio.toFixed(3)})`).toBe(true);
      expect(entry.ratio).toBeGreaterThanOrEqual(entry.minRatio);
      if (entry.kind === 'text') {
        expect(entry.minRatio).toBeGreaterThanOrEqual(4.5);
      } else {
        expect(entry.minRatio).toBeGreaterThanOrEqual(3.0);
      }
    }
  });
});
