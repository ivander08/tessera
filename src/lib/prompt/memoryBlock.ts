import type { RecallHit } from '../memoryTypes';

/**
 * Renders recalled memory into a prompt block.
 *
 * This block goes in the TAIL, never the head. Recalled content changes as the
 * conversation moves — a keyword firing on turn 12 must not rewrite the prefix that
 * turns 1-11 already cached. The whole point of `assemble`'s tail is that volatile
 * segments live after `tailStart`.
 */
export interface MemoryBlockInput {
  /**
   * Standing reader boundaries. These go FIRST and are never sacrificed: a rule is the one
   * thing in the block that is an instruction rather than a recollection, and trimming it
   * because a long arc arrived would be the exact failure the layer exists to prevent.
   */
  rules?: string[];
  /** The opening shapes of the last few replies; a style instruction, not a memory. */
  avoid?: string[];
  summaries: RecallHit[];
  facts: RecallHit[];
  events: RecallHit[];
  recalled: RecallHit[];
}

/**
 * A memory line, with the in-world date it happened or became true.
 *
 * The date leads, because the question this answers is "when" and a date buried at the end
 * of a long summary is one the narrator has to hunt for. A hit with no recorded date renders
 * as the bare text rather than as "(no date)": absence of a date is not a fact about the
 * world, and writing it out would put a second, negative claim in the prompt.
 *
 * A recalled MESSAGE now carries one too — the clock recorded beside that turn. It is not a
 * claim the message makes, but it is what places the moment in the story, and it was already
 * on disk. A greeting, or a turn whose state update failed, has none and renders bare.
 */
function withDate(hit: RecallHit): string {
  const at = (hit.at ?? '').trim();
  const text = hit.text.trim();
  return at.length > 0 ? `[${at}] ${text}` : text;
}

/**
 * A summary's date as one span, or null when the range carried no recorded clock.
 *
 * Collapsed to a single reading when the span is a point, because "14 April 2026 – 14 April
 * 2026" is noise and a one-line summary covering one afternoon is the common case.
 *
 * Here rather than in the Worker, and here rather than twice: the prompt block, the chat
 * consultant and the memory viewer all render this range, and two implementations of one
 * format drift silently — the panel and the prompt would disagree about the same row and
 * neither would look wrong on its own.
 */
export function summaryDateSpan(from: string | null, to: string | null): string | null {
  const start = (from ?? '').trim();
  const end = (to ?? '').trim();
  if (start.length === 0) return end.length > 0 ? end : null;
  if (end.length === 0 || end === start) return start;
  return `${start} – ${end}`;
}

/**
 * The boundary block, with the suppression terms the narrator does not need to see.
 *
 * The diagnostic consultant does need them: "the rule exists but its terms do not match the
 * stale fact" is a different bug from "the rule is missing". Keeping the terms visible here
 * is what makes that distinction inspectable.
 */
export function renderRulesBlock(
  rules: Array<{ text: string; terms?: string[] }>,
): string {
  if (rules.length === 0) return '';
  return `Reader boundaries (these override the story):\n${rules
    .map(
      (rule) =>
        `- ${rule.text}${
          rule.terms && rule.terms.length > 0 ? ` [suppress: ${rule.terms.join(', ')}]` : ''
        }`,
    )
    .join('\n')}`;
}

