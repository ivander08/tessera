import { Fragment, type CSSProperties, type ReactNode } from 'react';

/**
 * A tiny, safe HTML-subset renderer for roleplay display output.
 *
 * Freaky Frankenstein's regex suite rewrites the model's markup into styled HTML:
 * `<details style="…"><summary style="…">…</summary>`, `<div style="…">` relationship
 * bars, `<span style="color:gold;">` dialogue, `<b style="…">`, `<font color="#…">`, and
 * so on. Passing that through `dangerouslySetInnerHTML` would turn every model reply into
 * an injection vector, and showing it literally turns the Internal States block into a
 * wall of tags.
 *
 * So the markup is parsed into a small tree and rendered as React elements:
 *  - only an allowlist of formatting tags is rendered;
 *  - unknown tags are transparent (their children render) except dangerous ones, which
 *    are dropped together with their contents;
 *  - only `style`, `open` and `color` attributes survive, and style declarations are
 *    filtered through a property allowlist and a value blocklist (`url(`, `expression(`,
 *    `javascript:`, `@import`, `behavior`, `binding`);
 *  - no `href`, `src`, event handlers or raw HTML ever reach the DOM.
 */

export interface RichHtmlNodeText {
  type: 'text';
  text: string;
}

export interface RichHtmlNodeElement {
  type: 'element';
  tag: string;
  style: CSSProperties;
  open: boolean;
  children: RichHtmlNode[];
}

export type RichHtmlNode = RichHtmlNodeText | RichHtmlNodeElement;

/** Tags rendered as React elements. */
const ALLOWED_TAGS: Record<string, true> = {
  details: true,
  summary: true,
  div: true,
  span: true,
  b: true,
  strong: true,
  i: true,
  em: true,
  u: true,
  s: true,
  del: true,
  br: true,
  hr: true,
  p: true,
  ul: true,
  ol: true,
  li: true,
  small: true,
  mark: true,
  code: true,
  pre: true,
  blockquote: true,
  font: true,
  sub: true,
  sup: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  table: true,
  thead: true,
  tbody: true,
  tfoot: true,
  tr: true,
  td: true,
  th: true,
};

/** Tags dropped together with everything inside them. */
const DROPPED_TAGS: Record<string, true> = {
  script: true,
  style: true,
  iframe: true,
  frame: true,
  frameset: true,
  object: true,
  embed: true,
  applet: true,
  svg: true,
  math: true,
  template: true,
  noscript: true,
  form: true,
  input: true,
  button: true,
  textarea: true,
  select: true,
  option: true,
  optgroup: true,
  link: true,
  meta: true,
  base: true,
  video: true,
  audio: true,
  source: true,
  track: true,
  canvas: true,
  img: true,
  picture: true,
  map: true,
  area: true,
};

const VOID_TAGS: Record<string, true> = {
  br: true,
  hr: true,
  img: true,
  input: true,
  link: true,
  meta: true,
  base: true,
  source: true,
  track: true,
  area: true,
  embed: true,
  param: true,
  col: true,
  wbr: true,
};

/** Tags whose HTML tokenizer semantics keep content until the matching close tag. */
const RAWTEXT_TAGS: Record<string, true> = { script: true, style: true, textarea: true };

/**
 * CSS properties allowed through. Covers every property FF 5.6's display scripts emit
 * (align-items, background, border*, border-radius, box-shadow, color, cursor, display,
 * flex-direction, flex-grow, font-size, font-style, font-weight, gap, height,
 * letter-spacing, list-style, margin*, opacity, padding*, text-align, text-shadow,
 * text-transform, user-select, width) plus the properties model-written GFX blocks use.
 */
