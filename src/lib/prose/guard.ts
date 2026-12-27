/**
 * The prose guard's detector.
 *
 * Pure text in, violations out. It lives in `src/lib` because the panel previews what it
 * will flag and the Worker runs the same rules; a second copy on either side would drift.
 *
 * The checks are deliberately narrow. This is not a prose critic — a model judging prose
 * is the thing that failed in the first place. It catches the failures that are cheap to
 * see and were measured in a real chat: the stocked body beat, a reply that opens on the
 * previous reply's sentence, a narration sentence that chains three "and" clauses, a
 * reply that ran past its own length setting, a reply that talks past its dialogue
 * setting, and replies that keep opening in the same shape — "The …" narration or
 * ellipsis-led speech, narration that has collapsed into sentence fragments, and
 * three stocked constructions: manufactured contrasts, delivery reports and
 * scaffold comparisons. Anything subtler is left to the reader.
 */

export type GuardKind =
  | 'banned'
  | 'opening'
  | 'andChain'
  | 'repetition'
  | 'length'
  | 'dialogueShare'
  | 'openerShape'
  | 'dialogueOpener'
  | 'dialogueLines'
  | 'fragments'
  | 'contrastFoil'
  | 'deliveryReport'
  | 'scaffold';

export interface GuardViolation {
  kind: GuardKind;
  /** What fired, in the panel's words. */
  detail: string;
  /** The smallest useful excerpt, for the toast and the repair prompt. */
  snippet: string;
}

/**
 * Removes machine-authored blocks before prose analysis.
 *
 * Freaky Frankenstein's Internal States and its GFX pop-in blocks are raw HTML appended
 * to the reply (`<!-- GFX_START -->…<!-- GFX_END -->`, `<internal_states>…</internal_states>`).
 * They are markup, not narration: counting their lines as fragment sentences, repeated
 * phrases or paragraph length would flag every valid FF reply and send the repair model
 * after the state block instead of the prose.
 */
export function stripMachineBlocks(content: string): string {
  return content
    .replace(/<!--\s*GFX_START\s*-->[\s\S]*?(?:<!--\s*GFX_END\s*-->|$)/gi, '')
    .replace(/<internal_states\b[^>]*>[\s\S]*?(?:<\/internal_states\s*>|$)/gi, '');
}

/**
 * The prose side of a reply, for opener analysis.
 *
 * `stripMachineBlocks` removes the FF block, which is enough for fragment and ceiling
 * checks. Opener helpers also need the FF header line gone: `[ 🕰️ Time … ]` is a fixed
 * scene header the model emits first on every turn, and counting it as the opening shape
 * both hides the real opener and teaches the narrator to avoid a mandatory header.
 */
function proseForOpener(content: string): string {
  return stripMachineBlocks(content).trimStart();
}

