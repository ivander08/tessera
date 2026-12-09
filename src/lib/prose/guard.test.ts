import { describe, expect, test } from 'bun:test';
import {
  detectViolations,
  dialogueShare,
  firstSentence,
  learnFromEdit,
  preservesDialogue,
  recentPhrases,
  splitDialogue,
} from './guard';

describe('splitDialogue', () => {
  test('separates narration, speech and a phone message', () => {
    const reply = 'She frowns. "You asked."\n\n**syd**: i am not answering that';
    const { narration, dialogue } = splitDialogue(reply);
    expect(dialogue).toEqual(['You asked.', 'i am not answering that']);
    expect(narration).not.toContain('You asked');
    expect(narration).not.toContain('not answering');
    expect(narration).toContain('She frowns.');
  });

  test('does not split on an apostrophe or an unclosed quote', () => {
    const { dialogue } = splitDialogue(`She doesn't move. "Then the door opened.`);
    expect(dialogue).toEqual([]);
  });
});

describe('firstSentence', () => {
  test('stops at the first sentence boundary', () => {
    expect(firstSentence('She sets the mug down. Then she leaves.')).toBe('She sets the mug down.');
  });

  test('returns empty for a dialogue or thought opening', () => {
    expect(firstSentence('"Fine." She leaves.')).toBe('');
    expect(firstSentence('*He is not answering.* She waits.')).toBe('');
  });
});

describe('detectViolations', () => {
  test('flags a stocked beat in narration', () => {
    const found = detectViolations('Her jaw works. "Okay."');
    expect(found.map((entry) => entry.kind)).toContain('banned');
  });

  test('does not flag the same phrase inside dialogue', () => {
    const found = detectViolations('She shrugs. "My jaw works just fine."');
    expect(found.map((entry) => entry.kind)).not.toContain('banned');
  });

  test('flags an opening that repeats the previous reply as a 4-gram', () => {
    const previous = 'Her hips slam down, ass hitting his thighs. The wings creak.';
    const reply = 'Her hips slam down, ass hitting his thighs again.';
    const found = detectViolations(reply, { previous: [previous] });
    expect(found.some((entry) => entry.kind === 'opening')).toBe(true);
  });

  test('does not flag a fresh opening', () => {
    const previous = 'Her hips slam down, ass hitting his thighs. The wings creak.';
    const reply = 'The mattress has given up pretending. She does not slow down.';
    const found = detectViolations(reply, { previous: [previous] });
    expect(found.some((entry) => entry.kind === 'opening')).toBe(false);
  });

  test('flags a repeated phrase in the body, not only the opening', () => {
    const previous =
      'She sets the mug down. The rain keeps up against the window. The kettle ticks as it cools.';
    const reply =
      'The room is quiet. The rain keeps up against the window. She waits for an answer.';
    const found = detectViolations(reply, { previous: [previous] });
    expect(found.some((entry) => entry.kind === 'repetition')).toBe(true);
  });

  test('does not flag a four-word phrase made only of function words', () => {
    const previous = 'It was in the dark.';
    const reply = 'She waits. It was in the dark.';
    const found = detectViolations(reply, { previous: [previous] });
    expect(found.some((entry) => entry.kind === 'repetition')).toBe(false);
  });

  test('flags three ands in one narration sentence, not in dialogue', () => {
    const narration = detectViolations(
      'She crosses the room and locks the door and sets the mug down and turns around.',
    );
    expect(narration.some((entry) => entry.kind === 'andChain')).toBe(true);
    const dialogue = detectViolations(
      'She shrugs. "I came in and locked the door and set the mug down and turned around."',
    );
    expect(dialogue.some((entry) => entry.kind === 'andChain')).toBe(false);
  });

  test('flags a reply over its paragraph ceiling', () => {
    const reply = Array.from({ length: 8 }, (_, index) => `Paragraph ${index}.`).join('\n\n');
    expect(detectViolations(reply, { maxParagraphs: 6 }).some((e) => e.kind === 'length')).toBe(
      true,
    );
    expect(detectViolations(reply, { maxParagraphs: 9 }).some((e) => e.kind === 'length')).toBe(
      false,
    );
  });

  test('a phone-message block does not count against the paragraph ceiling', () => {
    // The measured failure: [narration, syd block, narration, syd block] on a ceiling of
    // 2 was flagged, and every repair of it either corrupted the block or was rejected.
    const reply = [
      'She stares at the phone.',
      '**syd**: wait\n**syd**: WHAT',
      'She types anyway.',
      '**syd**: no. no no no',
    ].join('\n\n');
    expect(detectViolations(reply, { maxParagraphs: 2 }).some((e) => e.kind === 'length')).toBe(
      false,
    );
    // Prose paragraphs still count: three of them against a ceiling of 2 is over.
    const proseHeavy = ['One.', 'Two.', 'Three.', '**syd**: a text'].join('\n\n');
    const found = detectViolations(proseHeavy, { maxParagraphs: 2 }).find(
      (e) => e.kind === 'length',
    );
    expect(found?.detail).toBe('3 paragraphs against a ceiling of 2');
  });
});

