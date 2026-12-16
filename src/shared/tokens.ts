export interface ThemeTokens {
  canvas: string;
  row: string;
  borderSubtle: string;
  borderStrong: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accentText: string;
  accentStrong: string;
  emergencyText: string;
  highText: string;
  doneText: string;
  focusRing: string;
  primaryBtnBg: string;
  primaryBtnText: string;
  emergencyBar: string;
  highBar: string;
  doneBar: string;
  accentBar: string;
  emergencyTint: string;
  highTint: string;
  doneTint: string;
  accentTint: string;
}

export type ThemeVariant = 'light' | 'dark';
export type TokenKey = keyof ThemeTokens;
export type ContrastTargetKind = 'text' | 'non-text';

export interface IntendedPairDefinition {
  name: string;
  foregroundToken: TokenKey;
  backgroundToken: TokenKey;
  kind: ContrastTargetKind;
  minRatio: number;
}

export interface IntendedPairEvaluation extends IntendedPairDefinition {
  theme: ThemeVariant;
  foregroundHex: string;
  backgroundHex: string;
  ratio: number;
  passes: boolean;
}

export const LIGHT_TOKENS: Readonly<ThemeTokens> = Object.freeze({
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
});

export const DARK_TOKENS: Readonly<ThemeTokens> = Object.freeze({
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
});