function stripFfHeader(text: string): string {
  if (!text.startsWith('[')) return text;
  const end = text.indexOf(']');
  if (end === -1) return text;
  const header = text.slice(0, end + 1);
  if (!/🕰️|🗓️|📍|Day\s*#/.test(header)) return text;
  return text.slice(end + 1).trimStart();
}

export interface GuardOptions {
  /** The reader's own additions, on top of `BANNED_BEATS`. */
  bans?: string[];
  /** The preceding assistant replies, newest first. Used for opening repetition. */
  previous?: string[];
  /**
   * More preceding assistant replies, newest first, for opening-shape dominance.
   * Defaults to `previous` when absent. Eight is enough to see a habit without
   * punishing a chat's opening turns, which have almost no history to judge against.
   */
  shapeHistory?: string[];
  /**
   * Paragraph ceiling for the chat's length setting. `null` means no ceiling.
   * Deliberately slack: the setting says five paragraphs, a compliant six is not a bug.
   */
  maxParagraphs?: number | null;
  /**
   * Dialogue share ceiling for the chat's frequency setting, 0 to 1. `null` means no
   * ceiling. Replies under `DIALOGUE_SHARE_MIN_WORDS` are exempt — a percentage of
   * twenty words is noise, not a finding.
   */
  dialogueMax?: number | null;
  /**
   * Spoken-line ceiling for the whole reply, for the quiet frequencies: silent
   * allows one quoted line, sparse three. A count over the entire response —
   * a percentage can be diluted by long narration until three speeches pass
   * a "silent" ceiling. `null` means no line ceiling. Phone-text lines never
   * count (see `DialogueSplit.speech`).
   */
   dialogueLinesMax?: number | null;
  /**
   * Fragment-share ceiling for the chat's rhythm setting: the share of narration
   * sentences of three words or fewer past which the reply has collapsed into
   * telegraphic fragments ("Hand over hers. Watching her blush.") rather than
   * choosing short sentences. `null` means no ceiling — the percussive rhythm
   * permits fragments by design, and `off` leaves sentence shape to the card.
   */
  fragmentMax?: number | null;
}

/**
 * The stock beats measured across the live transcript. Kept literal: a pattern that fires
 * on `voice comes out` also fires on a character describing a voice, which is why the guard
 * only reads narration and never dialogue.
 */
export const BANNED_BEATS: string[] = [
  'jaw works',
  'throat works',
  'ears burn',
  'ears are burning',
  'voice comes out',
  'voice is wrecked',
  'face is doing the thing',
  'barely a breath',
  'eyes half-closed',
  'breath catches',
  'breath catching',
  'breath hitching',
  'pupil dilation',
  'pupils dilate',
  'desk lamp hums',
  'kettle fogs',
  'something shifted in',
  'the air was thick with',
  'ozone',
];

export interface DialogueSplit {
  /** The reply with quoted speech and digital text blanked out. */
  narration: string;
  /** Every quoted line and `**name**:` message, in order. */
  dialogue: string[];
  /**
   * Quoted speech and backticked lines only — what the dialogue-frequency
   * setting governs. `**name**:` phone-text lines are transcript format, not
   * speech: each sits on its own line, they are not paragraphs, and they do
   * not count as dialogue for share or line-count purposes.
   */
  speech: string[];
}

/**
 * Split a reply into narration and dialogue.
 *
 * Quote-aware rather than regex-only, because a naive `"[^"]*"` breaks on the apostrophe
 * inside a line and on a quote that never closes. Curly quotes count. Backticked text is
 * treated as dialogue too: in this app it is a phone message, not prose.
 */
export function splitDialogue(content: string): DialogueSplit {
  const dialogue: string[] = [];
  const speech: string[] = [];
  let narration = '';
  let i = 0;

  while (i < content.length) {
    const ch = content[i];
    if (ch === '"' || ch === '\u201c') {
      const close = ch === '\u201c' ? '\u201d' : '"';
      let j = i + 1;
      while (j < content.length && content[j] !== close) j += 1;
      if (j < content.length) {
        dialogue.push(content.slice(i + 1, j));
        speech.push(content.slice(i + 1, j));
        narration += ' '.repeat(j - i + 1);
        i = j + 1;
        continue;
      }
    }
    if (ch === '`') {
      const j = content.indexOf('`', i + 1);
      if (j !== -1) {
        dialogue.push(content.slice(i + 1, j));
        speech.push(content.slice(i + 1, j));
        narration += ' '.repeat(j - i + 1);
        i = j + 1;
        continue;
      }
    }
    narration += ch;
    i += 1;
  }

  // A digital-text line is one speaker's message, not narration. Masking the whole line
  // also keeps its lowercase texting style out of the sentence checks.
  const masked = narration.split('\n').map((line) => {
    if (/^\s*\*\*[^*\n]+\*\*:/.test(line)) {
      dialogue.push(line.replace(/^\s*\*\*[^*\n]+\*\*:\s*/, ''));
      return ' '.repeat(line.length);
    }
    return line;
  });

  return { narration: masked.join('\n'), dialogue, speech };
}

/** The first sentence, or `''` when the reply opens on dialogue or a thought. */
export function firstSentence(text: string): string {
  const trimmed = text.trimStart();
  if (trimmed.length === 0) return '';
  if (trimmed[0] === '"' || trimmed[0] === '\u201c' || trimmed[0] === '*') return '';

  let inQuote = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '"' || ch === '\u201c' || ch === '\u201d') inQuote = !inQuote;
    if (ch === '\n') return trimmed.slice(0, i);
    if (!inQuote && (ch === '.' || ch === '!' || ch === '?') && /^(\s|$)/.test(trimmed.slice(i + 1))) {
      return trimmed.slice(0, i + 1);
    }
  }
  return trimmed;
}


