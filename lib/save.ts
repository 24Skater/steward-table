/** Why a change was refused, in words for the person who asked for it. */
export function reasonFor(status: number, error?: string): string {
  if (status === 401) return "You are signed out. Sign in again.";
  if (status === 402) return "Your church's account is read-only or has no access to Table.";
  if (status === 403) return "You do not have permission to do this.";
  // Refused status changes arrive as "Invalid order transition: A -> B", which means nothing to a cook.
  if (status === 422 && error?.startsWith("Invalid")) {
    return "It has already changed. Reload the page.";
  }
  if (status < 500 && error) return `${error.replace(/\.$/, "")}.`;
  return "Something went wrong on the server. Try again.";
}

/** Null when the change was saved, otherwise a sentence that starts with `what`. */
export async function save(what: string, request: Promise<Response>): Promise<string | null> {
  try {
    const res = await request;
    if (res.ok) return null;
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    return `${what} ${reasonFor(res.status, data?.error)}`;
  } catch {
    return `${what} No answer from the server. Check your connection and try again.`;
  }
}
