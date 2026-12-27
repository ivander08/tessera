import type { PresetRegexScript } from './promptList';

/**
 * SillyTavern's regex scripts, applied to text.
 *
 * A preset's prompt half tells the model what to write; its regex half cleans up what the
 * model wrote. Freaky Frankenstein ships 26 scripts that are load-bearing on both sides:
 * prompt-only scripts strip old `<internal_states>` blocks and leaked reasoning from the
 * history before it is sent (without them, context grows quadratically), and display-only
 * scripts turn the model's `<details>`/`<span>` markup into the FF UI.
 *
 * ## The two axes
 *
 * ST's scripts carry three independent pieces of targeting, and conflating them is how a
 * cleanup script ends up mangling the prompt:
 *
 *  - `placement` — which text the script applies to. `1` is the reader's own message, `2`
 *    is the model's output. A script is in scope when its list contains the value for the
 *    side being rendered.
 *  - `promptOnly` — apply to the text SENT TO THE MODEL but not to what the reader sees.
 *  - `markdownOnly` — apply to what the READER SEES but not to the prompt.
 *
 * Neither flag set means both sides. `minDepth`/`maxDepth` bound a script to messages at a
 * given distance from the end of the conversation, where 0 is the newest.
 *
 * ## Failure behaviour
 *
 * One broken script must never cost the reader a reply. A pattern that does not compile,
 * or one that throws at match time, is skipped and the rest still run.
 */

/** Which rendering of the text is being produced. */
export type RegexSide = 'prompt' | 'display';

/** ST's `placement` values. */
export const PLACEMENT_USER = 1;
export const PLACEMENT_AI = 2;

/**
 * Which placement applies to a row.
 *
 * ST targets the reader's own input and the model's output separately, and a preset uses
 * the distinction: a script that strips `Scene: … Done` from a reply must not also run
 * over the reader's message, where the same words might be exactly what they typed.
 */
export function placementForRole(role: string): number {
  return role === 'user' ? PLACEMENT_USER : PLACEMENT_AI;
}

/**
 * The longest text a single script will be run against.
 *
 * A regex is a program, and a preset is a file from the internet: a pattern with nested
 * quantifiers can take exponential time, and this runs inside a request that has a CPU
 * budget. The cap bounds the worst case without affecting a real reply.
 */
const MAX_INPUT = 200_000;

/**
 * Parses ST's `/pattern/flags` form.
 *
 * ST stores the delimiters, so the string is not a bare pattern: `/a\/b/gi` is a pattern
 * `a\/b` with flags `gi`. Taking the last unescaped `/` is what makes an escaped slash
 * inside the pattern work. A bare pattern (no delimiters) is accepted as-is.
 */
export function parsePattern(raw: string): RegExp | null {
  const source = raw.trim();
  if (source.length === 0) return null;

  let body = source;
  let flags = '';

  if (source.startsWith('/')) {
    let split = -1;
    for (let index = source.length - 1; index > 0; index -= 1) {
      if (source[index] !== '/') continue;
      let backslashes = 0;
      for (let back = index - 1; back >= 0 && source[back] === '\\'; back -= 1) backslashes += 1;
      if (backslashes % 2 === 0) {
        split = index;
        break;
      }
    }
    if (split > 0) {
      body = source.slice(1, split);
      flags = source.slice(split + 1);
    }
  }

  // Only flags JavaScript accepts, and never `y`: sticky matching turns `replace` into a
  // single-position operation, which is not what the preset author meant.
  const safe = [...flags].filter((flag) => 'gimsu'.includes(flag)).join('');
  const withGlobal = safe.includes('g') ? safe : `${safe}g`;

  try {
    return new RegExp(body, withGlobal);
  } catch {
    return null;
  }
}

/** A script that is in scope for one side, pre-parsed. */
interface Compiled {
  name: string;
  pattern: RegExp;
  replacement: string;
  trimStrings: string[];
}

