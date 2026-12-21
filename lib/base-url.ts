/**
 * The one rule for a base URL the user types (popup, bench): it must parse and use https, so an API key never
 * travels in clear text. Only `https://*\/*` is an optional host permission, so no other scheme could be granted.
 */
export function secureOriginOf(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || !url.host) return undefined;
  return url.origin;
}
