import { GeminiProvider } from "../llm/gemini.js";
import { geminiOptions } from "../llm/index.js";
import type { LLMProvider } from "../llm/provider.js";
import { FixtureSearchProvider } from "./fixture.js";
import { GeminiSearchProvider } from "./gemini.js";
import { SerpApiSearchProvider, SerpApiSetupError } from "./serpapi.js";
import { getSerpClient, NO_KEY_MESSAGE } from "../serpapi/client.js";
import type { SearchProvider } from "./provider.js";

export type { SearchProvider, PeopleQuery } from "./provider.js";
export { PersonHit } from "./provider.js";
export { buildXrayQuery } from "./gemini.js";

/** Picks the people-search backend from SEARCH_PROVIDER: "fixture" (offline), "gemini" (live) or "serpapi" (live, no Gemini). */
export function getSearch(env: NodeJS.ProcessEnv = process.env, llm?: LLMProvider): SearchProvider {
  const choice = (env.SEARCH_PROVIDER ?? "fixture").toLowerCase();
  if (choice === "fixture") {
    return new FixtureSearchProvider(env.SEARCH_FIXTURE_PATH ?? "tests/fixtures/search_people.json");
  }
  if (choice === "gemini") {
    // Reuse the run's Gemini client when it has one, so usage is counted in one place.
    if (llm?.supportsGrounding) return new GeminiSearchProvider(llm);
    if (!env.GEMINI_API_KEY) throw new Error("SEARCH_PROVIDER=gemini but GEMINI_API_KEY is empty");
    return new GeminiSearchProvider(new GeminiProvider(geminiOptions(env, env.GEMINI_API_KEY)));
  }
  if (choice === "serpapi") {
    const client = getSerpClient(env);
    if (!client.keys().length) throw new SerpApiSetupError(`SEARCH_PROVIDER=serpapi: ${NO_KEY_MESSAGE}`);
    return new SerpApiSearchProvider(client);
  }
  throw new Error(`Unknown SEARCH_PROVIDER "${choice}". Use "fixture", "gemini" or "serpapi".`);
}
