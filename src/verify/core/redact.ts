/**
 * A device token cut to its first 12 characters, as everywhere else in the output: a traced
 * command or a retained log carries the whole token, and both are what gets pasted into a
 * ticket. The send's `"to"`, a `token=` value from the SDK's own state line, an FCM token
 * (`<id>:APA91b…`), a Firebase Installation ID the SDK logs under its label (`device token:
 * <id>`, `device token <id>`, `deviceToken=<id>`, `cioDeliveryToken=<id>`) and any long run of hex (an APNs token) anywhere else.
 */
export function redactTokens(text: string): string {
  const cut = (value: string) => `${value.slice(0, 12)}…`;
  return (
    text
      .replace(/("to":")([^"]{12})[^"]{8,}"/g, '$1$2…"')
      .replace(/\b[A-Za-z0-9_-]{11,}:APA91b[A-Za-z0-9_-]{20,}/g, (token) =>
        cut(token)
      )
      .replace(
        /\b((?:[A-Za-z]+[-_])*[A-Za-z]*[Tt]oken=)([^\s,}|]{13,})/g,
        (_all, key: string, value: string) => `${key}${cut(value)}`
      )
      .replace(
        /\b([Dd]evice [Tt]oken: )([A-Za-z0-9_-]{13,})/g,
        (_all, key: string, value: string) => `${key}${cut(value)}`
      )
      // The iOS SDK's delivery line has no colon (`delivery id <id> device token <id>`), so a
      // longer run is required there: an ordinary word after "device token" is never 20 long.
      .replace(
        /\b([Dd]evice [Tt]oken )([A-Za-z0-9_-]{20,})/g,
        (_all, key: string, value: string) => `${key}${cut(value)}`
      )
      .replace(/\b([0-9a-fA-F]{12})[0-9a-fA-F]{28,}\b/g, '$1…')
  );
}
