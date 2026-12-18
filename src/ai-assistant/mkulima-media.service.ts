import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';
import {
  CustomerBillingItem,
  MkulimaBillingService,
} from './mkulima-billing.service';

export const IMAGE_PROVIDER = 'xai-image';
export const IMAGE_MODEL = 'grok-2-image';
export const VIDEO_PROVIDER = 'xai-video';
export const VIDEO_MODEL = 'grok-imagine-video';

export interface MkGenerationRow {
  id: string;
  user_id: string;
  conversation_id: string | null;
  task_id: string | null;
  media_type: string;
  provider: string;
  model: string;
  provider_job_id: string | null;
  prompt: string;
  status: string;
  output_url: string | null;
  file_id: string | null;
  reservation_id: string | null;
  billing_record_id: string | null;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class MkulimaMediaService {
  private readonly logger = new Logger(MkulimaMediaService.name);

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

  private videoApiUrl(): string {
    return (
      this.config.get<string>('MKULIMA_VIDEO_API_URL') ||
      `${this.baseUrl()}/videos/generations`
    ).trim();
  }

  private videoEnabled(): boolean {
    if (this.config.get<string>('MKULIMA_VIDEO_ENABLED') === 'false') {
      return false;
    }
    return !!(
      this.config.get<string>('MKULIMA_VIDEO_API_KEY') || this.apiKey()
    );
  }

  private videoApiKey(): string {
    return (
      this.config.get<string>('MKULIMA_VIDEO_API_KEY') || this.apiKey()
    ).trim();
  }

  private prismaAny() {
    return this.prisma as unknown as {
      mk_generations: {
        create: (a: unknown) => Promise<MkGenerationRow>;
        findMany: (a: unknown) => Promise<MkGenerationRow[]>;
        findFirst: (a: unknown) => Promise<MkGenerationRow | null>;
        update: (a: unknown) => Promise<MkGenerationRow>;
      };
      mk_files: {
        findFirst: (a: unknown) => Promise<{
          id: string;
          user_id: string;
          filename: string;
          mime_type: string;
        } | null>;
      };
    };
  }

  /**
   * Generate or edit an image using xAI Grok Imagine (`grok-2-image`),
   * gated by the Mandatory Prepaid FARM Wallet Gate using `xai-image` pricing.
   */
  async generateImage(
    userId: string,
    input: {
      prompt: string;
      conversation_id?: string;
      reference_file_id?: string;
      aspect_ratio?: string;
      idempotency_key?: string;
    },
  ): Promise<{
    generation: MkGenerationRow;
    billing: CustomerBillingItem | null;
  }> {
    const prompt = (input.prompt ?? '').trim();
    if (!prompt || prompt.length > 2000) {
      throw new BadRequestException('Image prompt must be 1-2000 characters');
    }

    if (!this.apiKey()) {
      throw new ServiceUnavailableException(
        'Image generation provider is not configured. Set XAI_API_KEY to enable Image Agent.',
      );
    }

    // Enforce user isolation on optional reference file
    if (input.reference_file_id) {
      const ref = await this.prismaAny().mk_files.findFirst({
        where: { id: input.reference_file_id, user_id: userId },
      });
      if (!ref) {
        throw new NotFoundException('Reference image file not found');
      }
    }

    const unitPricing = await this.billing.resolveProviderUnitPrice(
      IMAGE_PROVIDER,
      IMAGE_MODEL,
    );
    const unitUsd = unitPricing?.unitCostUsd ?? 0.07;
    const estQuote = await this.billing.quote(
      unitUsd,
      unitPricing?.serviceFeeRate,
    );

    const reservation = await this.billing.reserveForOperation({
      userId,
      idempotencyKey: input.idempotency_key,
      provider: IMAGE_PROVIDER,
      model: IMAGE_MODEL,
      conversationId: input.conversation_id ?? null,
      estimatedMaxChargeFarm: Math.max(
        this.billing.minBalance(),
        estQuote.charge_farm,
      ),
    });

    const job = await this.prismaAny().mk_generations.create({
      data: {
        user_id: userId,
        conversation_id: input.conversation_id ?? null,
        media_type: 'image',
        provider: IMAGE_PROVIDER,
        model: IMAGE_MODEL,
        prompt,
        status: 'processing',
        reservation_id: reservation.reservation.id,
      },
    });

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      const res = await fetch(`${this.baseUrl()}/images/generations`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey()}`,
        },
        body: JSON.stringify({
          model: IMAGE_MODEL,
          prompt,
          n: 1,
          response_format: 'url',
          ...(input.aspect_ratio ? { aspect_ratio: input.aspect_ratio } : {}),
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        this.logger.warn(
          `Image generation failed: HTTP ${res.status} ${errText.slice(0, 200)}`,
        );
        await this.billing.releaseReservation(
          reservation.reservation.id,
          'failed',
        );
        await this.prismaAny().mk_generations.update({
          where: { id: job.id },
          data: {
            status: 'failed',
            error_message: `Provider returned HTTP ${res.status}`,
          },
        });
        throw new HttpException(
          'Image generation failed. Your wallet reservation was released.',
          HttpStatus.BAD_GATEWAY,
        );
      }

      const body = (await res.json()) as {
        data?: Array<{
          url?: string;
          b64_json?: string;
          revised_prompt?: string;
        }>;
        id?: string;
      };
      const first = body.data?.[0];
      const outputUrl = first?.url
        ? first.url
        : first?.b64_json
          ? `data:image/png;base64,${first.b64_json}`
          : null;

      if (!outputUrl) {
        await this.billing.releaseReservation(
          reservation.reservation.id,
          'failed',
        );
        await this.prismaAny().mk_generations.update({
          where: { id: job.id },
          data: {
            status: 'failed',
            error_message: 'Provider returned no image',
          },
        });
        throw new HttpException(
          'Image provider returned an empty response. Your reservation was released.',
          HttpStatus.BAD_GATEWAY,
        );
      }

      const settled = await this.billing.settleDirectCostReservation({
        reservationId: reservation.reservation.id,
        userId,
        provider: IMAGE_PROVIDER,
        model: IMAGE_MODEL,
        costUsd: unitUsd,
        serviceFeeRate: unitPricing?.serviceFeeRate,
        costSource: unitPricing?.source,
        conversationId: input.conversation_id ?? null,
        reconciliationDetails: {
          generation_id: job.id,
          media_type: 'image',
        },
      });

      const updated = await this.prismaAny().mk_generations.update({
        where: { id: job.id },
        data: {
          status: 'completed',
          provider_job_id: body.id ?? null,
          output_url: outputUrl,
          billing_record_id:
            typeof settled.record.id === 'string' ? settled.record.id : null,
        },
      });

      return { generation: updated, billing: settled.customer_receipt };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      await this.prismaAny()
        .mk_generations.update({
          where: { id: job.id },
          data: {
            status: 'failed',
            error_message: err instanceof Error ? err.message : String(err),
          },
        })
        .catch(() => undefined);
      throw new HttpException(
        'Image generation could not be completed. Your reservation was released.',
        HttpStatus.BAD_GATEWAY,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Start a text-to-video or image-to-video generation job. Persists
   * `provider_job_id` and `reservation_id` so long-running video jobs can be
   * polled safely and settled/released once complete.
   */
  async generateVideo(
    userId: string,
    input: {
      prompt: string;
      conversation_id?: string;
      reference_file_id?: string;
      duration_seconds?: number;
      idempotency_key?: string;
    },
  ): Promise<{
    generation: MkGenerationRow;
    billing: CustomerBillingItem | null;
  }> {
    const prompt = (input.prompt ?? '').trim();
    if (!prompt || prompt.length > 2000) {
      throw new BadRequestException('Video prompt must be 1-2000 characters');
    }

    if (!this.videoEnabled()) {
      throw new ServiceUnavailableException(
        'Video generation provider is not configured. Set XAI_API_KEY or MKULIMA_VIDEO_API_URL to enable Video Agent.',
      );
    }

    if (input.reference_file_id) {
      const ref = await this.prismaAny().mk_files.findFirst({
        where: { id: input.reference_file_id, user_id: userId },
      });
      if (!ref) {
        throw new NotFoundException('Reference file not found');
      }
    }

    const unitPricing = await this.billing.resolveProviderUnitPrice(
      VIDEO_PROVIDER,
      VIDEO_MODEL,
    );
    const unitUsd = unitPricing?.unitCostUsd ?? 0.5;
    const estQuote = await this.billing.quote(
      unitUsd,
      unitPricing?.serviceFeeRate,
    );

    const reservation = await this.billing.reserveForOperation({
      userId,
      idempotencyKey: input.idempotency_key,
      provider: VIDEO_PROVIDER,
      model: VIDEO_MODEL,
      conversationId: input.conversation_id ?? null,
      estimatedMaxChargeFarm: Math.max(
        this.billing.minBalance(),
        estQuote.charge_farm,
      ),
    });

    const job = await this.prismaAny().mk_generations.create({
      data: {
        user_id: userId,
        conversation_id: input.conversation_id ?? null,
        media_type: 'video',
        provider: VIDEO_PROVIDER,
        model: VIDEO_MODEL,
        prompt,
        status: 'queued',
        reservation_id: reservation.reservation.id,
      },
    });

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45000);
    try {
      const res = await fetch(this.videoApiUrl(), {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.videoApiKey()}`,
        },
        body: JSON.stringify({
          model: VIDEO_MODEL,
          prompt,
          ...(input.duration_seconds
            ? { duration: Math.min(15, Math.max(3, input.duration_seconds)) }
            : {}),
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        this.logger.warn(
          `Video generation failed: HTTP ${res.status} ${errText.slice(0, 200)}`,
        );
        await this.billing.releaseReservation(
          reservation.reservation.id,
          'failed',
        );
        await this.prismaAny().mk_generations.update({
          where: { id: job.id },
          data: {
            status: 'failed',
            error_message: `Video provider unavailable (HTTP ${res.status})`,
          },
        });
        throw new HttpException(
          'Video generation provider is currently unavailable. Your wallet reservation was released.',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }

      const body = (await res.json()) as {
        id?: string;
        request_id?: string;
        status?: string;
        url?: string;
        video?: { url?: string };
      };
      const providerJobId = body.id ?? body.request_id ?? null;
      const immediateUrl = body.url ?? body.video?.url ?? null;

      if (immediateUrl) {
        const settled = await this.billing.settleDirectCostReservation({
          reservationId: reservation.reservation.id,
          userId,
          provider: VIDEO_PROVIDER,
          model: VIDEO_MODEL,
          costUsd: unitUsd,
          serviceFeeRate: unitPricing?.serviceFeeRate,
          costSource: unitPricing?.source,
          conversationId: input.conversation_id ?? null,
          reconciliationDetails: {
            generation_id: job.id,
            media_type: 'video',
          },
        });
        const completed = await this.prismaAny().mk_generations.update({
          where: { id: job.id },
          data: {
            status: 'completed',
            provider_job_id: providerJobId,
            output_url: immediateUrl,
            billing_record_id:
              typeof settled.record.id === 'string' ? settled.record.id : null,
          },
        });
        return { generation: completed, billing: settled.customer_receipt };
      }

      const processing = await this.prismaAny().mk_generations.update({
        where: { id: job.id },
        data: {
          status: 'processing',
          provider_job_id: providerJobId,
        },
      });
      return { generation: processing, billing: null };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      await this.prismaAny()
        .mk_generations.update({
          where: { id: job.id },
          data: {
            status: 'failed',
            error_message: err instanceof Error ? err.message : String(err),
          },
        })
        .catch(() => undefined);
      throw new HttpException(
        'Video generation could not be started. Your wallet reservation was released.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  listGenerations(userId: string, mediaType?: string) {
    return this.prismaAny().mk_generations.findMany({
      where: {
        user_id: userId,
        ...(mediaType === 'image' || mediaType === 'video'
          ? { media_type: mediaType }
          : {}),
      },
      orderBy: { created_at: 'desc' },
      take: 50,
    });
  }

  async getGeneration(
    userId: string,
    id: string,
  ): Promise<{
    generation: MkGenerationRow;
    billing: CustomerBillingItem | null;
  }> {
    const row = await this.prismaAny().mk_generations.findFirst({
      where: { id, user_id: userId },
    });
    if (!row) throw new NotFoundException('Generation job not found');

    // Poll provider status for in-flight video jobs
    if (
      row.media_type === 'video' &&
      (row.status === 'queued' || row.status === 'processing') &&
      row.provider_job_id &&
      this.videoEnabled()
    ) {
      try {
        const res = await fetch(
          `${this.videoApiUrl()}/${encodeURIComponent(row.provider_job_id)}`,
          {
            method: 'GET',
            headers: { authorization: `Bearer ${this.videoApiKey()}` },
          },
        );
        if (res.ok) {
          const body = (await res.json()) as {
            status?: string;
            url?: string;
            video?: { url?: string };
            error?: string;
          };
          const outUrl = body.url ?? body.video?.url ?? null;
          if (
            outUrl ||
            body.status === 'completed' ||
            body.status === 'succeeded'
          ) {
            let billingItem: CustomerBillingItem | null = null;
            let billingRecId = row.billing_record_id;
            if (row.reservation_id && !row.billing_record_id) {
              const unitPricing = await this.billing.resolveProviderUnitPrice(
                VIDEO_PROVIDER,
                VIDEO_MODEL,
              );
              const settled = await this.billing.settleDirectCostReservation({
                reservationId: row.reservation_id,
                userId,
                provider: VIDEO_PROVIDER,
                model: VIDEO_MODEL,
                costUsd: unitPricing?.unitCostUsd ?? 0.5,
                serviceFeeRate: unitPricing?.serviceFeeRate,
                costSource: unitPricing?.source,
                conversationId: row.conversation_id,
                reconciliationDetails: { generation_id: row.id },
              });
              billingItem = settled.customer_receipt;
              billingRecId =
                typeof settled.record.id === 'string'
                  ? settled.record.id
                  : null;
            }
            const updated = await this.prismaAny().mk_generations.update({
              where: { id: row.id },
              data: {
                status: 'completed',
                output_url: outUrl,
                billing_record_id: billingRecId,
              },
            });
            return { generation: updated, billing: billingItem };
          }
          if (body.status === 'failed' || body.status === 'canceled') {
            if (row.reservation_id) {
              await this.billing
                .releaseReservation(row.reservation_id, 'failed')
                .catch(() => undefined);
            }
            const updated = await this.prismaAny().mk_generations.update({
              where: { id: row.id },
              data: {
                status: 'failed',
                error_message: body.error ?? 'Video generation failed',
              },
            });
            return { generation: updated, billing: null };
          }
        }
      } catch (err) {
        this.logger.warn(
          `Video poll failed for ${row.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return { generation: row, billing: null };
  }
}