export const INTENDED_PAIR_DEFINITIONS: readonly IntendedPairDefinition[] = Object.freeze([
  // Primary, secondary, and muted text across core and semantic surfaces (WCAG AA normal text >= 4.5)
  { name: 'textPrimary on canvas', foregroundToken: 'textPrimary', backgroundToken: 'canvas', kind: 'text', minRatio: 4.5 },
  { name: 'textPrimary on row', foregroundToken: 'textPrimary', backgroundToken: 'row', kind: 'text', minRatio: 4.5 },
  { name: 'textPrimary on emergencyTint', foregroundToken: 'textPrimary', backgroundToken: 'emergencyTint', kind: 'text', minRatio: 4.5 },
  { name: 'textPrimary on highTint', foregroundToken: 'textPrimary', backgroundToken: 'highTint', kind: 'text', minRatio: 4.5 },
  { name: 'textPrimary on doneTint', foregroundToken: 'textPrimary', backgroundToken: 'doneTint', kind: 'text', minRatio: 4.5 },
  { name: 'textPrimary on accentTint', foregroundToken: 'textPrimary', backgroundToken: 'accentTint', kind: 'text', minRatio: 4.5 },

  { name: 'textSecondary on canvas', foregroundToken: 'textSecondary', backgroundToken: 'canvas', kind: 'text', minRatio: 4.5 },
  { name: 'textSecondary on row', foregroundToken: 'textSecondary', backgroundToken: 'row', kind: 'text', minRatio: 4.5 },
  { name: 'textSecondary on emergencyTint', foregroundToken: 'textSecondary', backgroundToken: 'emergencyTint', kind: 'text', minRatio: 4.5 },
  { name: 'textSecondary on highTint', foregroundToken: 'textSecondary', backgroundToken: 'highTint', kind: 'text', minRatio: 4.5 },
  { name: 'textSecondary on doneTint', foregroundToken: 'textSecondary', backgroundToken: 'doneTint', kind: 'text', minRatio: 4.5 },
  { name: 'textSecondary on accentTint', foregroundToken: 'textSecondary', backgroundToken: 'accentTint', kind: 'text', minRatio: 4.5 },

  { name: 'textMuted on canvas', foregroundToken: 'textMuted', backgroundToken: 'canvas', kind: 'text', minRatio: 4.5 },
  { name: 'textMuted on row', foregroundToken: 'textMuted', backgroundToken: 'row', kind: 'text', minRatio: 4.5 },
  { name: 'textMuted on emergencyTint', foregroundToken: 'textMuted', backgroundToken: 'emergencyTint', kind: 'text', minRatio: 4.5 },
  { name: 'textMuted on highTint', foregroundToken: 'textMuted', backgroundToken: 'highTint', kind: 'text', minRatio: 4.5 },
  { name: 'textMuted on doneTint', foregroundToken: 'textMuted', backgroundToken: 'doneTint', kind: 'text', minRatio: 4.5 },
  { name: 'textMuted on accentTint', foregroundToken: 'textMuted', backgroundToken: 'accentTint', kind: 'text', minRatio: 4.5 },

  // Semantic status and interactive text (WCAG AA normal text >= 4.5)
  { name: 'accentText on canvas', foregroundToken: 'accentText', backgroundToken: 'canvas', kind: 'text', minRatio: 4.5 },
  { name: 'accentText on row', foregroundToken: 'accentText', backgroundToken: 'row', kind: 'text', minRatio: 4.5 },
  { name: 'accentText on accentTint', foregroundToken: 'accentText', backgroundToken: 'accentTint', kind: 'text', minRatio: 4.5 },

  { name: 'accentStrong on canvas', foregroundToken: 'accentStrong', backgroundToken: 'canvas', kind: 'text', minRatio: 4.5 },
  { name: 'accentStrong on row', foregroundToken: 'accentStrong', backgroundToken: 'row', kind: 'text', minRatio: 4.5 },
  { name: 'accentStrong on accentTint', foregroundToken: 'accentStrong', backgroundToken: 'accentTint', kind: 'text', minRatio: 4.5 },

  { name: 'emergencyText on canvas', foregroundToken: 'emergencyText', backgroundToken: 'canvas', kind: 'text', minRatio: 4.5 },
  { name: 'emergencyText on row', foregroundToken: 'emergencyText', backgroundToken: 'row', kind: 'text', minRatio: 4.5 },
  { name: 'emergencyText on emergencyTint', foregroundToken: 'emergencyText', backgroundToken: 'emergencyTint', kind: 'text', minRatio: 4.5 },

  { name: 'highText on canvas', foregroundToken: 'highText', backgroundToken: 'canvas', kind: 'text', minRatio: 4.5 },
  { name: 'highText on row', foregroundToken: 'highText', backgroundToken: 'row', kind: 'text', minRatio: 4.5 },
  { name: 'highText on highTint', foregroundToken: 'highText', backgroundToken: 'highTint', kind: 'text', minRatio: 4.5 },

  { name: 'doneText on canvas', foregroundToken: 'doneText', backgroundToken: 'canvas', kind: 'text', minRatio: 4.5 },
  { name: 'doneText on row', foregroundToken: 'doneText', backgroundToken: 'row', kind: 'text', minRatio: 4.5 },
  { name: 'doneText on doneTint', foregroundToken: 'doneText', backgroundToken: 'doneTint', kind: 'text', minRatio: 4.5 },

  { name: 'primaryBtnText on primaryBtnBg', foregroundToken: 'primaryBtnText', backgroundToken: 'primaryBtnBg', kind: 'text', minRatio: 4.5 },

  // Non-text UI controls, focus indicators, and urgency bars (WCAG AA non-text >= 3.0)
  { name: 'borderStrong on canvas', foregroundToken: 'borderStrong', backgroundToken: 'canvas', kind: 'non-text', minRatio: 3.0 },
  { name: 'borderStrong on row', foregroundToken: 'borderStrong', backgroundToken: 'row', kind: 'non-text', minRatio: 3.0 },
  { name: 'focusRing on canvas', foregroundToken: 'focusRing', backgroundToken: 'canvas', kind: 'non-text', minRatio: 3.0 },
  { name: 'focusRing on row', foregroundToken: 'focusRing', backgroundToken: 'row', kind: 'non-text', minRatio: 3.0 },
  { name: 'primaryBtnBg on canvas', foregroundToken: 'primaryBtnBg', backgroundToken: 'canvas', kind: 'non-text', minRatio: 3.0 },
  { name: 'primaryBtnBg on row', foregroundToken: 'primaryBtnBg', backgroundToken: 'row', kind: 'non-text', minRatio: 3.0 },

  { name: 'emergencyBar on canvas', foregroundToken: 'emergencyBar', backgroundToken: 'canvas', kind: 'non-text', minRatio: 3.0 },
  { name: 'emergencyBar on row', foregroundToken: 'emergencyBar', backgroundToken: 'row', kind: 'non-text', minRatio: 3.0 },
  { name: 'emergencyBar on emergencyTint', foregroundToken: 'emergencyBar', backgroundToken: 'emergencyTint', kind: 'non-text', minRatio: 3.0 },

  { name: 'highBar on canvas', foregroundToken: 'highBar', backgroundToken: 'canvas', kind: 'non-text', minRatio: 3.0 },
  { name: 'highBar on row', foregroundToken: 'highBar', backgroundToken: 'row', kind: 'non-text', minRatio: 3.0 },
  { name: 'highBar on highTint', foregroundToken: 'highBar', backgroundToken: 'highTint', kind: 'non-text', minRatio: 3.0 },

  { name: 'doneBar on canvas', foregroundToken: 'doneBar', backgroundToken: 'canvas', kind: 'non-text', minRatio: 3.0 },
  { name: 'doneBar on row', foregroundToken: 'doneBar', backgroundToken: 'row', kind: 'non-text', minRatio: 3.0 },
  { name: 'doneBar on doneTint', foregroundToken: 'doneBar', backgroundToken: 'doneTint', kind: 'non-text', minRatio: 3.0 },

  { name: 'accentBar on canvas', foregroundToken: 'accentBar', backgroundToken: 'canvas', kind: 'non-text', minRatio: 3.0 },
  { name: 'accentBar on row', foregroundToken: 'accentBar', backgroundToken: 'row', kind: 'non-text', minRatio: 3.0 },
  { name: 'accentBar on accentTint', foregroundToken: 'accentBar', backgroundToken: 'accentTint', kind: 'non-text', minRatio: 3.0 },
]);