const STYLE_PROPERTIES: Record<string, true> = {
  color: true,
  background: true,
  'background-color': true,
  'background-image': true,
  'background-position': true,
  'background-size': true,
  'background-repeat': true,
  border: true,
  'border-top': true,
  'border-right': true,
  'border-bottom': true,
  'border-left': true,
  'border-color': true,
  'border-top-color': true,
  'border-right-color': true,
  'border-bottom-color': true,
  'border-left-color': true,
  'border-style': true,
  'border-width': true,
  'border-top-width': true,
  'border-right-width': true,
  'border-bottom-width': true,
  'border-left-width': true,
  'border-radius': true,
  'border-top-left-radius': true,
  'border-top-right-radius': true,
  'border-bottom-left-radius': true,
  'border-bottom-right-radius': true,
  padding: true,
  'padding-top': true,
  'padding-right': true,
  'padding-bottom': true,
  'padding-left': true,
  margin: true,
  'margin-top': true,
  'margin-right': true,
  'margin-bottom': true,
  'margin-left': true,
  font: true,
  'font-family': true,
  'font-size': true,
  'font-weight': true,
  'font-style': true,
  'font-variant': true,
  'line-height': true,
  'letter-spacing': true,
  'text-align': true,
  'text-decoration': true,
  'text-indent': true,
  'text-shadow': true,
  'text-transform': true,
  'text-overflow': true,
  'white-space': true,
  'word-break': true,
  'overflow-wrap': true,
  'word-wrap': true,
  'box-shadow': true,
  opacity: true,
  display: true,
  width: true,
  'min-width': true,
  'max-width': true,
  height: true,
  'min-height': true,
  'max-height': true,
  gap: true,
  'row-gap': true,
  'column-gap': true,
  'align-items': true,
  'align-content': true,
  'align-self': true,
  'justify-content': true,
  'justify-items': true,
  flex: true,
  'flex-direction': true,
  'flex-wrap': true,
  'flex-grow': true,
  'flex-shrink': true,
  'flex-basis': true,
  order: true,
  cursor: true,
  'user-select': true,
  overflow: true,
  'overflow-x': true,
  'overflow-y': true,
  'vertical-align': true,
  'list-style': true,
  'list-style-type': true,
  outline: true,
  'outline-color': true,
  'outline-style': true,
  'outline-width': true,
  'outline-offset': true,
  'word-spacing': true,
  direction: true,
  quotes: true,
  'text-decoration-color': true,
  'text-decoration-line': true,
  'text-decoration-style': true,
};