export function renderMemoryBlock(
  input: MemoryBlockInput,
  maxTokens: number,
  count: (text: string) => number,
): string {
  const sections: Array<{ heading: string; lines: string[] }> = [];

  const ruleLines = (input.rules ?? []).map((rule) => `- ${rule}`);
  if (ruleLines.length > 0) {
    sections.push({ heading: 'Reader boundaries (these override the story)', lines: ruleLines });
  }

  const summaryLines = input.summaries.map((hit) => `- ${withDate(hit)}`);
  if (summaryLines.length > 0) sections.push({ heading: 'Story so far', lines: summaryLines });

  const factLines = input.facts.map((hit) => `- ${withDate(hit)}`);
  if (factLines.length > 0) sections.push({ heading: 'Established facts', lines: factLines });

  // Events lead the recalled material rather than trailing it. A reader asking "when did I
  // first meet Sydney" is asking for an event, and events are the only hits that carry a
  // date the narrator can quote back. They sit after the facts because facts are the
  // standing state of the world and events are its history.
  const eventLines = input.events.map((hit) => `- ${withDate(hit)}`);
  if (eventLines.length > 0) sections.push({ heading: 'What happened', lines: eventLines });

  const recallLines = input.recalled.map((hit) => `- ${withDate(hit)}`);
  if (recallLines.length > 0) sections.push({ heading: 'Relevant earlier moments', lines: recallLines });

  const avoidLines = (input.avoid ?? []).map((line) => `- ${line}`);
  if (avoidLines.length > 0) sections.push({ heading: 'Recent openings to avoid', lines: avoidLines });

  if (sections.length === 0) return '';

  // Drop whole lines from the least critical section until the block fits. Truncating
  // mid-sentence would hand the model a half-fact, which is worse than omitting it.
  //
  // "Least critical" is NOT the reverse of compose order — compose order alone gets it
  // backwards: summaries are first in the block but they are re-derivable from the
  // original messages any time, and a recalled message is raw transcript the reader can
  // scroll to — while a fact is a distilled statement that exists only here. Sacrificing
  // by position evicted every fact whenever the summaries alone filled the budget, and
  // the model then answered questions about remembered specifics with confident
  // inventions (measured on a 240-message soak chat: recall returned the fact top-ranked,
  // the rendered block contained no facts at all, and the narrator denied remembering).
  // So the sacrifice order is explicit, independent of compose order: summary lines
  // first, recalled messages second, events third, facts last. Within a section the END of
  // the list goes first, which is also correct: summaries arrive newest-first, so the oldest
  // scene dies first, and bm25-ranked hits arrive best-first, so the weakest match dies
  // first.
  //
  // Events go before facts because a fact is standing state that the narrator writes
  // against, while an event is history the narrator can often reconstruct from the
  // transcript it can still see — the same argument that puts recalled messages above
  // facts, applied one step further out.
  const byHeading = new Map(sections.map((section) => [section.heading, section]));
  const sacrificeOrder = [
    'Recent openings to avoid',
    'Story so far',
    'Relevant earlier moments',
    'What happened',
    'Established facts',
  ];

  let text = compose(sections);
  while (count(text) > maxTokens) {
    const section = sacrificeOrder
      .map((heading) => byHeading.get(heading))
      .find((candidate) => candidate !== undefined && candidate.lines.length > 0);
    if (!section) break;
    section.lines.pop();
    text = compose(sections);
  }

  return compose(sections.filter((section) => section.lines.length > 0));
}

function compose(sections: Array<{ heading: string; lines: string[] }>): string {
  const parts: string[] = [];
  for (const section of sections) {
    if (section.lines.length === 0) continue;
    parts.push(`${section.heading}:\n${section.lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

/**
 * The reader's own memory, as one tail block.
 *
 * No sections, no dates, no ranking: the box is prose the reader wrote for the narrator to
 * read. It is headed ("Memory notes:") so the model can tell it from the scene and from
 * the world state around it, and otherwise passed through unchanged.
 *
 * Over budget it sheds from the START — the oldest lines go first. The automatic block
 * sheds its weakest results; a box has no ranking, so recency is the only honest order,
 * and a reader appending "today she finally said it" must not have that line cut.
 */
export function renderMemoryBox(
  text: string,
  maxTokens: number,
  count: (text: string) => number,
): string {
  const heading = 'Memory notes:';
  let lines = text.trim().split('\n');
  if (lines.length === 0 || (lines.length === 1 && lines[0].trim().length === 0)) return '';

  let out = `${heading}\n${lines.join('\n')}`;
  while (lines.length > 1 && count(out) > maxTokens) {
    lines = lines.slice(1);
    out = `${heading}\n${lines.join('\n')}`;
  }
  return out;
}