describe('dialogueShare', () => {
  const speech = '"We should leave before the tide turns and the road floods behind us." ';

  test('flags a reply over its dialogue ceiling', () => {
    // 156 spoken words against 3 narrated ones: 98% dialogue.
    const reply = `She looks up.\n\n${speech.repeat(12).trim()}`;
    const found = detectViolations(reply, { dialogueMax: 0.15 }).find(
      (entry) => entry.kind === 'dialogueShare',
    );
    expect(found?.detail).toBe('98% dialogue against a ceiling of 15%');
    expect(
      detectViolations(reply, { dialogueMax: 0.99 }).some(
        (entry) => entry.kind === 'dialogueShare',
      ),
    ).toBe(false);
  });

  test('accepts a narration-led reply under the ceiling', () => {
    const narration = 'She watches the rain run down the window while the kettle ticks. ';
    const reply = `${narration.repeat(11).trim()} "We should leave soon."`;
    expect(dialogueShare(reply)).not.toBeNull();
    expect(
      detectViolations(reply, { dialogueMax: 0.15 }).some(
        (entry) => entry.kind === 'dialogueShare',
      ),
    ).toBe(false);
  });

  test('exempts a short reply no matter how talky', () => {
    const reply = '"Fine, we leave now." She nods.';
    expect(dialogueShare(reply)).toBeNull();
    expect(
      detectViolations(reply, { dialogueMax: 0.15 }).some(
        (entry) => entry.kind === 'dialogueShare',
      ),
    ).toBe(false);
  });

  test('counts phone-message lines as dialogue', () => {
    const reply = `She stares at the phone.\n\n**syd**: ${'wait for me outside the gate '.repeat(24).trim()}`;
    expect(
      detectViolations(reply, { dialogueMax: 0.15 }).some(
        (entry) => entry.kind === 'dialogueShare',
      ),
    ).toBe(true);
  });
});

describe('preservesDialogue', () => {
  test('accepts a repair that leaves the lines intact', () => {
    const before = 'Her jaw works. "You asked." She waits. "Say it."';
    const after = 'She does not move. "You asked." The room is quiet. "Say it."';
    expect(preservesDialogue(before, after)).toBe(true);
  });

  test('rejects a paraphrased line', () => {
    const before = 'She waits. "You asked for this."';
    const after = 'She waits. "You wanted this."';
    expect(preservesDialogue(before, after)).toBe(false);
  });

  test('rejects a merged line', () => {
    const before = '"You asked." "Say it."';
    const after = '"You asked. Say it."';
    expect(preservesDialogue(before, after)).toBe(false);
  });
});

describe('recentPhrases', () => {
  test('keeps the opening shapes and skips dialogue openings', () => {
    expect(
      recentPhrases([
        'She sets the mug down. Then she leaves.',
        '"Fine." She leaves.',
        'He waits by the door. The kettle ticks.',
      ]),
    ).toEqual(['She sets the mug down.', 'He waits by the door.']);
  });
});

describe('learnFromEdit', () => {
  test('learns a repeated phrase that the edit removed', () => {
    const before =
      'Her hips slam down on the mattress. Later, her hips slam down again.';
    const after = 'Her hips find the mattress. Later, she slows.';
    expect(learnFromEdit(before, after)).toContain('her hips slam down');
  });

  test('learns a stocked beat the edit removed', () => {
    const before = 'Her jaw works. "Okay."';
    const after = 'She looks at the door. "Okay."';
    expect(learnFromEdit(before, after)).toContain('jaw works');
  });

  test('does not learn a one-off story detail', () => {
    const before = 'The fishing line holds the cracked hinge together.';
    const after = 'The hinge holds.';
    expect(learnFromEdit(before, after)).toEqual([]);
  });
});