const UNSAFE_CSS =
  /url\s*\(|expression\s*\(|javascript\s*:|\@import|behavior\s*:|-moz-binding|binding\s*:/i;

const MAX_STYLE_LENGTH = 4000;
const MAX_STYLE_VALUE = 300;

/** Reads `name="value"`, `name='value'`, `name=value` and boolean attributes. */
export function parseHtmlAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

/** Splits a style attribute on semicolons that are not inside quotes or parentheses. */
function splitDeclarations(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) {
      out.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  out.push(raw.slice(start));
  return out;
}

/** Turns an inline style attribute into a safe React style object. */
export function sanitizeStyle(raw: string): CSSProperties {
  const style: Record<string, string> = {};
  if (raw.length === 0) return style as CSSProperties;
  const source = raw.length > MAX_STYLE_LENGTH ? raw.slice(0, MAX_STYLE_LENGTH) : raw;
  for (const declaration of splitDeclarations(source)) {
    const colon = declaration.indexOf(':');
    if (colon <= 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    if (STYLE_PROPERTIES[property] !== true) continue;
    let value = declaration.slice(colon + 1).trim();
    if (value.length === 0 || value.length > MAX_STYLE_VALUE) continue;
    if (UNSAFE_CSS.test(value)) continue;
    value = value.replace(/!\s*important/gi, '').trim();
    if (value.length === 0) continue;
    const key = property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    style[key] = value;
  }
  return style as CSSProperties;
}

export function sanitizeColor(value: string): string {
  const color = value.trim();
  if (color.length === 0 || color.length > 64) return '';
  if (UNSAFE_CSS.test(color)) return '';
  return /^(#[0-9a-f]{3,8}|[a-z]+|rgba?\([^)]*\)|hsla?\([^)]*\))$/i.test(color)
    ? color
    : '';
}

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
    (whole, code: string) => {
      const lower = code.toLowerCase();
      if (lower === 'amp') return '&';
      if (lower === 'lt') return '<';
      if (lower === 'gt') return '>';
      if (lower === 'quot') return '"';
      if (lower === 'apos') return "'";
      if (lower === 'nbsp') return '\u00a0';
      const point = lower.startsWith('#x')
        ? parseInt(lower.slice(2), 16)
        : parseInt(lower.slice(1), 10);
      if (!Number.isFinite(point) || point <= 0 || point > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(point);
      } catch {
        return whole;
      }
    },
  );
}

/** The index of the `>` closing a tag starting at `start`, respecting quoted attributes. */
function findTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/** Skips the contents of a dropped element, honouring nesting of the same tag. */
function skipElement(html: string, start: number, tag: string): number {
  const pattern = new RegExp(`<\\s*(/?)\\s*${tag}\\b[^>]*>`, 'gi');
  pattern.lastIndex = start;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const closing = match[1] === '/';
    const selfClosing = /\/\s*>$/.test(match[0]);
    if (closing) {
      depth -= 1;
      if (depth === 0) return pattern.lastIndex;
    } else if (!selfClosing) {
      depth += 1;
    }
  }
  return html.length;
}

interface Frame {
  tag: string | null;
  style: CSSProperties;
  open: boolean;
  children: RichHtmlNode[];
}

/**
 * Parses a fragment into a tree of allowlisted elements and text.
 *
 * Unknown tags are transparent (their children render in place); dangerous tags are
 * dropped with their contents; comments, doctypes and processing instructions are dropped.
 * Unclosed tags are auto-closed at the end, so a truncated model reply still renders.
 */
export function parseRichHtml(html: string): RichHtmlNode[] {
  const root: Frame = { tag: null, style: {}, open: false, children: [] };
  const stack: Frame[] = [root];
  let index = 0;

  const current = (): Frame => stack[stack.length - 1];

  const appendText = (raw: string): void => {
    if (raw.length === 0) return;
    const target = current();
    const last = target.children[target.children.length - 1];
    if (last && last.type === 'text') last.text += raw;
    else target.children.push({ type: 'text', text: raw });
  };

  while (index < html.length) {
    const lt = html.indexOf('<', index);
    if (lt === -1) {
      appendText(decodeEntities(html.slice(index)));
      break;
    }
    if (lt > index) appendText(decodeEntities(html.slice(index, lt)));
    index = lt;

    if (html.startsWith('<!--', index)) {
      const end = html.indexOf('-->', index + 4);
      index = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<!', index) || html.startsWith('<?', index)) {
      const end = html.indexOf('>', index);
      index = end === -1 ? html.length : end + 1;
      continue;
    }

    const gt = findTagEnd(html, index);
    if (gt === -1) {
      appendText(decodeEntities(html.slice(index)));
      break;
    }
    const inner = html.slice(index + 1, gt);
    index = gt + 1;

    if (inner.startsWith('/')) {
      const tag = inner.slice(1).trim().toLowerCase().split(/\s/)[0] ?? '';
      if (tag.length === 0) continue;
      let found = -1;
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === tag) {
          found = i;
          break;
        }
      }
      if (found === -1) continue;
      while (stack.length > found) {
        const frame = stack.pop()!;
        const parent = current();
        parent.children.push({
          type: 'element',
          tag: frame.tag ?? 'span',
          style: frame.style,
          open: frame.open,
          children: frame.children,
        });
      }
      continue;
    }

    const selfClosing = /\/\s*$/.test(inner);
    const body = selfClosing ? inner.replace(/\/\s*$/, '') : inner;
    const nameMatch = /^\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(body);
    if (!nameMatch) continue;
    const tag = nameMatch[1].toLowerCase();
    const attrText = body.slice(nameMatch[0].length);

    if (DROPPED_TAGS[tag] === true) {
      if (selfClosing || VOID_TAGS[tag] === true) continue;
      if (RAWTEXT_TAGS[tag] === true) {
        const close = html.toLowerCase().indexOf(`</${tag}`, index);
        if (close === -1) {
          index = html.length;
        } else {
          const closeEnd = html.indexOf('>', close);
          index = closeEnd === -1 ? html.length : closeEnd + 1;
        }
      } else {
        index = skipElement(html, index, tag);
      }
      continue;
    }

    const attrs = parseHtmlAttributes(attrText);
    const style = sanitizeStyle(attrs.style ?? '');
    if (tag === 'font' && typeof attrs.color === 'string') {
      const color = sanitizeColor(attrs.color);
      if (color.length > 0) style.color = color;
    }

    if (ALLOWED_TAGS[tag] !== true) {
      // Transparent: the tag disappears and its children render where it stood.
      continue;
    }

    if (VOID_TAGS[tag] === true || selfClosing) {
      current().children.push({
        type: 'element',
        tag,
        style,
        open: attrs.open !== undefined,
        children: [],
      });
      continue;
    }

    stack.push({ tag, style, open: attrs.open !== undefined, children: [] });
  }

  while (stack.length > 1) {
    const frame = stack.pop()!;
    current().children.push({
      type: 'element',
      tag: frame.tag ?? 'span',
      style: frame.style,
      open: frame.open,
      children: frame.children,
    });
  }

  return root.children;
}

