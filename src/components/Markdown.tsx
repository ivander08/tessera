import { Fragment, memo, useState, type CSSProperties, type ReactNode } from 'react';
import { copyText } from '../lib/clipboard';
import { Marked, type Token, type Tokens } from 'marked';
import {
  RichHtml,
  hasRichHtmlElement,
  parseHtmlAttributes,
  parseRichHtml,
  sanitizeColor,
  sanitizeStyle,
  splitHtmlRegions,
} from './RichHtml';

/**
 * Renders a message as React elements, never as HTML.
 *
 * `marked.parse()` returns an HTML string, and the obvious implementation pipes it into
 * `dangerouslySetInnerHTML`. That would make every model reply — and every imported
 * character card — an injection vector into the user's own session, for no benefit:
 * walking the token tree gives the same output with real React elements, so a
 * `<details>` becomes a real component with state rather than a string of markup.
 *
 * Raw HTML is limited to a safe formatting subset (see `RichHtml.tsx`): styled
 * `<details>`/`<summary>` menus, `<div>`/`<span>` layout, bold/italic/underline and
 * `<font color>`; images, links from raw HTML, scripts, event handlers and unsafe CSS are
 * not supported. A roleplay transcript has no business loading remote resources or
 * executing anything, and a card that tries is more likely to be hostile than useful.
 */

/** Token types that carry no visible output at this level. */
const SILENT = new Set(['space', 'def']);

/**
 * A lexer configured so a single newline inside a paragraph is a real line break.
 *
 * Marked's default is CommonMark, where a soft break collapses to a space — so every
 * line the reader typed in the composer rendered as one paragraph. `breaks: true` is
 * the GFM hard-break behavior the transcript wants.
 *
 * Built as an instance rather than by passing options to `marked.lexer()`: the static
 * entrypoint does NOT merge partial options with the defaults, so `{ breaks: true }`
 * alone silently drops `gfm` — and `breaks` is only honored when `gfm` is on. Verified
 * against marked 18: `marked.lexer(src, { breaks: true })` emits no `br` tokens; a
 * `Marked` configured with `breaks: true` does.
 */
const md = new Marked({ breaks: true });

/**
 * The leading Freaky Frankenstein scene header, when the reply opens with one:
 * `[ 🕰️ Time 11:49 PM | 🗓️ Day 1 - Thursday, March 6, 2025 AD | 📍 … | 🌧️ Rain, 76°F ]`.
 *
 * Detected by shape, not by emoji — models substitute glyphs freely. The returned `rest`
 * is everything after the closing bracket; the header itself is lifted out of the prose
 * and rendered as a scene chip (see `.ff-scene-header`) so the first line of every reply
 * stops reading as a paragraph of stage directions. Display only: the stored text and
 * the history sent back to the model are unchanged.
 */
function leadingFfHeader(content: string): { text: string; rest: string } | null {
  const start = content.length - content.trimStart().length;
  const match = /^\[([^\]]{10,340})\]\s*/.exec(content.slice(start));
  if (!match) return null;
  const inner = match[1];
  if ((inner.match(/\|/g) ?? []).length < 2) return null;
  if (!/\bDay\s*#?\s*\d+/i.test(inner) || !/\d{1,2}:\d{2}/.test(inner)) return null;
  return { text: inner.trim(), rest: content.slice(start + match[0].length) };
}

/**
 * Memoized on the one prop it takes. A streaming reply re-renders the transcript on every
 * frame, and without this each of those renders re-lexed every visible message — the cost
 * of the stream scaled with the length of the chat rather than with the reply.
 */
export const Markdown = memo(function Markdown({ content }: { content: string }): ReactNode {
  const header = leadingFfHeader(content);
  const body = header ? header.rest : content;
  // Freaky Frankenstein's display regex writes nested HTML (the Internal States menu, GFX
  // terminal screens, relationship bars). Marked ends an HTML block at the first blank
  // line, so a nested tree has to be split out of the markdown before lexing and handed
  // to `RichHtml` whole.
  const regions = splitHtmlRegions(body);
  const chip = header ? <div className="ff-scene-header">{header.text}</div> : null;
  if (regions.length === 1 && regions[0].kind === 'markdown') {
    const tokens = md.lexer(body);
    return (
      <>
        {chip}
        {renderBlocks(tokens, 'root')}
      </>
    );
  }
  return (
    <>
      {chip}
      {regions.map((region, index) =>
        region.kind === 'html' ? (
          <RichHtml key={`rich-${index}`} html={region.text} className="md-rich-html" />
        ) : (
          <Fragment key={`md-${index}`}>
            {renderBlocks(md.lexer(region.text), `region-${index}`)}
          </Fragment>
        ),
      )}
    </>
  );
});

