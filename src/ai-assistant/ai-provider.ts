import {
  Injectable,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: {
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** Raw token usage reported by the provider for one completion (OpenAI-compatible shape). */
export interface ProviderUsage {
  model: string;
  prompt_tokens: number;
  cached_tokens: number;
  /** Billable output tokens, including reasoning tokens when the provider reports them separately. */
  output_tokens: number;
  /** Provider-reported cost in USD when available (xAI: cost_in_usd_ticks / 1e10). */
  cost_usd: number | null;
}

export type StreamChunk =
  | { type: 'delta'; content: string }
  | { type: 'usage'; usage: ProviderUsage }
  | { type: 'done'; content: string; usage: ProviderUsage | null };

/** Normalise an OpenAI-compatible `usage` object. Returns null when absent. */
export function parseUsage(raw: unknown, model: string): ProviderUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const prompt = n(u.prompt_tokens);
  const completion = n(u.completion_tokens);
  const completionDetails = u.completion_tokens_details as
    | Record<string, unknown>
    | undefined;
  const promptDetails = u.prompt_tokens_details as
    | Record<string, unknown>
    | undefined;
  const reasoning = n(completionDetails?.reasoning_tokens);
  const total = n(u.total_tokens);
  // Some providers count reasoning inside completion_tokens, others separately;
  // total_tokens tells us which.
  const separateReasoning =
    reasoning > 0 && total >= prompt + completion + reasoning;
  const ticks = u.cost_in_usd_ticks;
  return {
    model,
    prompt_tokens: prompt,
    cached_tokens: n(promptDetails?.cached_tokens),
    output_tokens: completion + (separateReasoning ? reasoning : 0),
    cost_usd:
      ticks !== undefined && ticks !== null && Number.isFinite(Number(ticks))
        ? Number(ticks) / 1e10
        : null,
  };
}

export type CompletionResult = ChatMessage & { usage?: ProviderUsage | null };

export const AI_DEFAULT_BASE_URL = 'https://api.x.ai/v1';
export const AI_DEFAULT_MODEL = 'grok-4.3';

/**
 * Provider-agnostic client for any OpenAI-compatible /chat/completions endpoint
 * (xAI Grok by default: https://api.x.ai/v1, grok-4.3).
 * Accepts AI_API_KEY or XAI_API_KEY; requires AI_ASSISTANT_ENABLED=true.
 */
@Injectable()
export class AiProvider {
  private readonly logger = new Logger(AiProvider.name);
  constructor(private readonly config: ConfigService) {}

  private apiKey(): string | undefined {
    return (
      this.config.get<string>('AI_API_KEY') ||
      this.config.get<string>('XAI_API_KEY')
    );
  }

  private baseUrl(): string {
    return (
      this.config.get<string>('AI_BASE_URL') || AI_DEFAULT_BASE_URL
    ).replace(/\/+$/, '');
  }

  isConfigured(): boolean {
    return (
      this.config.get<string>('AI_ASSISTANT_ENABLED') === 'true' &&
      !!this.apiKey()
    );
  }

  model(override?: string): string {
    return (
      override?.trim() ||
      this.config.get<string>('AI_MODEL') ||
      AI_DEFAULT_MODEL
    );
  }

  async complete(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts?: { model?: string; temperature?: number },
  ): Promise<CompletionResult> {
    if (!this.isConfigured())
      throw new ServiceUnavailableException('AI assistant is not enabled');
    const base = this.baseUrl();
    const model = this.model(opts?.model);
    const timeoutMs = Number(this.config.get<string>('AI_TIMEOUT_MS') ?? 30000);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const payload: Record<string, unknown> = {
        model,
        messages,
        temperature: opts?.temperature ?? 0.2,
      };
      if (tools.length > 0) {
        payload.tools = tools;
        payload.tool_choice = 'auto';
      }
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey()}`,
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        this.logger.warn(`AI provider HTTP ${res.status}`);
        throw new ServiceUnavailableException(
          'Mkulima could not complete that request. Please try again shortly.',
        );
      }
      const data = (await res.json()) as {
        choices?: { message?: ChatMessage }[];
        usage?: unknown;
        model?: string;
      };
      const msg = data.choices?.[0]?.message;
      if (!msg)
        throw new ServiceUnavailableException(
          'Mkulima did not return a reply. Please try again shortly.',
        );
      return {
        role: 'assistant',
        content: msg.content ?? null,
        tool_calls: msg.tool_calls,
        usage: parseUsage(data.usage, data.model || model),
      };
    } catch (e) {
      if (e instanceof ServiceUnavailableException) throw e;
      this.logger.warn(`AI provider request failed: ${(e as Error).name}`);
      throw new ServiceUnavailableException(
        'Mkulima is temporarily unavailable. Please try again shortly.',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Real SSE streaming completion against xAI Grok (/chat/completions with
   * stream: true and stream_options.include_usage: true).
   */
  async *streamComplete(
    messages: ChatMessage[],
    opts?: { model?: string; temperature?: number; signal?: AbortSignal },
  ): AsyncGenerator<StreamChunk> {
    if (!this.isConfigured())
      throw new ServiceUnavailableException('AI assistant is not enabled');
    const base = this.baseUrl();
    const model = this.model(opts?.model);
    const timeoutMs = Number(
      this.config.get<string>('AI_STREAM_TIMEOUT_MS') ??
        this.config.get<string>('AI_TIMEOUT_MS') ??
        60000,
    );
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onExternalAbort = () => ctrl.abort();
    opts?.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          authorization: `Bearer ${this.apiKey()}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: opts?.temperature ?? 0.2,
          stream: true,
          stream_options: { include_usage: true },
        }),
      });
      if (!res.ok || !res.body) {
        this.logger.warn(`AI streaming provider HTTP ${res.status}`);
        throw new ServiceUnavailableException(
          'Mkulima could not stream that response. Please try again shortly.',
        );
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let fullContent = '';
      let finalUsage: ProviderUsage | null = null;
      let resolvedModel = model;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          let parsed: {
            model?: string;
            choices?: { delta?: { content?: string | null } }[];
            usage?: unknown;
          };
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }
          if (parsed.model) resolvedModel = parsed.model;
          const delta = parsed.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta.length > 0) {
            fullContent += delta;
            yield { type: 'delta', content: delta };
          }
          if (parsed.usage) {
            const parsedUsage = parseUsage(parsed.usage, resolvedModel);
            if (parsedUsage) {
              finalUsage = parsedUsage;
              yield { type: 'usage', usage: parsedUsage };
            }
          }
        }
      }

      yield { type: 'done', content: fullContent, usage: finalUsage };
    } catch (e) {
      if (e instanceof ServiceUnavailableException) throw e;
      this.logger.warn(`AI streaming request failed: ${(e as Error).name}`);
      throw new ServiceUnavailableException(
        'Mkulima streaming is temporarily unavailable. Please try again shortly.',
      );
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
