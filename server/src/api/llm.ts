// One LLM client for every provider. Groq, Ollama and Gemini all expose an OpenAI-compatible
// endpoint, so switching provider is a base URL + model name, nothing else.
import OpenAI from 'openai';
import { config } from '../lib/config.js';

interface Preset { baseUrl: string; model: string; needsKey: boolean }

const PRESETS: Record<string, Preset> = {
  // Free tier, no card. Check the model list and your limits at console.groq.com.
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', needsKey: true },
  // Local, no key. `ollama pull qwen2.5:7b` first. From inside Docker, host.docker.internal reaches the host.
  ollama: { baseUrl: 'http://host.docker.internal:11434/v1', model: 'qwen2.5:7b', needsKey: false },
  // Free tier via Google AI Studio. Model IDs change often: copy the exact one from AI Studio into LLM_MODEL.
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'gemini-2.5-flash', needsKey: true },
  // Any other OpenAI-compatible server: set LLM_BASE_URL and LLM_MODEL.
  openai_compatible: { baseUrl: '', model: '', needsKey: false },
};

export function llmSettings() {
  const preset = PRESETS[config.llm.provider];
  if (!preset) throw new Error(`Unknown LLM_PROVIDER "${config.llm.provider}" (use groq, ollama, gemini or openai_compatible)`);
  const baseUrl = config.llm.baseUrl || preset.baseUrl;
  const model = config.llm.model || preset.model;
  if (!baseUrl || !model) throw new Error('LLM_BASE_URL and LLM_MODEL are required for this provider');
  if (preset.needsKey && !config.llm.apiKey) throw new Error(`LLM_API_KEY is required for provider ${config.llm.provider}`);
  return { provider: config.llm.provider, baseUrl, model };
}

let client: OpenAI | null = null;
export function llm(): OpenAI {
  if (!client) {
    const s = llmSettings();
    client = new OpenAI({ baseURL: s.baseUrl, apiKey: config.llm.apiKey || 'not-needed', timeout: config.llm.timeoutMs, maxRetries: 1 });
  }
  return client;
}

export interface Usage { prompt_tokens: number; completion_tokens: number }
export const zeroUsage = (): Usage => ({ prompt_tokens: 0, completion_tokens: 0 });

// Turns provider errors into something the user can act on, without leaking keys.
export function describeLlmError(err: unknown): { status: number; message: string } {
  const e = err as { status?: number; message?: string; code?: string };
  if (e?.status === 429) return { status: 429, message: 'The language model is rate limited right now (free tier). Please wait a few seconds and try again.' };
  if (e?.status === 401 || e?.status === 403) return { status: 502, message: 'The language model rejected the API key. Check LLM_API_KEY on the server.' };
  if (e?.code === 'ECONNREFUSED' || /ECONNREFUSED|fetch failed/i.test(e?.message ?? '')) {
    return { status: 502, message: 'The language model is not reachable. If you use Ollama, make sure it is running.' };
  }
  if (/timed? ?out/i.test(e?.message ?? '')) return { status: 504, message: 'The language model took too long to answer. Please try again.' };
  return { status: 502, message: `The language model returned an error: ${(e?.message ?? 'unknown').slice(0, 200)}` };
}
