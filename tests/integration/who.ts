import { AsyncLocalStorage } from "node:async_hooks";

/** Which signed-in person a test request is from. */
export const asking = new AsyncLocalStorage<string>();
