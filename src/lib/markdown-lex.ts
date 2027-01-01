import { marked, type TokensList } from 'marked';

/**
 * marked's emphasis tokenizer is quadratic in runs of unmatched `*` / `_`
 * delimiters: a few thousand of them block the event loop for seconds. Fields
 * with more delimiters than this are shown as plain text instead of Markdown.
 */
export const MAX_MARKDOWN_EMPHASIS_DELIMITERS = 1000;

/** Lexes finding Markdown, or returns null when it must be shown as plain text. */
export function lexFindingMarkdown(text: string): TokensList | null {
  let delimiters = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if ((char === '*' || char === '_') && ++delimiters > MAX_MARKDOWN_EMPHASIS_DELIMITERS) {
      return null;
    }
  }
  return marked.lexer(text, { gfm: true });
}