/** True when a parsed tree contains at least one rendered element. */
export function hasRichHtmlElement(nodes: RichHtmlNode[]): boolean {
  return nodes.some((node) => node.type === 'element');
}

/**
 * Elements whose children are laid out as blocks. Layout whitespace and edge `<br>`s
 * inside these are markup noise, not content.
 */
const BLOCK_TAGS: Record<string, true> = {
  details: true,
  div: true,
  p: true,
  ul: true,
  ol: true,
  li: true,
  blockquote: true,
};

function isBlankText(node: RichHtmlNode): boolean {
  return node.type === 'text' && node.text.trim().length === 0;
}

function isLineBreak(node: RichHtmlNode): boolean {
  return node.type === 'element' && node.tag === 'br';
}

/**
 * Drops layout noise from a block container's children.
 *
 * Freaky Frankenstein's `FF5 UI - Stack Bullets` script rewrites list lines into
 * `<ul><br>- item<br>- item</ul>`, and its templates indent nested `<details>` with blank
 * whitespace. A leading `<br>` renders an empty line directly under the summary — the gap
 * under every Internal States header — and whitespace-only text between block elements adds
 * nothing. Inline whitespace between inline elements (e.g. `<b>A</b> <b>B</b>`) is kept
 * because it is content.
 */
function trimBlockChildren(children: RichHtmlNode[]): RichHtmlNode[] {
  let start = 0;
  let end = children.length;
  const noise = (node: RichHtmlNode): boolean => isBlankText(node) || isLineBreak(node);
  while (start < end && noise(children[start])) start += 1;
  while (end > start && noise(children[end - 1])) end -= 1;

  const isBlock = (node: RichHtmlNode | undefined): boolean =>
    node !== undefined && node.type === 'element' && BLOCK_TAGS[node.tag] === true;

  const spaced: RichHtmlNode[] = [];
  for (let index = start; index < end; index += 1) {
    const node = children[index];
    if (isBlankText(node) && (isBlock(children[index - 1]) || isBlock(children[index + 1]))) {
      continue;
    }
    spaced.push(node);
  }

  // Collapse `<br>` runs (breaks separated only by blank text) to a single break. FF's
  // templates end some lines with an explicit `<br>` and the Stack Bullets script adds
  // another before the next bullet: inside the `<div>`/`<ul>` wrappers the menu scripts
  // generate, that pair renders a blank line neighbouring sections do not have.
  const collapsed: RichHtmlNode[] = [];
  for (let index = 0; index < spaced.length; index += 1) {
    const node = spaced[index];
    collapsed.push(node);
    if (!isLineBreak(node)) continue;
    while (index + 1 < spaced.length) {
      const next = spaced[index + 1];
      if (isLineBreak(next)) {
        index += 1;
      } else if (
        isBlankText(next) &&
        spaced[index + 2] !== undefined &&
        isLineBreak(spaced[index + 2])
      ) {
        index += 2;
      } else {
        break;
      }
    }
  }

  // A break directly beside a block-level sibling is layout noise, not content: the
  // `<br>` Stack Bullets (or the template) leaves before a relationship card to its
  // own line is the empty space above and below every Bonds card.
  return collapsed.filter(
    (node, index) =>
      !(
        isLineBreak(node) &&
        (isBlock(collapsed[index - 1]) || isBlock(collapsed[index + 1]))
      ),
  );
}

function renderNodes(nodes: RichHtmlNode[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    if (node.type === 'text') return <Fragment key={key}>{node.text}</Fragment>;
    return renderElement(node, key);
  });
}

/**
 * Relationship cards carry airier authored spacing than the lust cards beside them
 * (15px padding, 12px margins/gaps vs the lust card's 12px 14px padding, 10px bottom
 * margin, 8px header margin). Mirror the lust values onto the relationship card — it
 * is the same visual object — and map the remaining 12px margins/gaps (card header,
 * bar rows) to the lust scale (8px). All other declarations pass through untouched,
 * and a future FF spacing change simply misses the clamp instead of breaking.
 */
