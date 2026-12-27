/**
 * Macros a SillyTavern / Freaky Frankenstein prompt list depends on.
 *
 * FF 5.x uses a small, fixed set of ST macros inside its prompts: readme comments
 * (`{{// ...}}`), `{{trim}}`, chat-scoped variables (`{{setvar::name::value}}`,
 * `{{getvar::name}}`, `{{getvar::name::default}}`, `{{addvar::name::value}}`,
 * `{{incvar::name}}`), and dice (`{{roll::1d20}}`). FF 6.0 only uses the comments and
 * trim. None of them is a value Tessera can substitute in `macros.ts`'s two fixed/dynamic
 * tiers, because they mutate state across prompts of the same turn.
 *
 * Evaluation is innermost-first with a bounded number of passes, mirroring SillyTavern's
 * macro engine (whose walker resolves nested macros inside an outer macro's arguments
 * before calling the outer handler — that is what makes FF's Chekhov template work, where
 * a `{{setvar::chekhovTemplate::... {{getvar::chekhovActive::None}} ...}}` stores an
 * already-resolved string).
 *
 * `allowRandom` is the cache guard: random macros are evaluated only in the volatile tail
 * (absolute in-chat injections and relative after-history prompts). In the cached head
 * they stay literal rather than rewriting the prefix every turn.
 */

export interface PresetMacroContext {
  char: string;
  /** Null when no persona is set; `{{user}}` then stays literal (Tessera convention). */
  user: string | null;
  persona?: string | null;
  /** Variables shared by every prompt of one build. Reset per turn. */
  variables: Map<string, string>;
  /** False in the cacheable prefix: `{{roll}}` / `{{random}}` are left literal. */
  allowRandom: boolean;
  /** Injectable RNG for tests. */
  random?: () => number;
}

/** The largest number of macro passes before evaluation gives up. */
const MAX_PASSES = 48;

/** Innermost macro only: no `{` or `}` inside. */
const INNER_MACRO = /\{\{([^{}]*)\}\}/;

/** ST's trim macro removes itself and the newlines around it. */
const TRIM = /(?:\r?\n)*\{\{trim\}\}(?:\r?\n)*/gi;

/** Readme comments: `{{// anything}}`. FF's comments contain no braces. */
const COMMENT = /\{\{\/\/[\s\S]*?\}\}/g;

/** A roll formula: NdM, NdM+K, NdM-K; bare digits mean 1dN. */
const DICE = /^([1-9]\d*)?d([1-9]\d*)([+-]\d+)?$/i;
const BARE_DICE = /^([1-9]\d*)$/;

/**
 * Rolls one dice formula. Returns '' for a formula it cannot parse, matching ST's
 * macro (an invalid roll renders nothing rather than the formula text).
 */
export function rollDice(formula: string, random: () => number = Math.random): string {
  const text = formula.trim();
  const match = DICE.exec(text);
  if (match) {
    const count = match[1] ? Math.min(Number(match[1]), 1000) : 1;
    const sides = Math.min(Number(match[2]), 1_000_000);
    const modifier = match[3] ? Number(match[3]) : 0;
    let total = modifier;
    for (let i = 0; i < count; i += 1) total += 1 + Math.floor(random() * sides);
    return String(total);
  }
  const bare = BARE_DICE.exec(text);
  if (bare) {
    const sides = Math.min(Number(bare[1]), 1_000_000);
    return String(1 + Math.floor(random() * sides));
  }
  return '';
}

/**
 * Evaluates FF/ST macros in `text`, mutating `context.variables` with any setvar/addvar/
 * incvar/decvar it encounters. Returns the text with all recognised macros resolved.
 */
