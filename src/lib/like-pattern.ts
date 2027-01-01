/** Escapes LIKE / ILIKE wildcards so user input matches literally (PostgreSQL's default escape character is a backslash). */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}