function clampCardSpacing(node: RichHtmlNodeElement): CSSProperties {
  if (node.tag !== 'div') return node.style;
  const style = { ...node.style } as Record<string, string>;
  if (style.padding === '15px') {
    // The relationship card, mirroring the lust card beside it: same padding and
    // bottom margin, plus the lust card's thick accent edge in this card's theme
    // colour (teal for a positive bond, pink for a hostile one — told apart by the
    // bond bar's gradient, the one declaration that differs between the two scripts).
    style.padding = '12px 14px';
    if (style.marginBottom === '12px') style.marginBottom = '10px';
    style.borderLeft = hasPositiveBondGradient(node)
      ? '4px solid #94e2d5'
      : '4px solid #f38ba8';
  } else if (
    style.marginBottom === '12px' &&
    style.textAlign === 'center' &&
    style.fontSize === '1.1em'
  ) {
    // The relationship card's centred "A ⟷ B" header, restyled as the lust card's
    // left-aligned name row (1em, 0.8px tracking, 8px below).
    style.textAlign = 'left';
    style.fontSize = '1em';
    style.letterSpacing = '0.8px';
    style.marginBottom = '8px';
  } else if (style.marginBottom === '12px') {
    style.marginBottom = '8px';
  }
  if (style.gap === '12px') style.gap = '8px';
  return style as CSSProperties;
}

/**
 * True when any descendant's authored style carries the positive-bond fill gradient.
 *
 * The negative script's bond bar ends #f38ba8 from #eba0ac — but the positive script's
 * GRUDGE bar uses that same pair, so presence of #eba0ac proves nothing. The positive
 * bond bar's #a6e3a1 end stop appears in neither grudge nor negative bars, so it is
 * the only reliable tell.
 */
function hasPositiveBondGradient(node: RichHtmlNodeElement): boolean {
  const queue: RichHtmlNode[] = [...node.children];
  while (queue.length > 0) {
    const next = queue.pop();
    if (!next || next.type === 'text') continue;
    if (Object.values(next.style).some((value) => value.includes('#a6e3a1'))) return true;
    queue.push(...next.children);
  }
  return false;
}

/**
 * Inset for a `<ul>` holding cards, mirroring the lust section's wrapper (8px 12px):
 * the relationship card's list gets that inset so the card floats inside the section
 * exactly like the lust card, while a lust card's own list loses the Stack Bullets
 * indent it would otherwise double with its wrapper's. Text lists (Physics) untouched.
 */
function cardListStyle(node: RichHtmlNodeElement): CSSProperties {
  if (node.tag !== 'ul') return node.style;
  const childDivs = node.children.filter(
    (child): child is RichHtmlNodeElement =>
      child.type === 'element' && child.tag === 'div',
  );
  if (childDivs.some((child) => child.style.padding === '15px')) {
    return { ...node.style, padding: '8px 12px' } as CSSProperties;
  }
  if (childDivs.some((child) => child.style.padding === '12px 14px')) {
    return { ...node.style, paddingLeft: '0px' } as CSSProperties;
  }
  return node.style;
}

function nodeTextOf(node: RichHtmlNode): string {
  return node.type === 'text' ? node.text : node.children.map(nodeTextOf).join('');
}

/**
 * FF 5.8's RPG Mode HUD (`FF5 RPG UI - HUD Container`) is a static stack of divs: a
 * "TACTICAL CHOICES // RPG MODE" header, a divider, one card per choice and a LATEST
 * pill. Rendered as authored it cannot be collapsed, unlike every Internal States
 * section beside it. Recognised by its fixed header text — the one string the script
 * guarantees — and re-emitted as a `<details>` whose summary is that header row,
 * collapsed by default like the Internal States sections beside it: expanded, six
 * choice cards push the actual reply off-screen. The LATEST pill is dropped: the
 * disclosure chevron takes its affordance.
 */
function isRpgHud(node: RichHtmlNodeElement): boolean {
  if (node.tag !== 'div') return false;
  // The script authors the title in mixed case and uppercases it with CSS, so the
  // rendered caps in a screenshot never appear in the text itself.
  const text = nodeTextOf(node).toUpperCase();
  if (!text.includes('TACTICAL CHOICES') || !text.includes('RPG MODE')) return false;
  // Only the outermost container qualifies: the header row inside it carries the same
  // title text, and transforming it too nested a second <details> in the summary and
  // hid the title as that inner one's collapsed body. The container has the header
  // row plus choice cards (and the LATEST pill) — at least three element children,
  // the header row first.
  const elements = node.children.filter((child) => child.type === 'element');
  if (elements.length < 3) return false;
  const first = elements[0];
  return first.type === 'element' && nodeTextOf(first).toUpperCase().includes('TACTICAL CHOICES');
}