export function evaluatePresetMacros(text: string, context: PresetMacroContext): string {
  if (text.indexOf('{{') === -1) return text;

  let out = text.replace(TRIM, '').replace(COMMENT, '');

  // One resolvable innermost macro per iteration, then restart from the start of the
  // text. That is what makes nesting behave like recursion: a `{{setvar::tpl::…}}` whose
  // value contains `{{getvar::…}}` only becomes a resolvable macro after the inner read
  // is replaced, and evaluating a later sibling `{{getvar::tpl}}` in the same left-to-
  // right pass would read the variable before it existed.
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    out = out.replace(TRIM, '').replace(COMMENT, '');
    let searchFrom = 0;
    let replaced = false;
    while (searchFrom < out.length) {
      const match = INNER_MACRO.exec(out.slice(searchFrom));
      if (!match) break;
      const start = searchFrom + match.index;
      const whole = match[0];
      const resolved = evaluateOne(whole, match[1], context);
      if (resolved === whole) {
        // Unknown or still-literal macro (e.g. a roll in the cached head): leave it and
        // keep looking for an inner macro later in the text.
        searchFrom = start + whole.length;
        continue;
      }
      out = out.slice(0, start) + resolved + out.slice(start + whole.length);
      replaced = true;
      break;
    }
    if (!replaced) break;
  }

  return out;
}

function evaluateOne(whole: string, inner: string, context: PresetMacroContext): string {
  const raw = inner.trim();
  if (raw.length === 0) return whole;
  if (raw.startsWith('//')) return '';
  const lower = raw.toLowerCase();

  if (lower === 'trim' || lower === 'noop') return '';
  if (lower === 'newline') return '\n';
  if (lower === 'char') return context.char;
  if (lower === 'user') return context.user ?? whole;
  if (lower === 'persona') return context.persona ?? context.user ?? whole;

  if (lower.startsWith('setvar::')) {
    const rest = raw.slice('setvar::'.length);
    const cut = rest.indexOf('::');
    const name = (cut === -1 ? rest : rest.slice(0, cut)).trim();
    const value = cut === -1 ? '' : rest.slice(cut + 2);
    if (name.length > 0) context.variables.set(name, value);
    return '';
  }

  if (lower.startsWith('addvar::')) {
    const rest = raw.slice('addvar::'.length);
    const cut = rest.indexOf('::');
    const name = (cut === -1 ? rest : rest.slice(0, cut)).trim();
    const value = cut === -1 ? '' : rest.slice(cut + 2);
    if (name.length > 0) {
      const current = context.variables.get(name) ?? '';
      const currentNumber = Number(current);
      const addNumber = Number(value);
      const next =
        current.trim() !== '' &&
        value.trim() !== '' &&
        Number.isFinite(currentNumber) &&
        Number.isFinite(addNumber)
          ? String(currentNumber + addNumber)
          : current + value;
      context.variables.set(name, next);
    }
    return '';
  }

  if (lower.startsWith('incvar::') || lower.startsWith('decvar::')) {
    const delta = lower.startsWith('incvar::') ? 1 : -1;
    const name = raw.slice('incvar::'.length).trim();
    if (name.length > 0) {
      const current = Number(context.variables.get(name) ?? '0');
      const next = (Number.isFinite(current) ? current : 0) + delta;
      context.variables.set(name, String(next));
      return String(next);
    }
    return '';
  }

  if (lower.startsWith('getvar::')) {
    const rest = raw.slice('getvar::'.length);
    const cut = rest.indexOf('::');
    const name = (cut === -1 ? rest : rest.slice(0, cut)).trim();
    if (context.variables.has(name)) return context.variables.get(name)!;
    return cut === -1 ? '' : rest.slice(cut + 2);
  }

  const roll = /^roll(?:::|:|\s)(.+)$/i.exec(raw);
  if (roll) {
    if (!context.allowRandom) return whole;
    return rollDice(roll[1], context.random ?? Math.random);
  }

  if (lower.startsWith('random::')) {
    if (!context.allowRandom) return whole;
    const options = raw
      .slice('random::'.length)
      .split('::')
      .map((option) => option.trim())
      .filter((option) => option.length > 0);
    if (options.length === 0) return '';
    const random = context.random ?? Math.random;
    return options[Math.min(options.length - 1, Math.floor(random() * options.length))];
  }

  return whole;
}
