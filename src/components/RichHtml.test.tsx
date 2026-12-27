import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  RichHtml,
  hasRichHtmlElement,
  parseRichHtml,
  sanitizeColor,
  sanitizeStyle,
  splitHtmlRegions,
} from './RichHtml';
import { Markdown } from './Markdown';

const renderRich = (html: string) => renderToStaticMarkup(<RichHtml html={html} />);
const renderMarkdown = (content: string) => renderToStaticMarkup(<Markdown content={content} />);

const FF_SAMPLE = `Prose with <span style="color:gold;">"Hi,"</span> she said.

<!-- GFX_START -->
<internal_states>
<details style="background:rgba(20,20,30,0.4);border-radius:6px;margin:2px 0;"><summary style="background:linear-gradient(90deg, #313244, #1e1e2e);padding:10px 12px;font-weight:bold;color:#cdd6f4;">🎬 INTERNAL STATES (Turn: 1)</summary>
<details><summary>🥰 BONDS</summary>
- <b style="color:#f9e2af;">Ada</b> ↔ <b>Ivan</b> | BOND: 5
</details>
<div style="display:flex;align-items:center;gap:12px;"><span style="width:80px;">BOND: 5</span><div style="flex-grow:1;height:14px;background:rgba(0,0,0,0.6);"><div style="width:50%;height:100%;background:linear-gradient(90deg,#a6e3a1,#74c7ec);"></div></div></div>
</details>
</internal_states>
<!-- GFX_END -->`;

describe('parseRichHtml', () => {
  test('parses nested allowlisted elements with style attributes', () => {
    const nodes = parseRichHtml(
      '<details style="border-radius:6px;"><summary style="color:#cdd6f4;">Head</summary><b>Ada</b></details>',
    );
    expect(nodes.length).toBe(1);
    const details = nodes[0];
    expect(details.type).toBe('element');
    if (details.type !== 'element') throw new Error('expected element');
    expect(details.tag).toBe('details');
    expect(details.style).toEqual({ borderRadius: '6px' });
    expect(details.children[0]).toMatchObject({ type: 'element', tag: 'summary' });
    expect(details.children[1]).toMatchObject({ type: 'element', tag: 'b' });
  });

  test('drops comments and dangerous tags with their contents, unwraps unknown tags', () => {
    const nodes = parseRichHtml(
      '<!-- GFX_START --><internal_states><script>alert(1)</script><iframe src="https://evil.example">bad</iframe><world_lore>text</world_lore></internal_states><!-- GFX_END -->',
    );
    expect(hasRichHtmlElement(nodes)).toBe(false);
    const flats = JSON.stringify(nodes);
    expect(flats).not.toContain('script');
    expect(flats).not.toContain('alert');
    expect(flats).not.toContain('iframe');
    expect(flats).not.toContain('evil.example');
    expect(flats).toContain('text');
  });

  test('auto-closes unclosed tags at the end, so a truncated reply still renders', () => {
    const nodes = parseRichHtml('<details><summary>Head</summary><div>body');
    expect(nodes[0]).toMatchObject({ type: 'element', tag: 'details' });
  });

  test('decodes basic entities in text', () => {
    const nodes = parseRichHtml('<span>Tom &amp; Jerry &lt;3</span>');
    expect(JSON.stringify(nodes)).toContain('Tom & Jerry <3');
  });

  test('sanitizes style: keeps FF properties, drops url()/expression()/javascript:/unknown', () => {
    expect(
      sanitizeStyle(
        'color:gold; background:linear-gradient(90deg, #313244, #1e1e2e); background-image:url(https://evil.example/x.png); width:expression(alert(1)); position:fixed; font-family:\'Brush Script MT\',cursive',
      ),
    ).toEqual({
      color: 'gold',
      background: 'linear-gradient(90deg, #313244, #1e1e2e)',
      fontFamily: "'Brush Script MT',cursive",
    });
    expect(sanitizeColor('gold')).toBe('gold');
    expect(sanitizeColor('#a6e3a1')).toBe('#a6e3a1');
    expect(sanitizeColor('url(https://evil.example)')).toBe('');
  });

  test('never renders event handlers', () => {
    // `onclick` is not an allowed attribute and must never reach the DOM.
    const html = renderRich('<span onclick="alert(1)" style="color:red;">x</span>');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('alert(1)');
    expect(html).toContain('color:red');
  });
});

