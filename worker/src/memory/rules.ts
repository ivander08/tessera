import type { MemoryRule } from '../../../src/lib/memoryTypes';

/**
 * Standing reader boundaries: the small, always-injected layer that sits above facts.
 *
 * A rule is not a fact. "Sydney counted to fourteen" can remain historically true while
 * "never count the I-love-yous again" retires the behaviour. Facts cannot express that
 * distinction: `status = 'superseded'` means a statement is no longer true, not that the
 * reader no longer wants it. Rules are the second verb.
 *
 * The storage is deliberately tiny. Text is what the model reads; `terms` are what recall
 * filters on. A rule with no terms is still injected — it is an instruction, not a search
 * query — it simply does not suppress anything.
 */

type RuleSource = MemoryRule['source'];

const MAX_TERMS = 12;
const MAX_TEXT = 500;

/** Parse a stored JSON array into terms, tolerating a hand-edited row. */
export function parseRuleTerms(value: unknown): string[] {
  if (typeof value !== 'string') return normalizeRuleTerms(value);
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return normalizeRuleTerms(parsed);
  } catch {
    // A hand-edited value may be "fourteen, count" rather than JSON; the normalizer handles it.
  }
  return normalizeRuleTerms(value);
}

/** Accept an array or a comma/newline-separated string; return clean, unique terms. */
export function normalizeRuleTerms(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,\n]/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const term = entry
      .trim()
      .toLowerCase()
      .replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, '')
      .replace(/\s+/g, ' ');
    if (term.length < 3 || term.length > 60) continue;
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

function rowToRule(row: {
  id: string;
  text: string;
  terms: string;
  source: string;
  active: number;
  created_at: number;
  created_at_seq: number;
  edited_at: number | null;
}): MemoryRule {
  return {
    id: row.id,
    text: row.text,
    terms: parseRuleTerms(row.terms),
    source:
      row.source === 'extracted' || row.source === 'diagnose' || row.source === 'manual'
        ? row.source
        : 'manual',
    active: row.active,
    created_at: row.created_at,
    created_at_seq: row.created_at_seq,
    edited_at: row.edited_at,
  };
}

/** Active rules, oldest first. Reads never write. */
export async function loadRules(
  env: Env,
  chatId: string,
  includeInactive = false,
): Promise<MemoryRule[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, text, terms, source, active, created_at, created_at_seq, edited_at
       FROM rules
      WHERE chat_id = ?${includeInactive ? '' : ' AND active = 1'}
      ORDER BY created_at, id`,
  )
    .bind(chatId)
    .all<{
      id: string;
      text: string;
      terms: string;
      source: string;
      active: number;
      created_at: number;
      created_at_seq: number;
      edited_at: number | null;
    }>();
  return results.map(rowToRule);
}

/** The unique, lower-cased terms from a rule set. */
export function ruleTerms(rules: MemoryRule[]): string[] {
  return [...new Set(rules.flatMap((rule) => rule.terms))].filter(
    (term) => term.length >= 3,
  );
}

/**
 * Whether a row is retired by a rule.
 *
 * Substring matching on purpose: the writer says "fourteen", "count", "the tally" and the
 * stored row may say "Love you too. Fourteen." A word-boundary regex would miss "Fourteen."
 * and a semantic match is not available without embeddings. Three characters is the floor;
 * shorter terms would suppress the entire story.
 */
export function isSuppressed(text: string, terms: string[]): boolean {
  if (terms.length === 0) return false;
  const lower = text.toLowerCase();
  return terms.some((term) => term.length >= 3 && lower.includes(term));
}

export async function addRule(
  env: Env,
  chatId: string,
  input: {
    text: string;
    terms?: unknown;
    source?: RuleSource;
    createdAtSeq?: number;
  },
): Promise<MemoryRule | null> {
  const text = input.text.trim().slice(0, MAX_TEXT);
  if (text.length === 0) return null;
  const terms = normalizeRuleTerms(input.terms);
  const source: RuleSource = input.source ?? 'manual';
  const createdAtSeq = Math.max(0, Math.floor(input.createdAtSeq ?? 0));
  const now = Date.now();

  // Deduplication by exact text is what keeps the extractor from adding the same boundary
  // every time it sees the same instruction. Terms can still be improved on a duplicate.
  const existing = await env.DB.prepare(
    `SELECT id, text, terms, source, active, created_at, created_at_seq, edited_at
       FROM rules WHERE chat_id = ? AND active = 1 AND lower(text) = lower(?)
      ORDER BY created_at LIMIT 1`,
  )
    .bind(chatId, text)
    .first<{
      id: string;
      text: string;
      terms: string;
      source: string;
      active: number;
      created_at: number;
      created_at_seq: number;
      edited_at: number | null;
    }>();

  if (existing) {
    const merged = [...new Set([...parseRuleTerms(existing.terms), ...terms])].slice(0, MAX_TERMS);
    if (merged.length !== parseRuleTerms(existing.terms).length) {
      await env.DB.prepare(`UPDATE rules SET terms = ?, edited_at = ? WHERE id = ?`)
        .bind(JSON.stringify(merged), now, existing.id)
        .run();
    }
    return rowToRule({ ...existing, terms: JSON.stringify(merged) });
  }

  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO rules (id, chat_id, text, terms, source, active, created_at, created_at_seq, edited_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
  )
    .bind(id, chatId, text, JSON.stringify(terms), source, now, createdAtSeq)
    .run();

  return {
    id,
    text,
    terms,
    source,
    active: 1,
    created_at: now,
    created_at_seq: createdAtSeq,
    edited_at: null,
  };
}

export async function updateRule(
  env: Env,
  chatId: string,
  id: string,
  patch: { text?: unknown; terms?: unknown; active?: unknown },
): Promise<boolean> {
  const sets: string[] = [];
  const values: Array<string | number> = [];

  if (typeof patch.text === 'string') {
    const text = patch.text.trim().slice(0, MAX_TEXT);
    if (text.length === 0) return false;
    sets.push('text = ?');
    values.push(text);
  }
  if (patch.terms !== undefined) {
    sets.push('terms = ?');
    values.push(JSON.stringify(normalizeRuleTerms(patch.terms)));
  }
  if (patch.active !== undefined) {
    sets.push('active = ?');
    values.push(patch.active === false || patch.active === 0 ? 0 : 1);
  }
  if (sets.length === 0) return false;

  sets.push('edited_at = ?');
  values.push(Date.now());
  values.push(id, chatId);

  const result = await env.DB.prepare(
    `UPDATE rules SET ${sets.join(', ')} WHERE id = ? AND chat_id = ?`,
  )
    .bind(...values)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function deleteRule(
  env: Env,
  chatId: string,
  id: string,
): Promise<boolean> {
  const result = await env.DB.prepare('DELETE FROM rules WHERE id = ? AND chat_id = ?')
    .bind(id, chatId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}