/** How many preceding replies the opening-shape checks judge against. */
const OPENER_HISTORY_LIMIT = 8;
/** "The …" openers in that history before a new one counts as the habit, not a coincidence. */
const THE_NOUN_HISTORY_MIN = 3;
/** Ellipsis-led speech openers in that history before the habit counts as established. */
const ELLIPSIS_HISTORY_MIN = 2;

/**
 * The shape a reply or paragraph opens with, whatever the words are.
 *
 * Only two shapes are worth naming — narration opening on "The <noun>" ("The
 * cushion stays…", "The tap squeaks off.") and speech opening on an ellipsis ("…Okay.") —
 * plus plain dialogue. Everything else is 'other'. The detector judges shapes against
 * RATES over recent replies, never against a single instance: one "The kettle ticks"
 * opener is prose, five in eight replies is a rut.
 */
export type OpenerShape = 'the-noun' | 'ellipsis-dialogue' | 'dialogue' | 'other';

export function openerShape(text: string): OpenerShape {
  const trimmed = stripFfHeader(proseForOpener(text));
  if (trimmed.length === 0) return 'other';
  const first = trimmed[0];
  if (first === '"' || first === '\u201c') {
    return /^\s*(?:\.\.\.|\u2026)/.test(trimmed.slice(1, 9)) ? 'ellipsis-dialogue' : 'dialogue';
  }
  if (trimmed.startsWith('**')) return 'dialogue';
  if (first === '*') return 'other';
  const words = trimmed.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  if (words[0] === 'the' && words.length >= 3) return 'the-noun';
  return 'other';
}

/**
 * One-line steer lines naming a dominant opening shape in recent replies, for the
 * narrator's tail. `[]` when no shape dominates — or before there is enough history
 * to call anything a habit.
 */
export function openerShapeLines(
  previous: string[],
  limit: number = OPENER_HISTORY_LIMIT,
): string[] {
  const all = previous.slice(0, limit).map(openerShape);
  if (all.length < 4) return [];
  const lines: string[] = [];
  const theCount = all.filter((shape) => shape === 'the-noun').length;
  if (theCount >= THE_NOUN_HISTORY_MIN) {
    lines.push(
      `${theCount} of the last ${all.length} replies opened with "The …" — open this reply in a different shape: the character acting, dialogue, a sensation, or a consequence mid-sentence.`,
    );
  }
  const ellipsisCount = all.filter((shape) => shape === 'ellipsis-dialogue').length;
  if (ellipsisCount >= ELLIPSIS_HISTORY_MIN) {
    lines.push(
      `${ellipsisCount} of the last ${all.length} replies opened speech with an ellipsis — start spoken lines with a word, not "…".`,
    );
  }
  return lines;
}

/** The opening of one reply, dialogue included, first quoted line and all. */
function openerText(text: string): string {
  const trimmed = stripFfHeader(proseForOpener(text));
  if (trimmed[0] === '"' || trimmed[0] === '\u201c') {
    const close = trimmed.indexOf('"', 1);
    const smartClose = trimmed.indexOf('\u201d', 1);
    const end = [close, smartClose].filter((at) => at > 0).sort()[0];
    const line = end ? trimmed.slice(0, end + 1) : trimmed.split('\n')[0];
    return line.replace(/\s+/g, ' ').trim();
  }
  return firstSentence(trimmed).replace(/\s+/g, ' ').trim();
}

/**
 * The opening shape of the last few replies, for the narrator's tail.
 *
 * The craft block already says "never open two replies the same way"; this is the same rule
 * with the actual openings attached. A model that sees its previous first sentences has a
 * concrete shape to avoid, which is stronger than an adjective. Dialogue-led openings are
 * included: a habit of opening speech with an ellipsis is invisible if the list only ever
 * shows narration sentences.
 */