function parseHexRgb(hex: string): [number, number, number] {
  const normalized = hex.trim();
  const sixMatch = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(normalized);
  if (sixMatch) {
    return [
      Number.parseInt(sixMatch[1]!, 16),
      Number.parseInt(sixMatch[2]!, 16),
      Number.parseInt(sixMatch[3]!, 16),
    ];
  }
  const threeMatch = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(normalized);
  if (threeMatch) {
    return [
      Number.parseInt(threeMatch[1]! + threeMatch[1]!, 16),
      Number.parseInt(threeMatch[2]! + threeMatch[2]!, 16),
      Number.parseInt(threeMatch[3]! + threeMatch[3]!, 16),
    ];
  }
  throw new RangeError(`Invalid hex color: "${hex}"`);
}

function linearizeChannel(channel255: number): number {
  const srgb = channel255 / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

/**
 * Computes WCAG 2.x relative luminance in `[0, 1]` for an sRGB hex color.
 */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex);
  return 0.2126 * linearizeChannel(r) + 0.7152 * linearizeChannel(g) + 0.0722 * linearizeChannel(b);
}

/**
 * Computes the WCAG 2.x contrast ratio in `[1, 21]` between two sRGB hex colors.
 */
export function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Evaluates every intended foreground/background pair for both light and dark token sets
 * against WCAG AA thresholds (4.5:1 for text, 3.0:1 for non-text UI indicators).
 */
export function evaluateIntendedPairs(): IntendedPairEvaluation[] {
  const themes: Array<{ theme: ThemeVariant; tokens: Readonly<ThemeTokens> }> = [
    { theme: 'light', tokens: LIGHT_TOKENS },
    { theme: 'dark', tokens: DARK_TOKENS },
  ];

  const results: IntendedPairEvaluation[] = [];
  for (const { theme, tokens } of themes) {
    for (const pair of INTENDED_PAIR_DEFINITIONS) {
      const foregroundHex = tokens[pair.foregroundToken];
      const backgroundHex = tokens[pair.backgroundToken];
      const ratio = contrastRatio(foregroundHex, backgroundHex);
      results.push({
        ...pair,
        theme,
        foregroundHex,
        backgroundHex,
        ratio,
        passes: ratio >= pair.minRatio,
      });
    }
  }
  return results;
}
