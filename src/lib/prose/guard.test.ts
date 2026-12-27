import { describe, expect, test } from 'bun:test';
import {
  detectViolations,
  dialogueDiff,
  dialogueShare,
  firstSentence,
  fragmentShare,
  learnFromEdit,
  openerShape,
  openerShapeLines,
  preservesDialogue,
  recentPhrases,
  splitDialogue,
  stripMachineBlocks,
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

  test('flags narration collapsed into fragments past the ceiling', () => {
    const reply = [
      'Hand over hers.',
      'Watching her blush.',
      'The room was quiet for a long moment while neither of them spoke at all.',
      'Rain kept ticking against the window behind her through the whole quiet.',
      'Still nothing.',
      'He waited by the door with his coat still on and his hat in his hands.',
      'No reply.',
      'The kettle clicked off in the kitchen and nobody moved to make tea.',
      'Just silence.',
      'She pulled the blanket higher around her shoulders and stared at the wall.',
    ].join(' ');
    const found = detectViolations(reply, { fragmentMax: 0.35 });
    const fragments = found.find((entry) => entry.kind === 'fragments');
    expect(fragments?.detail).toBe('5 of 10 narration sentences are fragments (≤3 words)');
    expect(fragmentShare(reply)).toBe(0.5);
    // No ceiling (the percussive rhythm) means the same reply is clean of this kind.
    expect(
      detectViolations(reply, { fragmentMax: null }).some((entry) => entry.kind === 'fragments'),
    ).toBe(false);
  });

  test('does not judge fragments below the minimum sentence count, and never counts dialogue', () => {
    expect(detectViolations('Hand over hers. Watching her blush. Still nothing.', {
      fragmentMax: 0.1,
    }).some((entry) => entry.kind === 'fragments')).toBe(false);
    expect(fragmentShare('One. Two.')).toBeNull();

    // Five long narration sentences and a string of clipped spoken lines: the clips
    // are speech rhythm, masked out of the narration before sentences are counted.
    const reply = [
      'The room was quiet for a long moment while neither of them spoke at all.',
      '"No."',
      'Rain kept ticking against the window behind her through the whole quiet.',
      '"Still no."',
      'He waited by the door with his coat still on and his hat in his hands.',
      '"Nothing."',
      'The kettle clicked off in the kitchen and nobody moved to make tea.',
      '"Fine."',
      'She pulled the blanket higher around her shoulders and stared at the wall.',
    ].join(' ');
    expect(fragmentShare(reply)).toBeNull();
    expect(detectViolations(reply, { fragmentMax: 0.1 }).some((e) => e.kind === 'fragments')).toBe(
      false,
    );
  });

  test('flags manufactured contrasts in narration, not in dialogue or ordinary corrections', () => {
    expect(
      detectViolations('This was not a threat but a promise, typed out and left behind.').some(
        (entry) => entry.kind === 'contrastFoil',
      ),
    ).toBe(true);
    expect(
      detectViolations("His voice wasn't flat, it was final, and he left it there.").some(
        (entry) => entry.kind === 'contrastFoil',
      ),
    ).toBe(true);
    expect(
      detectViolations('"This is not a threat but a promise." She sits down slowly.').some(
        (entry) => entry.kind === 'contrastFoil',
      ),
    ).toBe(false);
    expect(detectViolations('She wanted tea, not coffee, and poured both anyway.').some(
      (entry) => entry.kind === 'contrastFoil',
    )).toBe(false);
  });

  test('flags delivery reports in narration only', () => {
    expect(
      detectViolations('The words came out flat and final before she could stop them.').some(
        (entry) => entry.kind === 'deliveryReport',
      ),
    ).toBe(true);
    expect(
      detectViolations('She came out of the kitchen carrying two mugs.').some(
        (entry) => entry.kind === 'deliveryReport',
      ),
    ).toBe(false);
    expect(
      detectViolations('"The words came out flat." She shrugs and looks away.').some(
        (entry) => entry.kind === 'deliveryReport',
      ),
    ).toBe(false);
  });

  test('flags scaffold comparisons, not plain descriptions of a person', () => {
    expect(
      detectViolations('She watched him with the patience of someone who has waited years.').some(
        (entry) => entry.kind === 'scaffold',
      ),
    ).toBe(true);
    expect(
      detectViolations('She told the story of someone who had left town years ago.').some(
        (entry) => entry.kind === 'scaffold',
      ),
    ).toBe(false);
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

  test('does not count phone-message lines as dialogue', () => {
    // Phone texts are transcript format on their own lines, not speech the
    // frequency setting governs — neither share nor line count may see them.
    const reply = `She stares at the phone.\n\n**syd**: ${'wait for me outside the gate '.repeat(24).trim()}`;
    expect(dialogueShare(reply)).toBeNull();
    const found = detectViolations(reply, { dialogueMax: 0.15, dialogueLinesMax: 1 });
    expect(found.some((entry) => entry.kind === 'dialogueShare')).toBe(false);
    expect(found.some((entry) => entry.kind === 'dialogueLines')).toBe(false);
    expect(splitDialogue(reply).speech).toEqual([]);
    expect(splitDialogue(reply).dialogue).toHaveLength(1);
  });
});

describe('dialogueLines', () => {
  test('flags a whole reply over its spoken-line ceiling', () => {
    const reply = 'She shrugs. "Fine." The rain ticks. "We leave." She turns away.';
    const found = detectViolations(reply, { dialogueLinesMax: 1 }).find(
      (entry) => entry.kind === 'dialogueLines',
    );
    expect(found?.detail).toBe('2 spoken lines in one reply against a ceiling of 1');
    expect(
      detectViolations(reply, { dialogueLinesMax: 2 }).some(
        (entry) => entry.kind === 'dialogueLines',
      ),
    ).toBe(false);
  });

  test('accepts a reply at the ceiling', () => {
    const reply = 'She shrugs. "Fine." The rain ticks against the window.';
    expect(
      detectViolations(reply, { dialogueLinesMax: 1 }).some(
        (entry) => entry.kind === 'dialogueLines',
      ),
    ).toBe(false);
  });
});

describe('openerShape', () => {
  test('classifies the shapes worth naming', () => {
    expect(openerShape('The cushion stays pressed over his face.')).toBe('the-noun');
    expect(openerShape('"...Okay." She waits.')).toBe('ellipsis-dialogue');
    expect(openerShape('"\u2026Okay." She waits.')).toBe('ellipsis-dialogue');
    expect(openerShape('"Fine." She leaves.')).toBe('dialogue');
    expect(openerShape('She sets the mug down.')).toBe('other');
    expect(openerShape('**syd**: wait for me')).toBe('dialogue');
  });

  test('flags a "The …" opener when recent replies keep opening that way', () => {
    const previous = [
      'The cushion stays put. "Fine."',
      'The tap squeaks off. "Fine."',
      'The chopsticks point down. "Fine."',
      'The kettle ticks on. "Fine."',
      'She stacks the bowls. "Fine."',
      '"Fine." She shrugs.',
      'Outside, rain. "Fine."',
      'Her hands shake. "Fine."',
    ];
    const reply = 'The glass sweats in her hand. "Fine." She waits.';
    const found = detectViolations(reply, { shapeHistory: previous }).find(
      (entry) => entry.kind === 'openerShape',
    );
    expect(found?.detail).toBe('opens with "The …" like 4 of the last 8 replies');
  });

  test('does not flag an occasional "The …" opener', () => {
    const previous = [
      'The cushion stays put. "Fine."',
      'She stacks the bowls. "Fine."',
      '"Fine." She shrugs.',
      'Outside, rain. "Fine."',
    ];
    const reply = 'The glass sweats in her hand. "Fine." She waits.';
    expect(
      detectViolations(reply, { shapeHistory: previous }).some(
        (entry) => entry.kind === 'openerShape',
      ),
    ).toBe(false);
    // And with no history at all there is nothing to judge against.
    expect(detectViolations(reply).some((entry) => entry.kind === 'openerShape')).toBe(false);
  });

  test('flags a reply whose paragraphs keep opening with "The …"', () => {
    const reply = [
      'The room smells of rain.',
      'The window ticks as it cools.',
      'She waits by the door.',
      'The kettle has gone quiet.',
    ].join('\n\n');
    const found = detectViolations(reply).find((entry) => entry.kind === 'openerShape');
    expect(found?.detail).toBe('opens 3 of 4 paragraphs with "The …"');
  });

  test('flags ellipsis-led speech, by dominance and within the reply', () => {
    const within = 'She shrugs. "...Fine, we leave." The rain ticks. "...Now, please." She turns.';
    expect(
      detectViolations(within).find((entry) => entry.kind === 'dialogueOpener')?.detail,
    ).toBe('2 spoken lines open with an ellipsis');

    const previous = [
      '"...Okay." She waits.',
      '"\u2026Fine." He shrugs.',
      'She stacks bowls.',
      'Outside, rain falls.',
    ];
    const reply = '"...Right." She looks up.';
    expect(
      detectViolations(reply, { shapeHistory: previous }).find(
        (entry) => entry.kind === 'dialogueOpener',
      )?.detail,
    ).toBe('opens speech with an ellipsis, like 2 of the last 4 replies');
  });

  test('phone-text ellipsis lines are not speech openings', () => {
    const reply = 'She stares at the phone.\n\n**syd**: ...wait for me\n**syd**: ...please hurry';
    expect(
      detectViolations(reply).some((entry) => entry.kind === 'dialogueOpener'),
    ).toBe(false);
  });

  test('shape lines name a dominant habit for the narrator tail', () => {
    const previous = [
      'The cushion stays put.',
      'The tap squeaks off.',
      'The chopsticks point down.',
      '"...Okay."',
    ];
    const lines = openerShapeLines(previous);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('3 of the last 4 replies opened with "The …"');
    expect(openerShapeLines(previous.slice(0, 2))).toEqual([]);
  });

  test('an FF header is not the opening shape; the first sentence after it is', () => {
    const header = '[ 🕰️ Time 7:01 PM | 🗓️ Day #1 - Wednesday, February 19, 2025 AD ]';
    const previous = [
      `${header}\nThe cushion stays put.`,
      `${header}\nThe tap squeaks off.`,
      `${header}\nThe chopsticks point down.`,
      `${header}\nShe sets the mug down.`,
    ];
    const lines = openerShapeLines(previous);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('3 of the last 4 replies opened with "The …"');
    expect(openerShape(previous[0])).toBe('the-noun');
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

  test('accepts glyph noise the repair model cannot help emitting', () => {
    // A small model normalizes punctuation spellings while rewriting narration;
    // rejecting the whole repair for that is what made the gate fire constantly.
    expect(preservesDialogue('"...Wait for me."', '"\u2026Wait for me."')).toBe(true);
    expect(preservesDialogue('"Wait . . . for me."', '"Wait … for me."')).toBe(true);
    expect(preservesDialogue('"Don\u2019t go."', '"Don\'t go."')).toBe(true);
    expect(preservesDialogue('"Hold on--please."', '"Hold on\u2014please."')).toBe(true);
  });

  test('still rejects changed words, case, and order', () => {
    expect(preservesDialogue('"Wait for me."', '"Wait for her."')).toBe(false);
    expect(preservesDialogue('"wait for me."', '"Wait for me."')).toBe(false);
    expect(preservesDialogue('"One." "Two."', '"Two." "One."')).toBe(false);
  });

  test('accepts mechanical punctuation reflowing around the line', () => {
    // The live case: the model turns "Absolutely not," into "Absolutely not."
    // while restructuring narration, and the whole repair died for a comma.
    expect(preservesDialogue('"Absolutely not,"', '"Absolutely not."')).toBe(true);
    expect(preservesDialogue('"Wait, no."', '"Wait: no"')).toBe(true);
    expect(preservesDialogue('"the\u2014 the details"', '"the \u2014 the details"')).toBe(true);
    expect(preservesDialogue('"Hold on - please."', '"Hold on\u2014please."')).toBe(true);
  });

  test('still rejects tone-mark changes', () => {
    expect(preservesDialogue('"Are you coming?"', '"Are you coming."')).toBe(false);
    expect(preservesDialogue('"Stop!"', '"Stop."')).toBe(false);
    expect(preservesDialogue('"Really?"', '"Really!"')).toBe(false);
  });

  test('dialogueDiff names the first change, or null when preserved', () => {
    expect(dialogueDiff('"Same here."', '"Same here."')).toBeNull();
    expect(dialogueDiff('"One." "Two."', '"One."')).toBe('(2 lines → 1)');
    expect(dialogueDiff('"You asked."', '"You told."')).toBe('("You asked." → "You told.")');
  });
});

describe('recentPhrases', () => {
  test('keeps the opening shapes, dialogue openings included', () => {
    // A habit of opening speech with an ellipsis is invisible if the list
    // only ever shows narration sentences.
    expect(
      recentPhrases([
        'She sets the mug down. Then she leaves.',
        '"Fine." She leaves.',
        'He waits by the door. The kettle ticks.',
      ]),
    ).toEqual(['She sets the mug down.', '"Fine."', 'He waits by the door.']);
  });

  test('skips the FF Time and Place header and the machine block', () => {
    const header = '[ 🕰️ Time 7:01 PM | 🗓️ Day #1 - Wednesday, February 19, 2025 AD ]';
    const block = '<!-- GFX_START --><internal_states>- <b>BOND</b></internal_states><!-- GFX_END -->';
    expect(
      recentPhrases([`${header}\nShe sets the mug down. Then she leaves.\n\n${block}`]),
    ).toEqual(['She sets the mug down.']);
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

describe('stripMachineBlocks', () => {
  const block = [
    '<!-- GFX_START -->',
    '<internal_states>',
    '<details><summary>🎬 INTERNAL STATES</summary>',
    '- <b>Ada</b> | BOND: 5<br>',
    '- <b>Bob</b> | BOND: 2<br>',
    '</details>',
    '</internal_states>',
    '<!-- GFX_END -->',
  ].join('\n');

  test('removes FF Internal States and GFX blocks but keeps prose', () => {
    expect(stripMachineBlocks(`She sets the cup down.\n\n${block}`)).toBe(
      'She sets the cup down.\n\n',
    );
  });

  test('a machine block never counts as fragments or repeated lines', () => {
    const prose = 'She sets the cup down on the counter and waits for him to answer.';
    // Without stripping, the four short lines in the block plus the prose sentence
    // would make 4 of 5 narration "sentences" fragments (0.8 > 0.2).
    expect(detectViolations(`${prose}\n\n${block}`, { fragmentMax: 0.2 })).toEqual([]);
  });

  test('strips an unterminated block to the end of the reply', () => {
    expect(stripMachineBlocks('Prose.\n<internal_states>\n<details>cut off')).toBe(
      'Prose.\n',
    );
  });
});