function renderBlocks(tokens: Token[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const node = renderBlock(tokens[i], `${keyPrefix}-${i}`);
    if (node !== null) out.push(node);
  }
  return out;
}

function renderBlock(token: Token, key: string): ReactNode | null {
  if (SILENT.has(token.type)) return null;

  switch (token.type) {
    case 'paragraph':
      return (
        <p key={key} className="md-p">
          {renderInline((token as Tokens.Paragraph).tokens ?? [], key)}
        </p>
      );

    case 'heading': {
      const heading = token as Tokens.Heading;
      // Messages are prose, not documents. A card that emits `# Title` gets a bold line
      // rather than a heading that fights the page hierarchy.
      return (
        <p key={key} className="md-p md-heading">
          {renderInline(heading.tokens, key)}
        </p>
      );
    }

    case 'blockquote':
      return (
        <blockquote key={key} className="md-quote">
          {renderBlocks((token as Tokens.Blockquote).tokens ?? [], key)}
        </blockquote>
      );

    case 'hr':
      return <hr key={key} className="md-hr" />;

    case 'code':
      return <CodeBlock key={key} code={(token as Tokens.Code).text} />;

    case 'list': {
      const list = token as Tokens.List;
      const items = list.items.map((item, index) => (
        <li key={`${key}-${index}`}>{renderBlocks(item.tokens ?? [], `${key}-${index}`)}</li>
      ));
      return list.ordered ? (
        <ol
          key={key}
          className="md-list"
          /* marked records the number the list started at, and it is not always 1: a model
             that splits one list across two sections (numbers 1-3 under a header, 4-5 under
             the next) writes `4.` on the first item of the second block. Dropping `start`
             renumbered that block from 1, so the reader saw two separate lists both
             beginning at one — the numbering the model wrote was not the numbering shown. */
          start={typeof list.start === 'number' && list.start !== 1 ? list.start : undefined}
        >
          {items}
        </ol>
      ) : (
        <ul key={key} className="md-list">
          {items}
        </ul>
      );
    }

    case 'table': {
      const table = token as Tokens.Table;
      return (
        // The wrapper scrolls, not the page: a five-column table otherwise pushes the
        // whole transcript sideways on a phone.
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {table.header.map((cell, index) => (
                  <th key={`${key}-h-${index}`}>{renderInline(cell.tokens, `${key}-h-${index}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, rowIndex) => (
                <tr key={`${key}-r-${rowIndex}`}>
                  {row.map((cell, cellIndex) => (
                    <td key={`${key}-r-${rowIndex}-${cellIndex}`}>
                      {renderInline(cell.tokens, `${key}-r-${rowIndex}-${cellIndex}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    case 'html':
      return renderHtmlBlock((token as Tokens.HTML).raw, key);

    default:
      // Unknown block: fall back to its text rather than dropping it, so a construct
      // this renderer has not been taught about still reaches the reader.
      return (
        <p key={key} className="md-p">
          {renderInline((token as { tokens?: Token[] }).tokens ?? [], key)}
        </p>
      );
  }
}

/**
 * A code block that owns its own copy affordance.
 *
 * The button lives ON the block it copies rather than in a toolbar: a phone has no
 * hover to reveal a distant control, and the reader who wants the code wants exactly
 * this block. `copyText` is the helper that also works on plain-http origins, where
 * `navigator.clipboard` does not exist at all.
 */
function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <pre className="md-pre">
      <button
        type="button"
        className="btn quiet code-copy"
        aria-label={copied ? 'Code copied' : 'Copy code'}
        onClick={() => {
          void copyText(code).then((ok) => {
            if (!ok) return;
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
      <code>{code}</code>
    </pre>
  );
}

/**
 * Only `<details>` survives. The state block a preset or the state engine emits arrives
 * as raw HTML, and collapsing it is the whole point — it is reference material, not
 * prose. Everything else raw is shown as literal text so nothing is silently lost and
 * nothing is executed.
 */
function renderHtmlBlock(raw: string, key: string): ReactNode {
  const trimmed = raw.trim();
  const match = /^<details(?:\s+open)?>\s*(?:<summary>([\s\S]*?)<\/summary>)?\s*([\s\S]*?)\s*<\/details>$/i.exec(
    trimmed,
  );
  if (!match) {
    // Styled HTML (FF's menus, GFX blocks, inline-styled details) is rendered through the
    // safe allowlisted renderer; anything it does not recognise stays literal text.
    if (hasRichHtmlElement(parseRichHtml(trimmed))) {
      return (
        <div key={key} className="md-p md-rich-html">
          <RichHtml html={trimmed} />
        </div>
      );
    }
    return (
      <p key={key} className="md-p md-raw">
        {trimmed}
      </p>
    );
  }

  const summary = (match[1] ?? 'Details').trim();
  const body = match[2].trim();

  return (
    <details key={key} className="md-details">
      <summary className="md-summary">{summary}</summary>
      {/* The body is itself markdown in practice — a state block is one line per
          field — so it goes through the same renderer rather than being shown raw. */}
      <div className="md-details-body">{renderBlocks(md.lexer(body), `${key}-body`)}</div>
    </details>
  );
}

/**
 * Quoted speech inside a paragraph, marked so the reader can see it.
 *
 * A roleplay reply is mostly `"Dialogue." She does something.` — the quotes are the only
 * signal that the words are spoken rather than narrated, and in a wall of prose that is
 * the distinction a reader most needs. Marking it is what makes the `quote` colour in the
 * theme mean anything: `blockquote` is a markdown construct that roleplay almost never
 * uses, so without this the setting is a control that changes nothing visible.
 *
 * ## Why this runs on the whole paragraph, not per token
 *
 * Markdown splits a paragraph at every inline construct, so `"...nothing but *my* time..."`
 * arrives as three tokens: text, `em`, text. The opening and closing quote land in
 * DIFFERENT tokens, and a per-token scan cannot see a pair that spans a break — which is
 * why a short `"Hi."` was coloured and a long quotation containing italics was not.
 *
 * So the paragraph's inline tokens are flattened into a list of runs first, the quote
 * ranges are found across the whole flattened text, and each run is then cut at the
 * boundaries. Emphasis and every other inline style are preserved: only the text runs are
 * split, and the styled runs pass through untouched — except inside a quotation, where a
 * styled run is wrapped in the speech span instead. A stress the speaker makes
 * ("What do you *MEAN?*") is still speech, and left bare it rendered in the narrator's
 * emphasis colour: darker than the words around it, as if the narrator were aside-ing
 * inside a spoken line.
 */

/** One inline token's text, or null when it is not a text-bearing run. */
function runText(token: Token): string | null {
  switch (token.type) {
    case 'text': {
      const text = token as Tokens.Text;
      // A text token that itself has children is a container, not a run of characters.
      return text.tokens ? null : text.text;
    }
    case 'escape':
      return (token as Tokens.Escape).text;
    case 'br':
      return '\n';
    case 'br-space':
      return ' ';
    case 'codespan':
      return (token as Tokens.Codespan).text;
    default:
      return null;
  }
}

/**
 * Character ranges covered by a matched pair of quotation marks.
 *
 * Straight and curly marks are both handled, and the opening and closing mark must MATCH
 * — an apostrophe in `don't` must not open a quotation, which is why a lone `'` is not
 * treated as speech at all. `'inefficient iteration.'` inside a longer quotation is the
 * case that matters: single quotes are left alone rather than opened, because a single
 * quote is far more often an apostrophe than a quotation in this prose.
 */
function speechRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const pattern = /(["“])([^"“”]*)(["”])/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    ranges.push({ start: match.index, end: pattern.lastIndex });
  }
  return ranges;
}

/** An inline node after pairing allowlisted raw HTML tags across marked's token list. */
type InlineNode =
  | { kind: 'token'; token: Token }
  | { kind: 'html'; tag: string; style: CSSProperties; children: InlineNode[] };

/** Inline tags safe to interpret inside prose (FF's colored dialogue, emphasis). */
const INLINE_HTML_TAGS: Record<string, true> = {
  span: true,
  b: true,
  strong: true,
  i: true,
  em: true,
  u: true,
  s: true,
  del: true,
  font: true,
  mark: true,
  small: true,
  br: true,
};

/**
 * Reads one inline raw-HTML token as a single tag, or null when it is not one.
 * Mirrors `RichHtml`: only allowlisted inline tags, sanitized `style`, `color` on `font`.
 */
function parseInlineHtmlTag(
  raw: string,
): { tag: string; closing: boolean; selfClosing: boolean; style: CSSProperties } | null {
  const match = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)\s*>$/.exec(
    raw.trim(),
  );
  if (!match) return null;
  const tag = match[2].toLowerCase();
  if (INLINE_HTML_TAGS[tag] !== true) return null;
  if (match[1] === '/') return { tag, closing: true, selfClosing: false, style: {} };
  const attrs = parseHtmlAttributes(match[3]);
  const style = sanitizeStyle(attrs.style ?? '');
  if (tag === 'font' && typeof attrs.color === 'string') {
    const color = sanitizeColor(attrs.color);
    if (color.length > 0) style.color = color;
  }
  return {
    tag,
    closing: false,
    selfClosing: match[4] === '/' || tag === 'br',
    style,
  };
}

/**
 * Pairs allowlisted inline HTML tags around their marked tokens.
 *
 * Marked returns inline HTML as separate tokens (`<span style="color:gold;">`, text,
 * `</span>`), so a tag-stack pass is what turns the wrapper into a real React element
 * around the tokens between them. Unknown or unsafe tags remain ordinary tokens and are
 * shown literally, as before.
 */
function groupInlineHtml(tokens: Token[]): InlineNode[] {
  const root: InlineNode[] = [];
  const stack: Array<{ tag: string; style: CSSProperties; children: InlineNode[] }> = [];
  const target = (): InlineNode[] =>
    stack.length > 0 ? stack[stack.length - 1].children : root;

  for (const token of tokens) {
    if (token.type !== 'html') {
      target().push({ kind: 'token', token });
      continue;
    }
    const parsed = parseInlineHtmlTag((token as Tokens.HTML).raw);
    if (!parsed) {
      target().push({ kind: 'token', token });
      continue;
    }
    if (parsed.closing) {
      let found = -1;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tag === parsed.tag) {
          found = i;
          break;
        }
      }
      if (found === -1) continue;
      while (stack.length > found) {
        const frame = stack.pop()!;
        target().push({
          kind: 'html',
          tag: frame.tag,
          style: frame.style,
          children: frame.children,
        });
      }
      continue;
    }
    if (parsed.selfClosing) {
      target().push({ kind: 'html', tag: parsed.tag, style: parsed.style, children: [] });
      continue;
    }
    stack.push({ tag: parsed.tag, style: parsed.style, children: [] });
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    target().push({
      kind: 'html',
      tag: frame.tag,
      style: frame.style,
      children: frame.children,
    });
  }
  return root;
}

/** The plain-text contribution of an inline node, for quote-range offsets. */
function nodeText(node: InlineNode): string | null {
  if (node.kind === 'token') return runText(node.token);
  const parts: string[] = [];
  for (const child of node.children) {
    const text = nodeText(child);
    if (text === null) return null;
    parts.push(text);
  }
  return parts.join('');
}

function renderInlineNodes(nodes: InlineNode[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const key = `${keyPrefix}-i${i}`;
    if (node.kind === 'token') {
      const rendered = renderInlineToken(node.token, key);
      if (rendered !== null) out.push(rendered);
    } else {
      out.push(renderInlineHtml(node, key));
    }
  }
  return out;
}

function renderInlineHtml(
  node: Extract<InlineNode, { kind: 'html' }>,
  key: string,
): ReactNode {
  const children = renderInlineNodes(node.children, key);
  switch (node.tag) {
    case 'b':
    case 'strong':
      return (
        <strong key={key} style={node.style}>
          {children}
        </strong>
      );
    case 'i':
    case 'em':
      return (
        <em key={key} style={node.style}>
          {children}
        </em>
      );
    case 'u':
      return (
        <u key={key} style={node.style}>
          {children}
        </u>
      );
    case 's':
    case 'del':
      return (
        <s key={key} style={node.style}>
          {children}
        </s>
      );
    case 'mark':
      return (
        <mark key={key} style={node.style}>
          {children}
        </mark>
      );
    case 'small':
      return (
        <small key={key} style={node.style}>
          {children}
        </small>
      );
    case 'br':
      return <br key={key} />;
    default:
      return (
        <span key={key} style={node.style}>
          {children}
        </span>
      );
  }
}

function renderInline(tokens: Token[], keyPrefix: string): ReactNode[] {
  const nodes = groupInlineHtml(tokens);
  // Flatten first, so a quote pair that spans an inline break can be found at all.
  const runs = nodes.map((node) => ({ node, text: nodeText(node) }));
  const flat = runs.map((run) => run.text ?? '').join('');

  // Nothing quoted anywhere in the paragraph: render the nodes as they came.
  if (!/["“”]/.test(flat)) return renderInlineNodes(nodes, keyPrefix);

  const ranges = speechRanges(flat);
  if (ranges.length === 0) return renderInlineNodes(nodes, keyPrefix);

  const out: ReactNode[] = [];
  let offset = 0;

  for (const run of runs) {
    const text = run.text;

    if (run.node.kind === 'html') {
      const rendered = renderInlineHtml(run.node, `${keyPrefix}-h${offset}`);
      const renderedText = text ?? '';
      const start = offset;
      offset += renderedText.length;
      const inSpeech = ranges.some(
        (range) => range.start < offset && range.end > start,
      );
      out.push(
        inSpeech ? (
          <span key={`${keyPrefix}-hqs${start}`} className="md-speech">
            {rendered}
          </span>
        ) : (
          rendered
        ),
      );
      continue;
    }

    const token = run.node.token;

    // A line break is structure, not characters. Left to the slicing below it renders
    // as a bare newline, which the browser collapses back into a space — the exact bug
    // `breaks: true` exists to fix. Keyed on the offset, which is unique per br (each
    // advances the offset by one).
    if (token.type === 'br') {
      const brStart = offset;
      offset += 1;
      out.push(<br key={`${keyPrefix}-br${brStart}`} />);
      continue;
    }

    if (text === null) {
      // A styled or non-text run: emitted whole, keeping its own rendering — unless it
      // sits inside a quotation, where the speech colour governs it too (see the section
      // comment above). Styled runs contribute nothing to `flat`, so `offset` is exactly
      // where this run sits among the quoted text runs.
      const rendered = renderBlockInline(token, `${keyPrefix}-r${offset}`);
      const inSpeech = ranges.some((range) => range.start <= offset && offset < range.end);
      out.push(
        inSpeech ? (
          <span key={`${keyPrefix}-qs${offset}`} className="md-speech">
            {rendered}
          </span>
        ) : (
          rendered
        ),
      );
      continue;
    }

    const start = offset;
    const end = offset + text.length;
    offset = end;

    // The parts of this run that fall inside and outside a quotation.
    let cursor = start;
    for (const range of ranges) {
      if (range.end <= start || range.start >= end) continue;
      const quotedStart = Math.max(range.start, start);
      const quotedEnd = Math.min(range.end, end);
      if (quotedStart > cursor) out.push(text.slice(cursor - start, quotedStart - start));
      out.push(
        <span key={`${keyPrefix}-q${quotedStart}`} className="md-speech">
          {text.slice(quotedStart - start, quotedEnd - start)}
        </span>,
      );
      cursor = quotedEnd;
    }
    if (cursor < end) out.push(text.slice(cursor - start));
  }

  return out;
}

/** One inline token rendered on its own, for the runs that carry their own styling. */
function renderBlockInline(token: Token, key: string): ReactNode {
  const rendered = renderInline([token], key);
  return rendered.length === 1 ? rendered[0] : <Fragment key={key}>{rendered}</Fragment>;
}

/**
 * One inline token, rendered.
 *
 * Text runs return their characters unchanged: quote marking is decided for the whole
 * paragraph in `renderInline`, so a run here must not re-scan for pairs of its own.
 */
function renderInlineToken(token: Token, key: string): ReactNode | null {
  switch (token.type) {
    case 'text': {
      const text = token as Tokens.Text;
      return text.tokens
        ? <Fragment key={key}>{renderInline(text.tokens, key)}</Fragment>
        : text.text;
    }
    case 'escape':
      return (token as Tokens.Escape).text;
    case 'em':
      return (
        <em key={key} className="md-em">
          {renderInline((token as Tokens.Em).tokens ?? [], key)}
        </em>
      );
    case 'strong':
      return (
        <strong key={key} className="md-strong">
          {renderInline((token as Tokens.Strong).tokens ?? [], key)}
        </strong>
      );
    case 'del':
      return (
        <del key={key}>{renderInline((token as Tokens.Del).tokens ?? [], key)}</del>
      );
    case 'codespan':
      return (
        <code key={key} className="md-code">
          {(token as Tokens.Codespan).text}
        </code>
      );
    case 'br':
      return <br key={key} />;
    case 'link': {
      const link = token as Tokens.Link;
      // `javascript:` and `data:` in a model reply are a hostile payload, not a link.
      const safe = /^(https?:|mailto:)/i.test(link.href);
      return safe ? (
        <a key={key} className="md-link" href={link.href} target="_blank" rel="noreferrer noopener">
          {renderInline(link.tokens, key)}
        </a>
      ) : (
        <span key={key}>{renderInline(link.tokens, key)}</span>
      );
    }
    case 'image':
      // Not rendered: a remote image in a transcript is a tracking pixel with extra
      // steps, and the alt text still tells the reader something was there.
      return (
        <span key={key} className="md-image-alt">
          {(token as Tokens.Image).text}
        </span>
      );
    case 'html':
      // Inline raw HTML is shown literally. Only the block-level `<details>` above gets
      // special treatment.
      return (token as Tokens.HTML).raw;
    case 'br-space':
      return ' ';
    default:
      return (token as { raw?: string }).raw ?? '';
  }
}