describe('RichHtml rendering', () => {
  test('renders styled details/summary, bold, flex bars and gradients', () => {
    const html = renderRich(FF_SAMPLE.slice(FF_SAMPLE.indexOf('<!-- GFX_START -->')));
    expect(html).toContain('<details');
    expect(html).toContain('<summary');
    expect(html).toContain('INTERNAL STATES (Turn: 1)');
    expect(html).toContain('linear-gradient(90deg, #313244, #1e1e2e)');
    expect(html).toContain('<strong style="color:#f9e2af">Ada</strong>');
    expect(html).toContain('display:flex');
    expect(html).toContain('width:50%');
    expect(html).not.toContain('GFX_START');
    expect(html).not.toContain('internal_states');
  });

  test('defaults a missing summary to Details and omits open unless set', () => {
    const html = renderRich('<details><div>body</div></details>');
    expect(html).toContain('<summary>Details</summary>');
    expect(html).toContain('body');
    expect(html).not.toContain('open');
    expect(renderRich('<details open><div>x</div></details>')).toContain('open');
  });

  test('never renders remote images or links from raw HTML', () => {
    const html = renderRich(
      '<div><img src="https://evil.example/p.png"><a href="https://evil.example">link</a></div>',
    );
    expect(html).not.toContain('<img');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('<a ');
    expect(html).toContain('link');
  });

  test('drops a leading <br> and indentation in a details/list block, which was the gap under FF headers', () => {
    const html = renderRich(
      '<details><summary>S</summary>\n  \n  <ul style="margin:0;"><br>- one<br>- two\n  </ul></details>',
    );
    expect(html).toContain('<details><summary>S</summary><ul style="margin:0">- one<br/>- two');
    expect(html).not.toContain('<br/>- one');
    expect(html).not.toContain('</summary>\n');
  });

  test('drops a trailing <br> at the end of a block', () => {
    const html = renderRich('<details><summary>S</summary>line<br></details>');
    expect(html).toBe('<div><details><summary>S</summary>line</details></div>');
  });

  test('collapses a double <br> inside details to one break (FF Quests/Physics blank line)', () => {
    const html = renderRich(
      '<details><summary>QUESTS</summary>- <b>Main:</b> one<br>\n<br>- <b>Side:</b> two</details>',
    );
    expect(html).toContain('- <strong>Main:</strong> one<br/>- <strong>Side:</strong> two');
    expect(html).not.toContain('<br/><br/>');
  });

  test('collapses double breaks inside the div/ul wrappers the menu scripts generate', () => {
    // The real nesting: Quests is a <div>, Physics a <ul>, each holding
    // "<br>line<br>\n<br>line" — the breaks are grandchildren of <details>.
    const quests = renderRich(
      '<details><summary>Q</summary><div style="padding:8px 12px;"><br>- <b>Main:</b> one<br>\n<br>- <b>Side:</b> two</div></details>',
    );
    expect(quests).not.toContain('<br/><br/>');
    expect(quests).toContain('one<br/>- <strong>Side:</strong> two');

    const physics = renderRich(
      '<details><summary>P</summary><ul style="margin:0;"><br>- <b>Env:</b> rain<br>\n<br>- <b>Physics:</b> near</ul></details>',
    );
    expect(physics).not.toContain('<br/><br/>');
    expect(physics).toContain('rain<br/>- <strong>Physics:</strong> near');
  });

  test('drops breaks beside block siblings (the space above and below bond cards)', () => {
    const html = renderRich(
      '<ul style="margin:0;"><br><div style="padding:15px;">A</div><br><div style="padding:15px;">B</div><br></ul>',
    );
    expect(html).not.toContain('<br');
    expect(html).toContain('>A<');
    expect(html).toContain('>B<');
  });

  test('a hostile bond card gets the pink accent, and its list gets the lust inset', () => {
    const html = renderRich(
      '<ul style="margin:0;padding-left:15px;"><div style="padding:15px;margin-bottom:12px;"><div style="background:linear-gradient(90deg,#eba0ac,#f38ba8);">BOND: -3</div></div></ul>',
    );
    expect(html).toContain('border-left:4px solid #f38ba8');
    expect(html).toContain('padding:8px 12px');
  });

  test('renders the RPG Mode HUD as a collapsed-by-default details, dropping the LATEST pill', () => {
    const html = renderRich(
      '<div style="background:#11111b;padding:12px;">' +
        '<div><span>⚔️ Tactical Choices // RPG Mode</span><span>D&D SIM</span></div>' +
        '<div style="height:2px;"></div>' +
        '<div><b>Discuss</b> Ask why.</div>' +
        '<div><b>Bold</b> Offer to submit it.</div>' +
        '<div>LATEST</div>' +
        '</div>',
    );
    expect(html).toContain('<details');
    expect(html).not.toContain('<details open');
    expect(html).toContain('ff-rpg-summary');
    expect(html).toContain('Tactical Choices // RPG Mode');
    expect(html).toContain('Discuss');
    expect(html).toContain('Offer to submit it.');
    expect(html).not.toContain('LATEST');
  });

  test('the HUD header row alone does not become a nested details', () => {
    const html = renderRich(
      '<div><span>⚔️ Tactical Choices // RPG Mode</span><span>D&D SIM</span></div>',
    );
    expect(html).not.toContain('<details');
    expect(html).toContain('Tactical Choices // RPG Mode');
  });

  test('clamps relationship card spacing to the lust card scale', () => {
    const html = renderRich(
      '<div style="padding:15px;margin-bottom:12px;"><div style="text-align:center;font-size:1.1em;margin-bottom:12px;">A ⟷ B</div><div style="display:flex;flex-direction:column;gap:12px;"><div style="background:linear-gradient(90deg,#94e2d5,#a6e3a1);">BOND: 2</div></div></div>',
    );
    // Lust card: padding 12px 14px, margin-bottom 10px, header margin 8px, thick
    // accent left edge, left-aligned 1em name row.
    expect(html).toContain('padding:12px 14px');
    expect(html).toContain('margin-bottom:10px');
    expect(html).toContain('border-left:4px solid #94e2d5');
    expect(html).toContain('text-align:left');
    expect(html).toContain('font-size:1em');
    expect(html).toContain('margin-bottom:8px');
    expect(html).toContain('gap:8px');
    expect(html).not.toContain('15px');
  });

  test('keeps whitespace between inline elements and inner line breaks', () => {
    const html = renderRich('<div><b>A</b> <b>B</b><br><b>C</b></div>');
    expect(html).toBe(
      '<div><div><strong>A</strong> <strong>B</strong><br/><strong>C</strong></div></div>',
    );
  });
});