function scriptsFor(
  scripts: PresetRegexScript[],
  side: RegexSide,
  placement: number,
  depth: number | null,
): Compiled[] {
  const out: Compiled[] = [];

  for (const script of scripts) {
    if (script.disabled === true) continue;

    // Absent `placement` means AI output: every script in the wild that predates the field
    // targets the reply.
    const placements = script.placement ?? [PLACEMENT_AI];
    if (!placements.includes(placement)) continue;

    // The axis rule. `promptOnly` excludes the display, `markdownOnly` excludes the
    // prompt, and neither includes both.
    if (side === 'prompt' && script.markdownOnly === true) continue;
    if (side === 'display' && script.promptOnly === true) continue;

    if (depth !== null) {
      if (typeof script.minDepth === 'number' && depth < script.minDepth) continue;
      if (typeof script.maxDepth === 'number' && depth > script.maxDepth) continue;
    }

    const pattern = parsePattern(script.findRegex);
    if (!pattern) continue;
    out.push({
      name: script.scriptName,
      pattern,
      replacement: script.replaceString,
      trimStrings: script.trimStrings ?? [],
    });
  }

  return out;
}

/**
 * Expands ST's replacement syntax for one match: `{{match}}` is the whole match, `$n` a
 * numbered capture, `$<name>` a named capture, and every expanded value goes through
 * `trimStrings` (ST's `filterString` in `public/scripts/extensions/regex/engine.js`).
 */
function expandReplacement(
  replacement: string,
  match: string,
  captures: unknown[],
  groups: Record<string, string> | undefined,
  trimStrings: string[],
): string {
  const filter = (value: string): string => {
    let out = value;
    for (const trim of trimStrings) {
      if (trim.length > 0) out = out.split(trim).join('');
    }
    return out;
  };

  return replacement.replace(
    /\{\{match\}\}|\$(\d+)|\$<([^>]+)>/gi,
    (whole, number: string | undefined, groupName: string | undefined) => {
      if (/^\{\{match\}\}$/i.test(whole)) return filter(match);
      if (number !== undefined) {
        const index = Number(number);
        const value = index === 0 ? match : captures[index - 1];
        return typeof value === 'string' ? filter(value) : '';
      }
      if (groupName !== undefined) {
        const value = groups?.[groupName];
        return typeof value === 'string' ? filter(value) : '';
      }
      return whole;
    },
  );
}

/**
 * Runs the scripts in scope over `text`, sequentially in the preset's own order (ST
 * applies them in list order and FF's suite is a pipeline: one script wraps, the next
 * styles what was wrapped).
 */
export function applyScripts(
  text: string,
  scripts: PresetRegexScript[],
  side: RegexSide,
  options: { placement?: number; depth?: number | null } = {},
): string {
  if (text.length === 0 || text.length > MAX_INPUT || scripts.length === 0) return text;

  const compiled = scriptsFor(
    scripts,
    side,
    options.placement ?? PLACEMENT_AI,
    options.depth ?? null,
  );

  let out = text;
  for (const script of compiled) {
    try {
      out = out.replace(script.pattern, (...args: unknown[]) => {
        const match = String(args[0] ?? '');
        let last = args.length;
        let groups: Record<string, string> | undefined;
        const maybeGroups = args[args.length - 1];
        if (typeof maybeGroups === 'object' && maybeGroups !== null) {
          groups = maybeGroups as Record<string, string>;
          last -= 1;
        }
        // args[last - 2] is the offset and args[last - 1] the full string.
        const captures = args.slice(1, last - 2);
        return expandReplacement(
          script.replacement,
          match,
          captures,
          groups,
          script.trimStrings,
        );
      });
    } catch {
      // A pattern that compiles can still throw at match time. Skipping it keeps the rest
      // of the pipeline — and the reply — alive.
      continue;
    }
  }
  return out;
}

/** True when at least one enabled script applies to the given side. */
export function hasScriptsFor(
  scripts: PresetRegexScript[],
  side: RegexSide,
): boolean {
  return scripts.some((script) => {
    if (script.disabled === true) return false;
    if (side === 'prompt' && script.markdownOnly === true) return false;
    if (side === 'display' && script.promptOnly === true) return false;
    return true;
  });
}