function renderRpgHud(
  node: RichHtmlNodeElement,
  children: RichHtmlNode[],
  key: string,
): ReactNode {
  const header = children.find(
    (child): child is RichHtmlNodeElement => child.type === 'element',
  );
  if (!header) return null;
  const bodyChildren = children.filter((child) => {
    if (child === header) return false;
    if (child.type !== 'element') return true;
    const text = nodeTextOf(child).trim();
    return text !== '' && text !== 'LATEST';
  });
  return (
    <details key={key} style={clampCardSpacing(node)}>
      <summary className="ff-rpg-summary" style={header.style}>
        {renderNodes(trimBlockChildren(header.children), `${key}-sum`)}
      </summary>
      {renderNodes(trimBlockChildren(bodyChildren), `${key}-body`)}
    </details>
  );
}

function renderElement(node: RichHtmlNodeElement, key: string): ReactNode {
  let children = node.children;

  // A `<details>` with no `<summary>` gets one so the toggle has something to show;
  // the browser otherwise labels it with the locale's own word.
  if (
    node.tag === 'details' &&
    !children.some((child) => child.type === 'element' && child.tag === 'summary')
  ) {
    children = [{ type: 'element', tag: 'summary', style: {}, open: false, children: [{ type: 'text', text: 'Details' }] }, ...children];
  }

  if (BLOCK_TAGS[node.tag] === true) children = trimBlockChildren(children);
  if (isRpgHud(node)) return renderRpgHud(node, children, key);

  const rendered = renderNodes(children, `${key}-c`);
  const style = node.tag === 'ul' ? cardListStyle(node) : clampCardSpacing(node);

  switch (node.tag) {
    case 'details':
      return (
        <details key={key} style={style} open={node.open || undefined}>
          {rendered}
        </details>
      );
    case 'summary':
      return (
        <summary key={key} style={style}>
          {rendered}
        </summary>
      );
    case 'div':
      return (
        <div key={key} style={style}>
          {rendered}
        </div>
      );
    case 'span':
    case 'font':
      return (
        <span key={key} style={style}>
          {rendered}
        </span>
      );
    case 'b':
    case 'strong':
      return (
        <strong key={key} style={style}>
          {rendered}
        </strong>
      );
    case 'i':
    case 'em':
      return (
        <em key={key} style={style}>
          {rendered}
        </em>
      );
    case 'u':
      return (
        <u key={key} style={style}>
          {rendered}
        </u>
      );
    case 's':
    case 'del':
      return (
        <s key={key} style={style}>
          {rendered}
        </s>
      );
    case 'br':
      return <br key={key} />;
    case 'hr':
      return <hr key={key} style={style} />;
    case 'p':
      return (
        <p key={key} style={style}>
          {rendered}
        </p>
      );
    case 'ul':
      return (
        <ul key={key} style={style}>
          {rendered}
        </ul>
      );
    case 'ol':
      return (
        <ol key={key} style={style}>
          {rendered}
        </ol>
      );
    case 'li':
      return (
        <li key={key} style={style}>
          {rendered}
        </li>
      );
    case 'small':
      return (
        <small key={key} style={style}>
          {rendered}
        </small>
      );
    case 'mark':
      return (
        <mark key={key} style={style}>
          {rendered}
        </mark>
      );
    case 'code':
      return (
        <code key={key} style={style}>
          {rendered}
        </code>
      );
    case 'pre':
      return (
        <pre key={key} style={style}>
          {rendered}
        </pre>
      );
    case 'blockquote':
      return (
        <blockquote key={key} style={style}>
          {rendered}
        </blockquote>
      );
    case 'sub':
      return (
        <sub key={key} style={style}>
          {rendered}
        </sub>
      );
    case 'sup':
      return (
        <sup key={key} style={style}>
          {rendered}
        </sup>
      );
    case 'table':
      return (
        <table key={key} style={style}>
          {rendered}
        </table>
      );
    case 'thead':
      return (
        <thead key={key} style={style}>
          {rendered}
        </thead>
      );
    case 'tbody':
      return (
        <tbody key={key} style={style}>
          {rendered}
        </tbody>
      );
    case 'tfoot':
      return (
        <tfoot key={key} style={style}>
          {rendered}
        </tfoot>
      );
    case 'tr':
      return (
        <tr key={key} style={style}>
          {rendered}
        </tr>
      );
    case 'td':
      return (
        <td key={key} style={style}>
          {rendered}
        </td>
      );
    case 'th':
      return (
        <th key={key} style={style}>
          {rendered}
        </th>
      );
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const Tag = node.tag;
      return (
        <Tag key={key} style={style}>
          {rendered}
        </Tag>
      );
    }
    default:
      return <Fragment key={key}>{rendered}</Fragment>;
  }
}