describe('splitHtmlRegions', () => {
  test('splits prose, GFX region and trailing prose', () => {
    const regions = splitHtmlRegions(FF_SAMPLE);
    expect(regions.map((region) => region.kind)).toEqual(['markdown', 'html']);
    expect(regions[0].text).toContain('Prose with');
    expect(regions[1].text.startsWith('<!-- GFX_START -->')).toBe(true);
    expect(regions[1].text.endsWith('<!-- GFX_END -->')).toBe(true);
  });

  test('keeps trailing prose after a GFX region as markdown', () => {
    const regions = splitHtmlRegions('A\n\n<!-- GFX_START --><div>x</div><!-- GFX_END -->\n\nB');
    expect(regions.map((region) => region.kind)).toEqual(['markdown', 'html', 'markdown']);
    expect(regions[2].text.trim()).toBe('B');
  });

  test('balances nested styled details and leaves trailing prose as markdown', () => {
    const regions = splitHtmlRegions(
      '<details style="color:red;"><details style="color:blue;">x</details>y</details>tail',
    );
    expect(regions.map((region) => region.kind)).toEqual(['html', 'markdown']);
    expect(regions[0].text).toBe(
      '<details style="color:red;"><details style="color:blue;">x</details>y</details>',
    );
    expect(regions[1].text).toBe('tail');
  });

  test('runs an unclosed styled details region to the end', () => {
    const regions = splitHtmlRegions('<details style="color:red;"><details>x</details>y');
    expect(regions.length).toBe(1);
    expect(regions[0].kind).toBe('html');
    expect(regions[0].text).toBe('<details style="color:red;"><details>x</details>y');
  });

  test('bare details stay markdown, so the original Tessera details styling still applies', () => {
    const regions = splitHtmlRegions('<details>\n<summary>Date</summary>\nBody\n</details>');
    expect(regions.map((region) => region.kind)).toEqual(['markdown']);
  });

  test('a bare <internal_states> region runs to its close tag', () => {
    const regions = splitHtmlRegions('before <internal_states><details>x</details></internal_states> after');
    expect(regions.map((region) => region.kind)).toEqual(['markdown', 'html', 'markdown']);
    expect(regions[1].text).toBe('<internal_states><details>x</details></internal_states>');
  });

  test('plain markdown is one markdown region', () => {
    expect(splitHtmlRegions('Just **prose** and `code`')).toEqual([
      { kind: 'markdown', text: 'Just **prose** and `code`' },
    ]);
  });
});

describe('Markdown with FF display output', () => {
  test('renders colored dialogue inline and the Internal States HTML as details, not raw tags', () => {
    const html = renderMarkdown(FF_SAMPLE);
    expect(html).toContain('<details');
    expect(html).toContain('INTERNAL STATES (Turn: 1)');
    expect(html).toContain('color:gold');
    expect(html).not.toContain('&lt;details');
    expect(html).not.toContain('&lt;span');
    expect(html).not.toContain('GFX_START');
  });

  test('prose stays markdown around the HTML block', () => {
    const html = renderMarkdown('*She nods.* <span style="color:pink;">"Fine."</span>\n\n<details style="color:red;"><summary>S</summary><b>Body</b></details>');
    expect(html).toContain('<em class="md-em">She nods.</em>');
    expect(html).toContain('<span style="color:pink">&quot;Fine.&quot;</span>');
    expect(html).toContain('<strong>Body</strong>');
  });
});
