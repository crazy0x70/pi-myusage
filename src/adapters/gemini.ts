import { fetchJson } from "../http.ts";
import { defineAdapter, statusM } from "../types.ts";
import { googleUltraAdapter, parseGoogleCredential } from "./google-ultra.ts";

const MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";

export const geminiAdapter = defineAdapter({
  id: "gemini",
  label: "Gemini API",
  ids: ["gemini", "google", "google-ai-studio", "aistudio"],
  domains: ["generativelanguage.googleapis.com"],
  requireKey: false,
  async run({ target, signal, force, ok, unauthorized }) {
    const cred = parseGoogleCredential(target);
    if (cred?.isOAuth) return googleUltraAdapter.fetch({ target, signal, force });
    if (!cred?.accessToken) return unauthorized("No API key");
    const headers = { "x-goog-api-key": cred.accessToken, Accept: "application/json" };
    const data = await fetchJson<{ models?: unknown[] }>(MODELS_URL, { headers }, signal);
    const n = Array.isArray(data.models) ? data.models.length : 0;
    const metric = statusM("gemini-key", "Key", `valid · ${n} models`);
    return ok({ id: "gemini-key", label: "Gemini API", metrics: [metric] }, `Gemini key ok · ${n} models`);
  },
});
