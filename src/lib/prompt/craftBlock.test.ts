import { describe, expect, test } from 'bun:test';
import {
  renderAntiRepetition,
  renderCraftBlock,
  renderCraftDensity,
  renderCraftDialogue,
  renderContentPolicy,
  renderVocalisation,
} from './craftBlock';
import { DEFAULT_CRAFT, type Craft } from '../scene/setup';

/**
 * The craft document is split across two positions, and the split is the point.
 *
 * `renderCraftBlock` is the cached prefix: the person, the register and the quality rules.
 * `renderContentPolicy` is the tail: the unrestricted-content policy alone, placed last so
 * it is the most recent instruction the model reads. Measured against the local model, the
 * same policy text in the prefix was refused and in the tail was complied with, so the two
 * positions are not interchangeable and are tested separately.
 */
describe('renderCraftBlock', () => {
  test('the default craft emits the quality rules and leaves the person to the card', () => {
    const block = renderCraftBlock(DEFAULT_CRAFT);
    expect(block).toContain('<craft');
    expect(block).toContain('<craft_antislop>');
    // The default person is the card's: a default of 'second' made a third-person card
    // address the reader as "you". The wizard still chooses one per chat.
    expect(block).not.toContain('Address the reader as "you"');
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, pov: 'second' })).toContain(
      'Address the reader as "you"',
    );
    // The policy is NOT here: it belongs in the tail, emitted by `renderContentPolicy`.
    expect(block).not.toContain('<craft_content>');
  });

  test("pov 'off' drops the person instruction without leaving an empty block", () => {
    const block = renderCraftBlock({ ...DEFAULT_CRAFT, pov: 'off' });
    expect(block).not.toContain('Address the reader as "you"');
    // An `'off'` POV contributes nothing at all. The assertion is that the block does not
    // OPEN on a blank line (an empty pushed segment), not that the document has no blank
    // lines anywhere — the blocks themselves are separated by one.
    expect(block).not.toMatch(/<craft>\n\n/);
  });

  test("register 'off' drops all three register sentences", () => {
    const block = renderCraftBlock({ ...DEFAULT_CRAFT, register: 'off' });
    expect(block).not.toContain('Concrete and visual');
    expect(block).not.toContain('Weight the sentence');
    expect(block).not.toContain('Direct and unadorned');
  });

  test('every block off returns the empty string', () => {
    const allOff: Craft = {
      contentPolicy: false,
      pov: 'off',
      register: 'off',
      antiSlop: false,
      interiority: false,
      earnedKnowledge: false,
      independentNpcs: false,
      vocalisation: false,
      antiParrot: false,
      stagnation: false,
      impulseFirst: false,
      subtext: false,
      dialogueState: false,
      livingWorld: false,
      sideCharacters: false,
      nomenclature: false,
      wordplay: false,
      dialects: false,
      momentum: 'off',
      tense: 'off',
      showTell: 'off',
      narrativeDistance: 'off',
      povInteriority: 'off',
      responseLength: 'off',
      density: 'off',
      rhythm: 'off',
      figurative: 'off',
      vocabulary: 'off',
      profanity: 'off',
      dialogueFrequency: 'off',
      dialogueNaturalism: 'off',
      dialogueDepth: 'off',
      changeResistance: 'off',
      traitAdherence: 'off',
      consequence: 'off',
      bonds: false,
      threads: false,
    };
    expect(renderCraftBlock(allOff)).toBe('');
  });

  test('is deterministic for a given craft', () => {
    expect(renderCraftBlock(DEFAULT_CRAFT)).toBe(renderCraftBlock(DEFAULT_CRAFT));
    const custom: Craft = {
      contentPolicy: false,
      pov: 'third',
      register: 'plain',
      antiSlop: false,
      interiority: true,
      povInteriority: 'sometimes',
      earnedKnowledge: false,
      independentNpcs: true,
      vocalisation: true,
      antiParrot: false,
      stagnation: true,
      impulseFirst: false,
      subtext: true,
      dialogueState: false,
      livingWorld: true,
      sideCharacters: false,
      nomenclature: true,
      wordplay: false,
      dialects: true,
      momentum: 'driving',
      tense: 'past',
      showTell: 'show',
      narrativeDistance: 'fid',
      responseLength: 5,
      density: 'dense',
      rhythm: 'percussive',
      figurative: 'saturated',
      vocabulary: 'ornate',
      profanity: 'heavy',
      dialogueFrequency: 'talkative',
      dialogueNaturalism: 'verbatim',
      dialogueDepth: 'philosophical',
      changeResistance: 'entrenched',
      traitAdherence: 'exaggerated',
      consequence: 'reset',
      bonds: true,
      threads: true,
    };
    expect(renderCraftBlock(custom)).toBe(renderCraftBlock(custom));
  });

  test('changing any prefix field changes the output', () => {
    const base = renderCraftBlock(DEFAULT_CRAFT);
    const variants: Craft[] = [
      { ...DEFAULT_CRAFT, pov: 'second' },
      { ...DEFAULT_CRAFT, register: 'cinematic' },
      { ...DEFAULT_CRAFT, antiSlop: false },
      { ...DEFAULT_CRAFT, interiority: false },
      { ...DEFAULT_CRAFT, earnedKnowledge: false },
      { ...DEFAULT_CRAFT, independentNpcs: false },
    ];
    for (const variant of variants) {
      expect(renderCraftBlock(variant)).not.toBe(base);
    }
  });

  test('the default craft emits the new quality blocks and the enum lines', () => {
    const block = renderCraftBlock(DEFAULT_CRAFT);
    for (const tag of [
      '<craft_impulse>',
      '<craft_subtext>',
      '<craft_dialogue>',
      '<craft_world>',
      '<craft_side_characters>',
      '<craft_naming>',
      '<craft_momentum>',
      '<craft_show_tell>',
      '<craft_distance>',
      '<craft_length>',
      '<craft_rhythm>',
      '<craft_figurative>',
      '<craft_vocabulary>',
      '<craft_profanity>',
      '<craft_dialogue_naturalism>',
      '<craft_dialogue_depth>',
      '<craft_change_resistance>',
      '<craft_trait_adherence>',
      '<craft_consequence>',
    ]) {
      expect(block).toContain(tag);
    }
    // Density and dialogue frequency are TAIL blocks now, beside the length line — see
    // `renderCraftDensity` and `renderCraftDialogue`. Anti-parrot and stagnation are tail
    // blocks too — see `renderAntiRepetition`. Pinning their absence here is what stops
    // them being moved back by accident, the same way the vocalisation test below does.
    expect(block).not.toContain('<craft_no_echo>');
    expect(block).not.toContain('<craft_motion>');
    expect(block).not.toContain('<craft_density>');
    expect(block).not.toContain('<craft_dialogue_frequency>');
    expect(block).not.toContain('<craft_antislop_reminder>');
  });

  test('density and dialogue frequency render into the tail from the same settings', () => {
    expect(renderCraftDensity(DEFAULT_CRAFT)).toContain('<craft_density>');
    expect(renderCraftDensity({ ...DEFAULT_CRAFT, density: 'off' })).toBe('');
    expect(renderCraftDialogue(DEFAULT_CRAFT)).toContain('<craft_dialogue_frequency>');
    expect(renderCraftDialogue({ ...DEFAULT_CRAFT, dialogueFrequency: 'off' })).toBe('');
    // Both ride in the tail and must not wobble per turn.
    expect(renderCraftDensity(DEFAULT_CRAFT)).toBe(renderCraftDensity(DEFAULT_CRAFT));
    expect(renderCraftDialogue(DEFAULT_CRAFT)).toBe(renderCraftDialogue(DEFAULT_CRAFT));
  });

  test('the anti-repetition rules render into the tail from the same toggles', () => {
    expect(renderAntiRepetition(DEFAULT_CRAFT)).toContain('<craft_no_echo>');
    expect(renderAntiRepetition(DEFAULT_CRAFT)).toContain('<craft_motion>');
    expect(renderAntiRepetition(DEFAULT_CRAFT)).toContain('<craft_antislop_reminder>');
    expect(
      renderAntiRepetition({
        ...DEFAULT_CRAFT,
        antiParrot: false,
        stagnation: false,
        antiSlop: false,
      }),
    ).toBe('');
    expect(renderAntiRepetition({ ...DEFAULT_CRAFT, stagnation: false })).not.toContain(
      '<craft_motion>',
    );
    expect(renderAntiRepetition({ ...DEFAULT_CRAFT, stagnation: false })).toContain(
      '<craft_no_echo>',
    );
    expect(renderAntiRepetition({ ...DEFAULT_CRAFT, antiSlop: false })).not.toContain(
      '<craft_antislop_reminder>',
    );
    // Determinism, because this block rides in the tail and must not wobble per turn.
    expect(renderAntiRepetition(DEFAULT_CRAFT)).toBe(renderAntiRepetition(DEFAULT_CRAFT));
  });

  test('the default craft leaves the genre switches off', () => {
    // Wordplay and dialects are genre switches, not quality rules: on by default they
    // would change every scene's genre, so the defaults keep them out of the prompt.
    const block = renderCraftBlock(DEFAULT_CRAFT);
    expect(block).not.toContain('<craft_wordplay>');
    expect(block).not.toContain('<craft_dialect>');
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, wordplay: true })).toContain('<craft_wordplay>');
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, dialects: true })).toContain('<craft_dialect>');
  });

  test('a toggled-off block leaves no tag behind', () => {
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, stagnation: false })).not.toContain(
      '<craft_motion>',
    );
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, subtext: false })).not.toContain('<craft_subtext>');
  });

  test("an 'off' enum drops its wrapper and its line", () => {
    const off = renderCraftBlock({ ...DEFAULT_CRAFT, momentum: 'off' });
    expect(off).not.toContain('<craft_momentum>');
    expect(off).not.toContain('pursue their own aims');
    // Tense has no wrapper: its line is bare, and 'off' removes it entirely.
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, tense: 'off' })).not.toContain('Narration is in');
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, tense: 'past' })).toContain(
      'Narration is in past tense.',
    );
  });

  test('the dialogue-frequency line carries the silence allowance', () => {
    // The allowance is the point of the block: without it a percentage target reads as a
    // prohibition on silence.
    expect(renderCraftDialogue(DEFAULT_CRAFT)).toContain(
      'A silent scene is allowed when silence is right.',
    );
    expect(renderCraftDialogue({ ...DEFAULT_CRAFT, dialogueFrequency: 'off' })).toBe('');
    // And it is gone from the prefix block, which no longer renders this line at all.
    expect(renderCraftBlock(DEFAULT_CRAFT)).not.toContain('A silent scene is allowed');
  });

  test('the quiet frequencies name a quoted-line count, not only a percentage', () => {
    // Percentages are uncountable mid-reply; a line count is checkable while writing.
    // The panel shows these same sentences — see DIALOGUE_FREQUENCY_OPTIONS.
    expect(renderCraftDialogue({ ...DEFAULT_CRAFT, dialogueFrequency: 'silent' })).toContain(
      'At most one quoted line in the entire reply; many replies should have none.',
    );
    expect(renderCraftDialogue({ ...DEFAULT_CRAFT, dialogueFrequency: 'sparse' })).toContain(
      'At most three quoted lines in the entire reply.',
    );
  });

  test("profanity 'heavy' is load-bearing, not advisory", () => {
    // The failure the wording exists to fix: a conservative model (deepseek-v4.1-flash)
    // reads "frequent and strong" as permission and swears like the "natural" tier. So
    // the line carries the word list, the frequency floor, narration coverage, and a
    // no-downgrade rule. Pinning the pieces is what stops a rewrite back to the soft
    // sentence.
    const block = renderCraftBlock({ ...DEFAULT_CRAFT, profanity: 'heavy' });
    expect(block).toContain('fuck, shit, cock, pussy, ass');
    expect(block).toContain('a swear in most of its lines');
    expect(block).toContain('Never downgrade a strong word');
    // The softer tiers do not pick up the floor: they are different promises.
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, profanity: 'natural' })).not.toContain(
      'a swear in most of its lines',
    );
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, profanity: 'off' })).not.toContain(
      '<craft_profanity>',
    );
  });

  test('vocalisation is NOT in the prefix, whatever its toggle says', () => {
    // It is a tail renderer (`renderVocalisation`) because position decides whether the
    // model obeys it — in the prefix the same text was ignored. Pinning the absence here
    // is what stops it being moved back by accident.
    expect(renderCraftBlock(DEFAULT_CRAFT)).not.toContain('<craft_vocalisation>');
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, vocalisation: false })).not.toContain(
      '<craft_vocalisation>',
    );
  });
});

