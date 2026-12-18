import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';
import {
  CustomerBillingItem,
  MkulimaBillingService,
} from './mkulima-billing.service';

export type SearchMode = 'web' | 'x' | 'both';

export interface SearchSourceItem {
  title: string;
  url: string;
  snippet: string;
  sourceType: 'web' | 'x';
}

export interface MkulimaSearchResult {
  query: string;
  mode: SearchMode;
  isLiveSearch: true;
  answer: string;
  sources: SearchSourceItem[];
  conversation_id: string | null;
  billing: CustomerBillingItem | null;
}

export const SEARCH_PROVIDER = 'xai-search';
export const SEARCH_MODEL = 'grok-live-search';

@Injectable()
export class MkulimaSearchService {
  private readonly logger = new Logger(MkulimaSearchService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly billing: MkulimaBillingService,
  ) {}

  private apiKey(): string {
    return (
      this.config.get<string>('XAI_API_KEY') ||
      this.config.get<string>('AI_API_KEY') ||
      ''
    ).trim();
  }

  private baseUrl(): string {
    return (
      this.config.get<string>('AI_BASE_URL') || 'https://api.x.ai/v1'
    ).replace(/\/+$/, '');
  }

  private chatModel(): string {
    return this.config.get<string>('AI_MODEL') || 'grok-4';
  }

  isConfigured(): boolean {
    return (
      this.config.get<string>('AI_ASSISTANT_ENABLED') !== 'false' &&
      !!this.apiKey()
    );
  }

  /**
   * Perform live Web Search and/or X Search via xAI Responses API
   * (`web_search` / `x_search` tools). NEVER simulates live search from
   * model knowledge when unconfigured or when the provider fails.
   */
  async search(
    userId: string,
    input: {
      query: string;
      mode?: SearchMode;
      conversation_id?: string;
      idempotency_key?: string;
    },
  ): Promise<MkulimaSearchResult> {
    const query = (input.query ?? '').trim();
    if (!query || query.length > 2000) {
      throw new BadRequestException('Search query must be 1-2000 characters');
    }
    const mode: SearchMode =
      input.mode === 'x' || input.mode === 'both' ? input.mode : 'web';

    if (!this.isConfigured()) {
      throw new ServiceUnavailableException(
        'Live search provider is not configured. Set XAI_API_KEY to enable Web and X search.',
      );
    }

    // Mandatory Prepaid Payment Gate (separate xai-search pricing rule)
    const unitPricing = await this.billing.resolveProviderUnitPrice(
      SEARCH_PROVIDER,
      SEARCH_MODEL,
    );
    const estUsd = Math.max(0.01, (unitPricing?.unitCostUsd ?? 0.005) * 4);
    const estQuote = await this.billing.quote(
      estUsd,
      unitPricing?.serviceFeeRate,
    );

    const reservation = await this.billing.reserveForOperation({
      userId,
      idempotencyKey: input.idempotency_key,
      provider: SEARCH_PROVIDER,
      model: SEARCH_MODEL,
      conversationId: input.conversation_id ?? null,
      estimatedMaxChargeFarm: Math.max(
        this.billing.minBalance(),
        estQuote.charge_farm,
      ),
    });

    if (reservation.duplicate && reservation.existing_receipt) {
      return {
        query,
        mode,
        isLiveSearch: true,
        answer: '',
        sources: [],
        conversation_id: input.conversation_id ?? null,
        billing: reservation.existing_receipt,
      };
    }

    const tools: Array<{ type: string }> = [];
    if (mode === 'web' || mode === 'both') tools.push({ type: 'web_search' });
    if (mode === 'x' || mode === 'both') tools.push({ type: 'x_search' });

    const ctrl = new AbortController();
    const timeoutMs = Number(this.config.get<string>('AI_TIMEOUT_MS') ?? 45000);
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);

