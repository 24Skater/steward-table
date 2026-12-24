import { configProblems } from "@/lib/platform/church-host";

export function register() {
  for (const problem of configProblems()) console.error(`[church hosts] ${problem}`);
}