/** Renders a fragment of allowlisted HTML as React elements. */
export function RichHtml({
  html,
  className,
}: {
  html: string;
  className?: string;
}): ReactNode {
  const nodes = parseRichHtml(html);
  return <div className={className}>{renderNodes(nodes, 'rich')}</div>;
}

/* ------------------------------------------------------------------------------------ *
 * Region splitting: markdown vs HTML
 * ------------------------------------------------------------------------------------ */

export interface ContentRegion {
  kind: 'markdown' | 'html';
  text: string;
}

const GFX_START = /<!--\s*GFX_START\s*-->/i;
const GFX_END = /<!--\s*GFX_END\s*-->/i;
const STATES_START = /<internal_states\b[^>]*>/i;
const STATES_END = /<\/internal_states\s*>/i;
// Only a styled `<details>` starts an HTML region. A bare `<details>` is still handled by
// Markdown's original path, which renders it with Tessera's `.md-details` styling.
const DETAILS_START = /<details\b[^>]*\bstyle\s*=/i;

/** Index just past the `</details>` matching the `<details>` at `start`, or the end. */
function findDetailsEnd(content: string, start: number): number {
  const pattern = /<(\/?)\s*details\b[^>]*>/gi;
  pattern.lastIndex = start;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    if (match[1] === '/') {
      depth -= 1;
      if (depth <= 0) return pattern.lastIndex;
    } else {
      depth += 1;
    }
  }
  return content.length;
}

/**
 * Splits a message into markdown regions and HTML regions.
 *
 * Marked tokenizes HTML blocks line by line and ends a block at the first blank line, so a
 * nested `<details>` tree (which FF's Internal States always is) cannot be rendered one
 * marked token at a time — the open and close tags land in different tokens. The whole
 * contiguous HTML region is handed to `RichHtml` instead.
 *
 * A region starts at `<!-- GFX_START -->`, `<internal_states>` or a `<details` tag and
 * runs to its matching close tag (or the end of the message if the model truncated it).
 * Everything else stays markdown.
 */
export function splitHtmlRegions(content: string): ContentRegion[] {
  const regions: ContentRegion[] = [];
  let cursor = 0;

  while (cursor < content.length) {
    const rest = content.slice(cursor);
    const candidates: Array<{ kind: 'gfx' | 'states' | 'details'; index: number }> = [];
    const gfx = GFX_START.exec(rest);
    if (gfx) candidates.push({ kind: 'gfx', index: cursor + gfx.index });
    const states = STATES_START.exec(rest);
    if (states) candidates.push({ kind: 'states', index: cursor + states.index });
    const details = DETAILS_START.exec(rest);
    if (details) candidates.push({ kind: 'details', index: cursor + details.index });

    if (candidates.length === 0) break;
    candidates.sort((a, b) => a.index - b.index);
    const start = candidates[0];

    if (start.index > cursor) {
      regions.push({ kind: 'markdown', text: content.slice(cursor, start.index) });
    }

    const after = content.slice(start.index);
    let length: number;
    if (start.kind === 'gfx') {
      const gfxMatch = GFX_START.exec(after);
      const from = gfxMatch ? gfxMatch.index + gfxMatch[0].length : 0;
      const endMatch = GFX_END.exec(after.slice(from));
      length = endMatch ? from + endMatch.index + endMatch[0].length : after.length;
    } else if (start.kind === 'states') {
      const statesMatch = STATES_START.exec(after);
      const from = statesMatch ? statesMatch.index + statesMatch[0].length : 0;
      const endMatch = STATES_END.exec(after.slice(from));
      length = endMatch ? from + endMatch.index + endMatch[0].length : after.length;
    } else {
      length = findDetailsEnd(content, start.index) - start.index;
    }

    if (length <= 0) length = content.length - start.index;
    regions.push({ kind: 'html', text: content.slice(start.index, start.index + length) });
    cursor = start.index + length;
  }

  if (cursor < content.length) {
    regions.push({ kind: 'markdown', text: content.slice(cursor) });
  }

  return regions.filter((region) => region.text.length > 0);
}
