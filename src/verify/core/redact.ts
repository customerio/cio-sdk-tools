/**
 * A device token cut to its first 12 characters, as everywhere else in the output: a traced
 * command or a retained log carries the whole token, and both are what gets pasted into a
 * ticket. The send's `"to"`, a `token=` value from the SDK's own state line, an FCM token
 * (`<id>:APA91b…`) and any long run of hex (an APNs token) anywhere else.
 */
export function redactTokens(text: string): string {
  const cut = (value: string) => `${value.slice(0, 12)}…`;
  return text
    .replace(/("to":")([^"]{12})[^"]{8,}"/g, '$1$2…"')
    .replace(/\b[A-Za-z0-9_-]{11,}:APA91b[A-Za-z0-9_-]{20,}/g, (token) =>
      cut(token)
    )
    .replace(
      /\b((?:[A-Za-z]+[-_])*[Tt]oken=)([^\s,}|]{13,})/g,
      (_all, key: string, value: string) => `${key}${cut(value)}`
    )
    .replace(/\b([0-9a-fA-F]{12})[0-9a-fA-F]{28,}\b/g, '$1…');
}
