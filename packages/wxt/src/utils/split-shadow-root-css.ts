/** @module wxt/utils/split-shadow-root-css */

type SplitCss = ReturnType<typeof splitShadowRootCss>;

const MAX_CACHED_STYLESHEETS = 32;
const MAX_CACHED_CHARS = 2 * 1024 * 1024;
const cache = new Map<string, SplitCss>();
let cachedChars = 0;

/**
 * Split a stylesheet into document styles and shadow root styles.
 *
 * Only complete, top-level `@property` and `@font-face` blocks move to the
 * document. Moving a rule out of `@media`, for example, would make it apply
 * even when the media query doesn't match.
 *
 * @example
 *   const { documentCss, shadowCss } = splitShadowRootCss(
 *     '.title{color:red} @font-face{font-family:Title;src:url(title.woff2)}',
 *   );
 *   // documentCss is '@font-face{font-family:Title;src:url(title.woff2)}'
 *   // shadowCss is '.title{color:red}'
 *
 * @returns The extracted blocks in `documentCss` and the remaining CSS in
 *   `shadowCss`. Both strings preserve source order and omit outer whitespace.
 */
export function splitShadowRootCss(css: string): {
  documentCss: string;
  shadowCss: string;
} {
  const cached = cache.get(css);
  if (cached) return { ...cached };

  const firstAt = css.indexOf('@');
  const result =
    firstAt === -1
      ? { documentCss: '', shadowCss: css.trim() }
      : splitRules(css, firstAt);

  cacheResult(css, result);
  return result;
}

/** Skip oversized stylesheets and clear the cache in batches as it fills. */
function cacheResult(css: string, result: SplitCss): void {
  if (css.length > MAX_CACHED_CHARS) return;

  if (
    cache.size >= MAX_CACHED_STYLESHEETS ||
    cachedChars + css.length > MAX_CACHED_CHARS
  ) {
    cache.clear();
    cachedChars = 0;
  }

  // Callers can mutate their result without changing a later mount.
  cache.set(css, { ...result });
  cachedChars += css.length;
}

/**
 * Walk top-level rules until there are no more possible document rules. A
 * candidate can be inside a comment, string or nested block. Only extract it
 * when the rule scan lands on the same offset.
 */
function splitRules(css: string, firstAt: number): SplitCss {
  let candidate = findCandidate(css, firstAt);
  let cursor = 0;
  let shadowStart = 0;
  let documentCss = '';
  let shadowCss = '';

  while (candidate !== -1) {
    // Move leading whitespace with a rule, but keep comments in the shadow.
    const whitespaceStart = cursor;
    const ruleStart = skipWhitespace(css, cursor);
    if (css[ruleStart] === '/' && css[ruleStart + 1] === '*') {
      cursor = skipComment(css, ruleStart);
    } else {
      const ruleEnd = findRuleEnd(css, ruleStart);
      if (ruleEnd === -1) break;

      if (
        ruleStart === candidate &&
        css[ruleEnd - 1] === '}' &&
        isDocumentRule(css, ruleStart)
      ) {
        shadowCss += css.slice(shadowStart, whitespaceStart);
        documentCss += css.slice(whitespaceStart, ruleEnd);
        shadowStart = ruleEnd;
      }
      cursor = ruleEnd;
    }

    // Reuse the candidate across rules to avoid searching the same suffix again.
    if (cursor > candidate) {
      candidate = findCandidate(css, css.indexOf('@', cursor));
    }
  }

  // Trim before joining so a long, untouched suffix can stay a slice.
  const prefix = shadowCss.trimStart();
  const suffix = css.slice(shadowStart).trimEnd();
  return {
    documentCss: documentCss.trim(),
    shadowCss: prefix && suffix ? prefix + suffix : (prefix || suffix).trim(),
  };
}

/** Look for a possible document rule, starting at the given `@` offset. */
function findCandidate(css: string, at: number): number {
  while (at !== -1) {
    const first = css[at + 1];
    if (first === 'f' || first === 'F') return at;
    if (first === 'p' || first === 'P') return at;
    if (first === '\\') return at; // Either name can start with an escape.
    at = css.indexOf('@', at + 1);
  }
  return -1;
}

const PROPERTY = '@property';
const FONT_FACE = '@font-face';
const DOCUMENT_RULE_NAME = /^(?:property|font-face)$/i;

function isDocumentRule(css: string, start: number): boolean {
  // Common spellings have a clear name boundary. Avoid decoding them.
  if (
    css.startsWith(PROPERTY, start) &&
    isWhitespace(css[start + PROPERTY.length])
  ) {
    return true;
  }
  if (css.startsWith(FONT_FACE, start)) {
    const next = css[start + FONT_FACE.length];
    if (next === '{' || isWhitespace(next)) return true;
  }

  // Check the full name for escapes and case variants without matching
  // longer names like @property-set.
  return DOCUMENT_RULE_NAME.test(decodeName(readName(css, start + 1)));
}