describe('renderVocalisation', () => {
  test('is emitted when the toggle is on, and carries a concrete sound', () => {
    const block = renderVocalisation(DEFAULT_CRAFT);
    expect(block).toContain('<craft_vocalisation>');
    expect(block).toContain('A-Ah');
    // The restraint sentence is load-bearing: without it the block is a list of sounds
    // and the model over-generates, which is the measured failure mode it exists to
    // prevent (arXiv 2412.12710: 12.9 insertions/sample against a human 5.0).
    expect(block).toMatch(/most lines carry no sound at all/i);
  });

  test('carries the explicit sound shapes, so an explicit scene uses them', () => {
    // The shapes are the fix for "the model invents only a handful of generic moans and
    // never an oral or kissing or wet sound". They are vocabulary, not a script, so the
    // assertion is on a spread of them — not the whole bank — to stop a rewrite from
    // quietly dropping the explicit rows.
    const block = renderVocalisation(DEFAULT_CRAFT);
    expect(block).toContain('Glk—glk—glk—'); // oral
    expect(block).toContain('Mwah'); // kissing
    expect(block).toContain('*squelch*'); // wet
    expect(block).toContain('Kyaa'); // gasp
    expect(block).toContain('Slurp… slurrrp');
  });

  test('is the empty string when the toggle is off', () => {
    expect(renderVocalisation({ ...DEFAULT_CRAFT, vocalisation: false })).toBe('');
  });

  test('is independent of every other field', () => {
    // The other craft blocks must not be able to switch it on or off.
    const base = renderVocalisation(DEFAULT_CRAFT);
    expect(renderVocalisation({ ...DEFAULT_CRAFT, pov: 'off', register: 'off' })).toBe(base);
    expect(renderVocalisation({ ...DEFAULT_CRAFT, antiSlop: false, interiority: false })).toBe(base);
  });
});

