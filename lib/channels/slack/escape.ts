const ZWSP = "​";

/**
 * Make untrusted text safe to put in a Slack mrkdwn field.
 *
 * - `&`, `<`, `>` become entities, so `<!channel>`, `<@U123>`, `<#C123>`
 *   and `<https://x|label>` render as literal text instead of mentions or links.
 * - `@` is followed by a zero-width space so a bare `@channel` / `@here`
 *   can't trigger a broadcast if a client parses plain-text mentions.
 */
export function escapeMrkdwn(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, `@${ZWSP}`)
    .replace(/\r\n?/g, "\n");
}

/** Truncate on a code point boundary and mark the cut. */
export function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max - 1).join("") + "…";
}