// Each match consumes one character. Look ahead for comment starts and
// url(, including names with an escape after the u or ur.
const BLOCK_MARKER = /[{}()[\]"'\\]|\/(?=\*)|u(?=rl\(|r?\\)/gi;
const RULE_MARKER = new RegExp(BLOCK_MARKER.source + '|;', 'gi');

/**
 * Return the offset just past a top-level semicolon or closing brace. Return -1
 * for an incomplete rule so the caller keeps the remaining CSS intact.
 */
function findRuleEnd(css: string, start: number): number {
  let depth = 0;
  let marker = RULE_MARKER;
  marker.lastIndex = start;

  while (marker.test(css)) {
    const offset = marker.lastIndex - 1;
    const ch = css[offset];
    if (ch === '/') {
      marker.lastIndex = skipComment(css, offset);
    } else if (ch === '"' || ch === "'") {
      marker.lastIndex = skipValue(css, offset + 1, ch);
    } else if (ch === '\\' || ch === 'u' || ch === 'U') {
      marker.lastIndex = skipNameOrUrl(css, offset);
    } else if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      if (depth === 1) {
        // Semicolons inside a block or function cannot end the rule.
        marker = BLOCK_MARKER;
        marker.lastIndex = offset + 1;
      }
    } else if (ch === ';') {
      return offset + 1;
    } else if (depth > 0) {
      // A closing brace ends the rule. A closing bracket or parenthesis
      // resumes the search for a top-level semicolon or block.
      depth--;
      if (depth > 0) continue;
      if (ch === '}') return offset + 1;
      marker = RULE_MARKER;
      marker.lastIndex = offset + 1;
    }
  }
  return -1;
}

function skipComment(css: string, start: number): number {
  const end = css.indexOf('*/', start + 2);
  return end === -1 ? css.length : end + 2;
}

const NAME_PREFIX = /[\w@#\u0080-\uFFFF-]/;
const URL_NAME = /^url$/i;

/**
 * Skip a CSS name, including any escaped delimiters. For an unquoted URL, also
 * skip its contents so literal braces and comment markers are harmless.
 */
function skipNameOrUrl(css: string, start: number): number {
  const name = css.startsWith('url(', start) ? 'url' : readName(css, start);
  if (!name) return start + 1;

  const end = start + name.length;
  if (css[end] !== '(') return end;
  // A suffix of a longer name, hash or at-keyword (e.g. #url) cannot start a URL.
  if (start > 0 && NAME_PREFIX.test(css[start - 1])) return end;
  if (name !== 'url' && !URL_NAME.test(decodeName(name))) return end;

  const valueStart = skipWhitespace(css, end + 1);
  // Leave the opening parenthesis and quoted string to the rule scanner.
  if (css[valueStart] === '"' || css[valueStart] === "'") return end;
  return skipValue(css, valueStart, ')');
}

/** Skip a string or unquoted URL, starting just after its opening delimiter. */
function skipValue(
  css: string,
  cursor: number,
  delimiter: '"' | "'" | ')',
): number {
  while (cursor < css.length) {
    const ch = css[cursor++];
    if (ch === delimiter) break;
    if (ch === '\\') {
      cursor += css[cursor] === '\r' && css[cursor + 1] === '\n' ? 2 : 1;
    } else if (
      delimiter !== ')' &&
      (ch === '\n' || ch === '\r' || ch === '\f')
    ) {
      // An unescaped newline ends a malformed CSS string.
      break;
    }
  }
  return cursor;
}

// A CSS escape can contain up to six hex digits and one trailing whitespace character.
const ESCAPE = /\\(?:([\da-f]{1,6})(?:\r\n|[ \t\r\n\f])?|([^\r\n\f]))/gi;
const NAME = new RegExp(
  String.raw`(?:[\w\u0080-\uFFFF-]|${ESCAPE.source})+`,
  'iy',
);

function readName(css: string, start: number): string {
  NAME.lastIndex = start;
  return NAME.test(css) ? css.slice(start, NAME.lastIndex) : '';
}

function decodeName(name: string): string {
  if (!name.includes('\\')) return name;
  return name.replace(ESCAPE, (_, hex, char) => {
    if (!hex) return char;
    const code = Number.parseInt(hex, 16);
    return code > 0x10ffff ? '\uFFFD' : String.fromCodePoint(code);
  });
}

function skipWhitespace(css: string, cursor: number): number {
  while (isWhitespace(css[cursor])) cursor++;
  return cursor;
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f';
}