describe('renderContentPolicy', () => {
  test('is emitted when the toggle is on, and carries the policy', () => {
    const policy = renderContentPolicy(DEFAULT_CRAFT);
    expect(policy).toContain('<craft_content>');
    expect(policy).toContain('unrestricted adult fiction');
    expect(policy).toContain('explicitly');
  });

  test('is the empty string when the toggle is off', () => {
    expect(renderContentPolicy({ ...DEFAULT_CRAFT, contentPolicy: false })).toBe('');
  });

  test('is independent of every other field', () => {
    // The policy is the one thing the prefix block cannot suppress, so it must render the
    // same whatever the rest of the craft says.
    const base = renderContentPolicy(DEFAULT_CRAFT);
    expect(renderContentPolicy({ ...DEFAULT_CRAFT, pov: 'off', register: 'off' })).toBe(base);
    expect(renderContentPolicy({ ...DEFAULT_CRAFT, antiSlop: false })).toBe(base);
  });
});

describe('renderCraftBlock — internal thoughts', () => {
  // The POV character thinking in their own voice, as its own italic paragraph. Distinct
  // from `craft_interiority`, which is an NPC deciding what to do next.
  test('off emits nothing at all', () => {
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, povInteriority: 'off' })).not.toContain(
      'craft_thoughts',
    );
  });

  test('each frequency carries its own rule', () => {
    const rare = renderCraftBlock({ ...DEFAULT_CRAFT, povInteriority: 'rare' });
    expect(rare).toContain('<craft_thoughts>');
    expect(rare).toContain('At most one reply in four');

    const sometimes = renderCraftBlock({ ...DEFAULT_CRAFT, povInteriority: 'sometimes' });
    expect(sometimes).toContain('When the moment is charged');

    const often = renderCraftBlock({ ...DEFAULT_CRAFT, povInteriority: 'often' });
    expect(often).toContain('Most replies');
  });

  test('states the shape and the two hard limits', () => {
    const block = renderCraftBlock({ ...DEFAULT_CRAFT, povInteriority: 'sometimes' });
    // The shape: its own italic paragraph, first person, present tense, 1-3 sentences.
    expect(block).toContain('italic paragraph');
    expect(block).toContain('first person');
    expect(block).toContain('one to three sentences');
    // The limits: never the reader's thoughts, never two in one reply.
    expect(block).toContain("Never the reader's thoughts");
    expect(block).toContain('Never a second');
  });
});