    try {
      const res = await fetch(`${this.baseUrl()}/responses`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey()}`,
        },
        body: JSON.stringify({
          model: this.chatModel(),
          input: [
            {
              role: 'system',
              content:
                'You are Mkulima Research Assistant. Use live search tools to answer with verified, current facts and cite sources clearly.',
            },
            { role: 'user', content: query },
          ],
          tools,
        }),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        this.logger.warn(
          `xAI live search failed: HTTP ${res.status} ${errBody.slice(0, 200)}`,
        );
        await this.billing.releaseReservation(
          reservation.reservation.id,
          'failed',
        );
        throw new HttpException(
          'Live search provider returned an error. Your wallet reservation was released.',
          HttpStatus.BAD_GATEWAY,
        );
      }

      const payload = (await res.json()) as Record<string, unknown>;
      const parsed = this.extractResponsesPayload(payload, mode);

      // Compute actual cost from provider ticks if available, otherwise separate xai-search unit price
      const rawUsage = payload.usage as Record<string, unknown> | undefined;
      const ticks = Number(rawUsage?.cost_in_usd_ticks ?? NaN);
      const searchUnitUsd = unitPricing?.unitCostUsd ?? 0.005;
      const actualCostUsd =
        Number.isFinite(ticks) && ticks > 0
          ? ticks / 1e10 + searchUnitUsd
          : searchUnitUsd;

      const settled = await this.billing.settleDirectCostReservation({
        reservationId: reservation.reservation.id,
        userId,
        provider: SEARCH_PROVIDER,
        model: SEARCH_MODEL,
        costUsd: actualCostUsd,
        serviceFeeRate: unitPricing?.serviceFeeRate,
        costSource:
          Number.isFinite(ticks) && ticks > 0
            ? 'provider'
            : unitPricing?.source,
        conversationId: input.conversation_id ?? null,
        reconciliationDetails: {
          mode,
          sources_count: parsed.sources.length,
        },
      });

      // Persist sourced summary into conversation if provided and owned by user
      if (input.conversation_id) {
        const conv = await this.prisma.ai_conversations.findFirst({
          where: { id: input.conversation_id, user_id: userId },
        });
        if (conv) {
          await this.prisma.ai_messages.create({
            data: {
              conversation_id: conv.id,
              user_id: userId,
              role: 'assistant',
              content: parsed.answer,
            },
          });
        }
      }

      return {
        query,
        mode,
        isLiveSearch: true,
        answer: parsed.answer,
        sources: parsed.sources,
        conversation_id: input.conversation_id ?? null,
        billing: settled.customer_receipt,
      };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      this.logger.warn(
        `Live search error: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new HttpException(
        'Live search could not be completed. Your wallet reservation was released.',
        HttpStatus.BAD_GATEWAY,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private extractResponsesPayload(
    payload: Record<string, unknown>,
    mode: SearchMode,
  ): { answer: string; sources: SearchSourceItem[] } {
    const answerParts: string[] = [];
    const sources: SearchSourceItem[] = [];
    const seenUrls = new Set<string>();

    const addSource = (
      url: unknown,
      title: unknown,
      snippet: unknown,
      fallbackType: 'web' | 'x',
    ) => {
      const cleanUrl = typeof url === 'string' ? url.trim() : '';
      if (!cleanUrl || seenUrls.has(cleanUrl)) return;
      seenUrls.add(cleanUrl);
      const isX =
        /https?:\/\/(www\.)?(x\.com|twitter\.com)\//i.test(cleanUrl) ||
        fallbackType === 'x';
      sources.push({
        title:
          typeof title === 'string' && title.trim()
            ? title.trim()
            : isX
              ? 'X Post'
              : cleanUrl,
        url: cleanUrl,
        snippet:
          typeof snippet === 'string' ? snippet.trim().slice(0, 320) : '',
        sourceType: isX ? 'x' : 'web',
      });
    };

    if (typeof payload.output_text === 'string' && payload.output_text.trim()) {
      answerParts.push(payload.output_text.trim());
    }

    const output = Array.isArray(payload.output) ? payload.output : [];
    for (const item of output) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const content = Array.isArray(obj.content) ? obj.content : [];
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (
          typeof p.text === 'string' &&
          p.text.trim() &&
          !answerParts.length
        ) {
          answerParts.push(p.text.trim());
        }
        const annotations = Array.isArray(p.annotations) ? p.annotations : [];
        for (const ann of annotations) {
          if (!ann || typeof ann !== 'object') continue;
          const a = ann as Record<string, unknown>;
          addSource(
            a.url ?? a.link,
            a.title,
            a.snippet ?? a.text,
            mode === 'x' ? 'x' : 'web',
          );
        }
      }
      const results = Array.isArray(obj.results) ? obj.results : [];
      for (const r of results) {
        if (!r || typeof r !== 'object') continue;
        const rr = r as Record<string, unknown>;
        addSource(
          rr.url ?? rr.link,
          rr.title,
          rr.snippet ?? rr.text ?? rr.content,
          typeof obj.type === 'string' && obj.type.includes('x_') ? 'x' : 'web',
        );
      }
    }

    const citations = Array.isArray(payload.citations) ? payload.citations : [];
    for (const c of citations) {
      if (typeof c === 'string') {
        addSource(c, c, '', mode === 'x' ? 'x' : 'web');
      } else if (c && typeof c === 'object') {
        const cc = c as Record<string, unknown>;
        addSource(cc.url, cc.title, cc.snippet, mode === 'x' ? 'x' : 'web');
      }
    }

    return {
      answer: answerParts.join('\n\n').trim(),
      sources,
    };
  }
}
