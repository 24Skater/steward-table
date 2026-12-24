/** No leading "//", no backslash and no control character. */
const UNSAFE = /^\/\/|[\\\p{Cc}]/u;

/**
 * A redirect target that a request supplied, or the fallback. Only a path on
 * this site is accepted, plain or percent-encoded.
 */
export function safePath(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) return fallback;
  try {
    const decoded = decodeURIComponent(value);
    // Dot segments can leave a path that starts "//", which reads as a host.
    const resolved = new URL(value, "http://here.invalid").pathname;
    return [value, decoded, resolved].some((form) => UNSAFE.test(form)) ? fallback : value;
  } catch {
    return fallback;
  }
}