describe('renderCraftBlock — reply length is a ceiling', () => {
  // The rule that produced three-line replies while being obeyed: "under four paragraphs;
  // paragraphs that are dialogue do not count". A reply of three dialogue paragraphs plus
  // one narration paragraph was compliant, and read as clipped.
  test('no ceiling exempts dialogue', () => {
    for (const value of [1, 5, 9, 15, 'noLimit'] as const) {
      const block = renderCraftBlock({ ...DEFAULT_CRAFT, responseLength: value });
      expect(block).not.toContain('do not count');
      expect(block).not.toContain('dialogue paragraphs do not');
    }
  });

  test('a ceiling states a maximum, in total paragraphs', () => {
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, responseLength: 5 })).toContain(
      'At most 5 paragraphs in total, dialogue included',
    );
    expect(renderCraftBlock({ ...DEFAULT_CRAFT, responseLength: 1 })).toContain(
      'At most 1 paragraph in total',
    );
  });

  test('a ceiling permits fewer and forbids padding', () => {
    const block = renderCraftBlock({ ...DEFAULT_CRAFT, responseLength: 5 });
    expect(block).toContain('fewer is always fine');
    expect(block).toContain('Do not pad to reach the ceiling');
  });

  test('no variation rule rides with the ceiling', () => {
    // The old band forced the model to move within its range; a ceiling has no range to
    // move in, and counts vary naturally because beats do.
    const block = renderCraftBlock({ ...DEFAULT_CRAFT, responseLength: 5 });
    expect(block).not.toContain("Do not repeat the previous reply's paragraph count");
  });

  test('an off length adds no length line', () => {
    const block = renderCraftBlock({ ...DEFAULT_CRAFT, responseLength: 'off' });
    expect(block).not.toContain('craft_length');
  });
});
