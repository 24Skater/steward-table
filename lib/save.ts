const NO_ANSWER = "No answer from the server. Check your connection and try again.";
const SERVER_FAILED = "Something went wrong on the server. Reload the page before trying again.";

/** Why a change was refused, in words for the person who asked for it. */
export function reasonFor(status: number, error?: string): string {
  if (status === 401) return "You are signed out. Sign in again.";
  if (status === 402) return "Your church's account is read-only or has no access to Table.";
  // A bare word from the route says less than this does; a sentence of its own says more.
  if (status === 403 && (!error || error === "Forbidden" || error === "No active membership")) {
    return "You do not have permission to do this.";
  }
  // Refused status changes arrive as "Invalid order transition: A -> B", which means nothing to a cook.
  if (status === 422 && error?.startsWith("Invalid order transition")) {
    return "It has already changed. Reload the page.";
  }
  if (error && error !== "Internal server error") return `${error.replace(/\.$/, "")}.`;
  return SERVER_FAILED;
}

/** The sentence for a refused response, starting with `what`. */
export async function refusal(what: string, res: Response): Promise<string> {
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  return `${what} ${reasonFor(res.status, data?.error)}`;
}

/** The sentence for a server action that threw instead of answering. */
export function actionFailed(error: unknown): string {
  if (error instanceof TypeError) return NO_ANSWER;
  // Production replaces a thrown message and marks the error with a digest.
  if (error instanceof Error && !("digest" in error)) return error.message;
  return SERVER_FAILED;
}

/** Null when the change was saved, otherwise a sentence that starts with `what`. */
export async function save(what: string, request: Promise<Response>): Promise<string | null> {
  try {
    const res = await request;
    return res.ok ? null : await refusal(what, res);
  } catch {
    return `${what} ${NO_ANSWER}`;
  }
}
