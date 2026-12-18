import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiProvider, ChatMessage, ProviderUsage } from './ai-provider';
import {
  CustomerBillingItem,
  MkulimaBillingService,
} from './mkulima-billing.service';

export type CodingAction =
  | 'generate'
  | 'debug'
  | 'review'
  | 'refactor'
  | 'architecture'
  | 'api'
  | 'database'
  | 'tests'
  | 'docs';

const CODING_SYSTEM_PROMPTS: Record<CodingAction, string> = {
  generate:
    'You are Mkulima Coding Agent. Write clean, production-grade, well-typed code with clear explanations.',
  debug:
    'You are Mkulima Coding Agent. Diagnose the root cause clearly and provide a minimal, safe fix.',
  review:
    'You are Mkulima Coding Agent. Perform a thorough code review covering correctness, security, edge cases, and maintainability.',
  refactor:
    'You are Mkulima Coding Agent. Refactor the code to improve clarity, modularity, and safety without changing external behavior.',
  architecture:
    'You are Mkulima Coding Agent. Design a scalable, modular software architecture with clear boundaries and trade-offs.',
  api: 'You are Mkulima Coding Agent. Design clean, secure REST/GraphQL APIs with validation, auth, and error contracts.',
  database:
    'You are Mkulima Coding Agent. Design normalized, indexed database schemas and safe, reversible migrations.',
  tests:
    'You are Mkulima Coding Agent. Write thorough unit and integration tests covering happy paths, edge cases, and failure modes.',
  docs: 'You are Mkulima Coding Agent. Write clear, accurate technical documentation, usage examples, and API references.',
};

@Injectable()
export class MkulimaCodingService {
  private readonly logger = new Logger(MkulimaCodingService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly provider: AiProvider,
    private readonly billing: MkulimaBillingService,
  ) {}

  sandboxUrl(): string {
    return (this.config.get<string>('MKULIMA_SANDBOX_URL') || '').trim();
  }

  /**
   * Prepaid Grok-backed Coding Agent workflows: code generation, debugging,
   * review, refactoring, architecture, API, database design, tests, and docs.
   */
  async assist(
    userId: string,
    input: {
      action?: CodingAction;
      prompt: string;
      code?: string;
      language?: string;
      conversation_id?: string;
      idempotency_key?: string;
    },
  ): Promise<{
    action: CodingAction;
    language: string | null;
    reply: string;
    billing: CustomerBillingItem | null;
  }> {
    const prompt = (input.prompt ?? '').trim();
    if (!prompt || prompt.length > 16000) {
      throw new BadRequestException('Prompt must be 1-16000 characters');
    }
    const action: CodingAction =
      input.action && input.action in CODING_SYSTEM_PROMPTS
        ? input.action
        : 'generate';
    const model = this.provider.model();

    const fullUserMessage = [
      input.language ? `Language: ${input.language}` : null,
      prompt,
      input.code
        ? `\n\`\`\`${input.language ?? ''}\n${input.code.slice(0, 24000)}\n\`\`\``
        : null,
    ]
      .filter(Boolean)
      .join('\n\n');

    const reservation = await this.billing.reserveForOperation({
      userId,
      idempotencyKey: input.idempotency_key,
      model,
      provider: 'xai',
      conversationId: input.conversation_id ?? null,
      promptChars: fullUserMessage.length + 300,
    });

    if (reservation.duplicate && reservation.existing_receipt) {
      return {
        action,
        language: input.language ?? null,
        reply: '',
        billing: reservation.existing_receipt,
      };
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: CODING_SYSTEM_PROMPTS[action] },
      { role: 'user', content: fullUserMessage },
    ];

    try {
      const resp = await this.provider.complete(messages, [], { model });
      const usages: ProviderUsage[] = resp.usage
        ? [resp.usage]
        : [
            {
              model,
              prompt_tokens: Math.ceil(fullUserMessage.length / 4),
              cached_tokens: 0,
              output_tokens: Math.ceil((resp.content ?? '').length / 4),
              cost_usd: null,
            },
          ];

      const settled = await this.billing.settleReservation({
        reservationId: reservation.reservation.id,
        userId,
        usages,
        conversationId: input.conversation_id ?? null,
      });

      return {
        action,
        language: input.language ?? null,
        reply: resp.content ?? '',
        billing: settled.customer_receipt,
      };
    } catch (err) {
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      if (err instanceof HttpException) throw err;
      this.logger.warn(
        `Coding assist failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new HttpException(
        'Coding assistant request failed. Your wallet reservation was released.',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  /**
   * Isolated code execution adapter.
   * NEVER executes untrusted code on the production FARM backend.
   * Requires an external isolated sandbox runner configured via `MKULIMA_SANDBOX_URL`.
   */
  async executeInSandbox(
    userId: string,
    input: {
      language: string;
      code: string;
      stdin?: string;
      timeout_ms?: number;
    },
  ): Promise<{
    executed: boolean;
    language: string;
    stdout: string;
    stderr: string;
    exit_code: number;
  }> {
    const language = (input.language ?? '').trim().toLowerCase();
    const code = input.code ?? '';
    if (!language || !code.trim()) {
      throw new BadRequestException('Both language and code are required');
    }
    if (code.length > 64000) {
      throw new BadRequestException('Code payload exceeds 64 KB limit');
    }

    const url = this.sandboxUrl();
    if (!url) {
      throw new ServiceUnavailableException({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'MKULIMA_SANDBOX_UNCONFIGURED',
        message:
          'Isolated code execution sandbox is not configured (MKULIMA_SANDBOX_URL). Untrusted code is never executed on the production FARM backend.',
      });
    }

    const apiKey = (
      this.config.get<string>('MKULIMA_SANDBOX_API_KEY') || ''
    ).trim();
    const timeoutMs = Math.min(
      30000,
      Math.max(1000, input.timeout_ms ?? 10000),
    );
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs + 2000);

    try {
      const res = await fetch(`${url.replace(/\/+$/, '')}/execute`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          'x-mkulima-user-id': userId,
        },
        body: JSON.stringify({
          language,
          code,
          stdin: input.stdin ?? '',
          timeout_ms: timeoutMs,
        }),
      });

      if (!res.ok) {
        throw new HttpException(
          `Isolated sandbox returned HTTP ${res.status}`,
          HttpStatus.BAD_GATEWAY,
        );
      }

      const data = (await res.json()) as {
        stdout?: string;
        stderr?: string;
        exit_code?: number;
      };
      return {
        executed: true,
        language,
        stdout: String(data.stdout ?? ''),
        stderr: String(data.stderr ?? ''),
        exit_code: Number(data.exit_code ?? 0),
      };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new HttpException(
        'Isolated sandbox execution failed',
        HttpStatus.BAD_GATEWAY,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