export function recentPhrases(previous: string[], limit = 3): string[] {
  return previous
    .slice(0, limit)
    .map(openerText)
    .filter((line) => line.length > 0)
    .map((line) => (line.length > 180 ? `${line.slice(0, 180)}…` : line));
}

/**
 * Replies shorter than this are exempt from the dialogue-share check: on twenty words a
 * single quoted line is half the reply, and flagging that would punish every short
 * answer. Percentages only mean something once there is enough text to divide.
 */
export const DIALOGUE_SHARE_MIN_WORDS = 120;

/**
 * The share of a reply's words that are quoted speech, or null when the reply is
 * too short to judge. Phone-message lines are excluded: they are transcript
 * format on their own lines, not speech the frequency setting governs.
 */
export function dialogueShare(content: string): number | null {
  const { narration, speech } = splitDialogue(content);
  const spoken = speech.join(' ').toLowerCase().match(/[a-z0-9']+/g)?.length ?? 0;
  const narrated = narration.toLowerCase().match(/[a-z0-9']+/g)?.length ?? 0;
  const total = spoken + narrated;
  if (total < DIALOGUE_SHARE_MIN_WORDS) return null;
  return spoken / total;
}

/** Narration sentences, split the same way the and-chain check splits them. */
function narrationSentences(narration: string): string[] {
  return narration
    .split(/(?<=[.!?])\s+|\n+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Fewer narration sentences than this and a fragment share is noise, not a finding. */
const FRAGMENT_MIN_SENTENCES = 8;
/** A fragment is a narration sentence of at most this many words. */
const FRAGMENT_MAX_WORDS = 3;

interface FragmentStats {
  share: number;
  fragments: number;
  total: number;
  first: string;
}

function fragmentStats(narration: string): FragmentStats | null {
  const sentences = narrationSentences(narration)
    .map((sentence) => ({ sentence, words: sentence.match(/[a-z0-9']+/gi) ?? [] }))
    .filter((entry) => entry.words.length > 0);
  if (sentences.length < FRAGMENT_MIN_SENTENCES) return null;
  const found = sentences.filter((entry) => entry.words.length <= FRAGMENT_MAX_WORDS);
  return {
    share: found.length / sentences.length,
    fragments: found.length,
    total: sentences.length,
    first: found[0]?.sentence ?? '',
  };
}

/**
 * The share of narration sentences that are fragments, or null when the reply has
 * too few narration sentences to judge. Dialogue never counts: spoken fragments
 * masked out of the narration are speech rhythm, not prose collapse.
 */
export function fragmentShare(content: string): number | null {
  return fragmentStats(splitDialogue(content).narration)?.share ?? null;
}

/**
 * Stocked constructions, matched on narration only. Each pattern is the shape, not
 * a word list — a banned phrase just gets a synonym, a banned shape does not.
 * Kept deliberately narrow: the first contrast pattern needs the "but", the second
 * the "isn't X, it's Y" turn, so an ordinary correction ("tea, not coffee") is clean.
 */
const CONTRAST_FOIL_PATTERNS: RegExp[] = [
  /\bnot\s+(?:just\s+|only\s+|merely\s+)?[^.!?\n]{1,60}?\bbut\b/,
  /\b(?:isn't|wasn't|isn’t|wasn’t)\b[^.!?\n]{1,60}?\b(?:it's|it is|it was)\b/,
];

const DELIVERY_REPORT_PATTERNS: RegExp[] = [
  /\b(?:words|voice|answer|reply|question|laugh|tone|line|syllables)\s+(?:came|slipped|scraped|forced|dragged|spilled|escaped|emerged)\s+out\b/,
];

const SCAFFOLD_PATTERNS: RegExp[] = [
  /\bwith the\s+(?:[a-z']+\s+){1,4}of\s+(?:someone|somebody|anyone|a person)\s+who\b/,
  /\b(?:air|expression|patience|pace|presence|look|manner)\s+of\s+(?:someone|somebody|anyone|a person)\s+who\b/,
];

function shingles(words: string[], size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i + size <= words.length; i += 1) out.push(words.slice(i, i + size).join(' '));
  return out;
}

/**
 * Every rule the guard can fire, in the order the panel lists them.
 *
 * `previous` is the preceding assistant replies on the visible path, newest first. The
 * opening check compares the first sentence's 4-word shingles against theirs, which is how
 * "Her hips keep slamming down, ass hitting his thighs" is caught against the reply that
 * already said it. Four words is the shortest phrase that survives as a signature; two or
 * three would fire on "in the dark" and teach the reader to ignore the badge.
 */
export function detectViolations(rawContent: string, options: GuardOptions = {}): GuardViolation[] {
  const violations: GuardViolation[] = [];
  // Machine blocks are markup, not prose — both in this reply and in the history it is
  // compared against.
  const content = stripMachineBlocks(rawContent);
  const previousReplies = (options.previous ?? []).map(stripMachineBlocks);
  const { narration, speech } = splitDialogue(content);
  const lowerNarration = narration.toLowerCase();

  const bans = [...BANNED_BEATS, ...(options.bans ?? [])]
    .map((ban) => ban.trim().toLowerCase())
    .filter((ban) => ban.length >= 3);
  const seen = new Set<string>();
  for (const ban of bans) {
    if (seen.has(ban) || !lowerNarration.includes(ban)) continue;
    seen.add(ban);
    violations.push({ kind: 'banned', detail: `stock beat: "${ban}"`, snippet: ban });
  }

  const constructionChecks: Array<{ kind: GuardKind; label: string; patterns: RegExp[] }> = [
    { kind: 'contrastFoil', label: 'manufactured contrast', patterns: CONTRAST_FOIL_PATTERNS },
    { kind: 'deliveryReport', label: 'delivery report', patterns: DELIVERY_REPORT_PATTERNS },
    { kind: 'scaffold', label: 'scaffold comparison', patterns: SCAFFOLD_PATTERNS },
  ];
  for (const check of constructionChecks) {
    for (const pattern of check.patterns) {
      const matched = lowerNarration.match(pattern);
      if (!matched) continue;
      const text = matched[0].trim();
      violations.push({
        kind: check.kind,
        detail: `${check.label}: "${text}"`,
        snippet: text.slice(0, 160),
      });
      break;
    }
  }

  const first = firstSentence(content);
  const firstWords = first.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  if (firstWords.length >= 4) {
    const mine = new Set(shingles(firstWords, 4));
    for (const previous of previousReplies) {
      const prevWords = firstSentence(previous).toLowerCase().match(/[a-z0-9']+/g) ?? [];
      if (prevWords.length < 4) continue;
      const shared = shingles(prevWords, 4).find((shingle) => mine.has(shingle));
      if (shared) {
        violations.push({
          kind: 'opening',
          detail: `opens on the previous reply's phrase: "${shared}"`,
          snippet: first.slice(0, 160),
        });
        break;
      }
    }
  }

  // Repetition anywhere in the narration, not only the opening. The opening check catches
  // the most visible form; this catches the same gesture or sentence arriving four paragraphs
  // later, which is the one the reader experiences as "she keeps doing the same thing".
  // Four words and at least two content words: a shared "in the dark" is not a tic.
  if (previousReplies.length > 0) {
    const currentWords = lowerNarration.match(/[a-z0-9']+/g) ?? [];
    if (currentWords.length >= 4) {
      const previousShingles = new Set<string>();
      for (const previous of previousReplies) {
        const prevNarration = splitDialogue(previous).narration.toLowerCase();
        const prevWords = prevNarration.match(/[a-z0-9']+/g) ?? [];
        for (const shingle of shingles(prevWords, 4)) previousShingles.add(shingle);
      }
      const repeated = shingles(currentWords, 4).find((shingle) => {
        if (!previousShingles.has(shingle)) return false;
        if (first.toLowerCase().includes(shingle)) return false;
        const content = shingle.split(' ').filter((word) => STOP_WORDS[word] !== true);
        return content.length >= 2;
      });
      if (repeated) {
        const sentence = narration
          .split(/(?<=[.!?])\s+|\n+/)
          .find((entry) => entry.toLowerCase().includes(repeated));
        violations.push({
          kind: 'repetition',
          detail: `repeats a recent phrase: "${repeated}"`,
          snippet: (sentence ?? repeated).slice(0, 160),
        });
      }
    }
  }

  // Opening SHAPE against recent history. The verbatim checks above catch a repeated
  // phrase; they cannot catch a repeated frame — "The cushion stays…", "The tap
  // squeaks off.", "The chopsticks point…" share no 4-gram, yet the reader experiences
  // one rut. Measured on a live chat: ~28 of the last ~40 replies opened "The <noun>",
  // and ~10 opened speech with an ellipsis, while every repair chased phrases. So the
  // shape is judged by rate over the last eight replies, and by paragraph dominance
  // inside the reply itself. Ellipsis-led speech is flag-only: the repair contract
  // preserves quoted lines exactly, so it cannot be rewritten away.
  const shapeHistory = (options.shapeHistory ?? options.previous ?? [])
    .map(stripMachineBlocks)
    .slice(0, OPENER_HISTORY_LIMIT);
  const priorShapes = shapeHistory.map(openerShape);
  const myShape = openerShape(content);

  if (myShape === 'the-noun' && priorShapes.length >= 4) {
    const count = priorShapes.filter((shape) => shape === 'the-noun').length;
    if (count >= THE_NOUN_HISTORY_MIN) {
      violations.push({
        kind: 'openerShape',
        detail: `opens with "The …" like ${count} of the last ${priorShapes.length} replies`,
        snippet: (firstSentence(content) || content.trim()).slice(0, 160),
      });
    }
  }

  const paragraphs = content
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0 && !isMessageBlock(paragraph));
  if (paragraphs.length >= 3) {
    const theParagraphs = paragraphs.filter(
      (paragraph) => openerShape(paragraph) === 'the-noun',
    );
    if (
      theParagraphs.length >= 3 &&
      theParagraphs.length / paragraphs.length >= 0.6
    ) {
      violations.push({
        kind: 'openerShape',
        detail: `opens ${theParagraphs.length} of ${paragraphs.length} paragraphs with "The …"`,
        snippet: (firstSentence(theParagraphs[0]) || theParagraphs[0]).slice(0, 160),
      });
    }
  }

  const ellipsisLines = speech.filter((line) => /^\s*(?:\.\.\.|\u2026)/.test(line));
  if (ellipsisLines.length >= 2) {
    violations.push({
      kind: 'dialogueOpener',
      detail: `${ellipsisLines.length} spoken lines open with an ellipsis`,
      snippet: ellipsisLines[0].slice(0, 160),
    });
  } else if (myShape === 'ellipsis-dialogue' && priorShapes.length >= 4) {
    const count = priorShapes.filter((shape) => shape === 'ellipsis-dialogue').length;
    if (count >= ELLIPSIS_HISTORY_MIN) {
      violations.push({
        kind: 'dialogueOpener',
        detail: `opens speech with an ellipsis, like ${count} of the last ${priorShapes.length} replies`,
        snippet: (ellipsisLines[0] ?? content.trim()).slice(0, 160),
      });
    }
  }

  for (const sentence of narrationSentences(narration)) {
    const count = (sentence.match(/\band\b/gi) ?? []).length;
    if (count >= 3) {
      violations.push({
        kind: 'andChain',
        detail: `${count} "and" clauses in one narration sentence`,
        snippet: sentence.slice(0, 160),
      });
    }
  }

  if (options.fragmentMax != null) {
    const stats = fragmentStats(narration);
    if (stats && stats.share > options.fragmentMax) {
      violations.push({
        kind: 'fragments',
        detail: `${stats.fragments} of ${stats.total} narration sentences are fragments (≤3 words)`,
        snippet: stats.first.slice(0, 160),
      });
    }
  }

  if (options.maxParagraphs != null) {
    // A paragraph made up entirely of `**name**:` phone-message lines is transcript, not
    // prose: it is one dialogue beat rendered as texts, and the ceiling is a pacing rule
    // for narration. Counting it is what filled one chat's phone-text scenes with failed
    // repairs — every join either corrupted the message block or refused. Measured 2026-11-29:
    // 8 of 13 failures on one chat were exactly this shape.
    const paragraphs = content
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim())
      .filter((paragraph) => paragraph.length > 0 && !isMessageBlock(paragraph));
    if (paragraphs.length > options.maxParagraphs) {
      violations.push({
        kind: 'length',
        detail: `${paragraphs.length} paragraphs against a ceiling of ${options.maxParagraphs}`,
        snippet: `${paragraphs.length} paragraphs`,
      });
    }
  }

  if (options.dialogueMax != null) {
    const share = dialogueShare(content);
    if (share !== null && share > options.dialogueMax) {
      const percent = Math.round(share * 100);
      const ceiling = Math.round(options.dialogueMax * 100);
      violations.push({
        kind: 'dialogueShare',
        detail: `${percent}% dialogue against a ceiling of ${ceiling}%`,
        snippet: `${percent}% dialogue`,
      });
    }
  }

  if (options.dialogueLinesMax != null && speech.length > options.dialogueLinesMax) {
    violations.push({
      kind: 'dialogueLines',
      detail: `${speech.length} spoken lines in one reply against a ceiling of ${options.dialogueLinesMax}`,
      snippet: speech[0].slice(0, 160),
    });
  }

  return violations;
}

/**
 * Whether a paragraph is made up entirely of `**name**:` phone-message lines.
 *
 * The detector masks those lines out of the narration everywhere else — see
 * `splitDialogue` — and the length ceiling follows suit: a texting block is dialogue
 * formatting, not a prose paragraph, so it does not count against the reader's pacing
 * setting. `mergeToCeiling` uses the same predicate to refuse any join that would move a
 * message line off its line start, which is what the dialogue-preservation gate reads as
 * a changed line.
 */
export function isMessageBlock(paragraph: string): boolean {
  const lines = paragraph.split('\n').filter((line) => line.trim().length > 0);
  return lines.length > 0 && lines.every((line) => /^\s*\*\*[^*\n]+\*\*:/.test(line));
}

/** Whether any line of the paragraph is a `**name**:` phone-message line. */
export function hasMessageLine(paragraph: string): boolean {
  return paragraph.split('\n').some((line) => /^\s*\*\*[^*\n]+\*\*:/.test(line));
}

/**
 * One dialogue line with model glyph noise canonicalized: whitespace runs, ellipsis
 * spellings (`...`, `. . .`, `…`), quote-mark styles, and dash spellings all collapse
 * to one form each, and mechanical punctuation (`,.;:`) is dropped. Only consistency
 * matters here, not beauty — both sides go through the same function, so anything
 * still different after this is a changed word, changed order, or changed line count.
 *
 * The line is drawn at tone: `?` and `!` stay strict because turning a question into a
 * statement is a real edit, while a comma reflowing into a period as the model
 * restructures narration around the line is mechanics. Words, case, and the surviving
 * marks stay strict — the reader liked the dialogue, and silent edits to it are the
 * one thing this feature must not do.
 */
export function normalizeDialogueLine(line: string): string {
  return line
    .replace(/\s+/g, ' ')
    .replace(/\.\s*\.\s*\.|\u2026/g, '\u2026')
    .replace(/[,.;:]+/g, '')
    .replace(/[\u201c\u201d\u201e]/g, '"')
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/--|[\u2013]/g, '\u2014')
    .replace(/\s+-\s+/g, '\u2014')
    .replace(/\s*\u2014\s*/g, '\u2014')
    .replace(/^[\s"'\u201c\u201d]+|[\s"'\u201c\u201d]+$/g, '')
    .trim();
}

/**
 * Whether a repair preserved every line of dialogue.
 *
 * The repair prompt says to change only narration, but a model asked to rewrite prose will
 * paraphrase a line and call it preserved. This is the check that rejects that: every
 * original line must still be present, in the same order, with its words intact. A repair
 * that merges two lines is rejected even if the meaning survived. Glyph noise alone
 * (ellipsis or quote style) is not a change — see `normalizeDialogueLine`.
 */
export function preservesDialogue(original: string, repaired: string): boolean {
  const before = splitDialogue(original)
    .dialogue.map(normalizeDialogueLine)
    .filter((line) => line.length > 0);
  const after = splitDialogue(repaired)
    .dialogue.map(normalizeDialogueLine)
    .filter((line) => line.length > 0);
  if (before.length !== after.length) return false;
  return before.every((line, index) => line === after[index]);
}

/**
 * What the repair changed in the dialogue, as a message fragment — `(3 lines → 2)` for
 * a count change, `("…" → "…")` with the first differing line pair otherwise — or null
 * when the dialogue is preserved. A bare "the repair changed the dialogue" leaves the
 * reader guessing whether the model paraphrased a line or only re-spelled an ellipsis;
 * the fragment is what lets the next loosening be data-driven instead of a guess.
 */
export function dialogueDiff(original: string, repaired: string): string | null {
  const lines = (content: string): Array<{ raw: string; norm: string }> =>
    splitDialogue(content)
      .dialogue.map((line) => ({
        raw: line.replace(/\s+/g, ' ').trim(),
        norm: normalizeDialogueLine(line),
      }))
      .filter((entry) => entry.norm.length > 0);
  const before = lines(original);
  const after = lines(repaired);
  if (before.length !== after.length) return `(${before.length} lines → ${after.length})`;
  const index = before.findIndex((entry, at) => entry.norm !== after[at].norm);
  if (index === -1) return null;
  // Compared normalized, displayed raw: the reader should see what the model
  // actually wrote, punctuation and all.
  const clip = (line: string): string =>
    line.length > 80 ? `${line.slice(0, 80)}…` : line;
  return `("${clip(before[index].raw)}" → "${clip(after[index].raw)}")`;
}

const STOP_WORDS: Record<string, true> = Object.fromEntries(
  [
    'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'of', 'for', 'with', 'her',
    'his', 'she', 'he', 'it', 'its', 'was', 'were', 'is', 'are', 'that', 'this', 'as', 'by',
    'from', 'into', 'then', 'so', 'if', 'not', 'no', 'yes', 'up', 'down', 'out', 'off',
  ].map((word) => [word, true] as const),
);

/**
 * What to learn from a hand edit.
 *
 * Not a diff. A reader deletes whole paragraphs for story reasons, and teaching those to
 * the guard would ban the plot. A phrase is learned only when it is a known stock beat, or
 * when it repeats inside the deleted narration — the two signals that separate a tic from
 * a choice. At most three per edit, so one unusual edit cannot flood the list.
 */
export function learnFromEdit(before: string, after: string): string[] {
  const beforeNarration = splitDialogue(before).narration.toLowerCase();
  const afterNarration = splitDialogue(after).narration.toLowerCase();
  const learned: string[] = [];

  for (const ban of BANNED_BEATS) {
    if (beforeNarration.includes(ban) && !afterNarration.includes(ban)) learned.push(ban);
  }

  const words = beforeNarration.match(/[a-z']+/g) ?? [];
  const counts = new Map<string, number>();
  for (let size = 3; size <= 5; size += 1) {
    for (let i = 0; i + size <= words.length; i += 1) {
      const phrase = words.slice(i, i + size).join(' ');
      counts.set(phrase, (counts.get(phrase) ?? 0) + 1);
    }
  }

  const repeated = [...counts.entries()]
    .filter(([phrase, count]) => count >= 2 && !afterNarration.includes(phrase))
    .sort((a, b) => b[0].length - a[0].length);

  for (const [phrase] of repeated) {
    if (learned.some((entry) => entry.includes(phrase) || phrase.includes(entry))) continue;
    if (phrase.split(' ').every((word) => STOP_WORDS[word] === true)) continue;
    learned.push(phrase);
    if (learned.length >= 3) break;
  }

  return [...new Set(learned)].slice(0, 3);
}
