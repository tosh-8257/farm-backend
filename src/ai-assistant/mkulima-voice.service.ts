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
  LOW_BALANCE_MESSAGE,
  MkulimaBillingService,
} from './mkulima-billing.service';

export const VOICE_REALTIME_PROVIDER = 'xai-voice-realtime';
export const VOICE_REALTIME_MODEL = 'grok-voice-realtime';
const DEFAULT_INITIAL_MINUTES = 2;
const EXTENSION_MINUTES = 2;
const WARNING_THRESHOLD_RATIO = 0.8;

export interface VoiceTranscriptTurn {
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
}

export interface MkVoiceSessionRow {
  id: string;
  user_id: string;
  conversation_id: string | null;
  provider: string;
  model: string;
  status: string;
  started_at: Date;
  ended_at: Date | null;
  duration_seconds: number;
  reservation_id: string | null;
  allocated_limit_minor: bigint;
  settled_minor: bigint;
  warning_sent: boolean;
  transcript_json: unknown;
  created_at: Date;
  updated_at: Date;
}

const farmToMinor = (farm: number): bigint =>
  BigInt(Math.max(0, Math.round(farm * 100)));
const minorToFarm = (minor: bigint | number): number =>
  Math.round(Number(minor)) / 100;

@Injectable()
export class MkulimaVoiceService {
  private readonly logger = new Logger(MkulimaVoiceService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly billing: MkulimaBillingService,
  ) {}

  private apiKey(): string {
    return (
      this.config.get<string>('MKULIMA_VOICE_API_KEY') ||
      this.config.get<string>('XAI_API_KEY') ||
      this.config.get<string>('AI_API_KEY') ||
      ''
    ).trim();
  }

  private clientSecretsUrl(): string {
    return (
      this.config.get<string>('MKULIMA_VOICE_CLIENT_SECRETS_URL') ||
      'https://api.x.ai/v1/realtime/client_secrets'
    ).trim();
  }

  private realtimeWsUrl(): string {
    return (
      this.config.get<string>('MKULIMA_VOICE_REALTIME_WS_URL') ||
      'wss://api.x.ai/v1/realtime'
    ).trim();
  }

  isConfigured(): boolean {
    if (this.config.get<string>('MKULIMA_VOICE_ENABLED') === 'false') {
      return false;
    }
    return !!this.apiKey();
  }

  private prismaAny() {
    return this.prisma as unknown as {
      mk_voice_sessions: {
        create: (a: unknown) => Promise<MkVoiceSessionRow>;
        findFirst: (a: unknown) => Promise<MkVoiceSessionRow | null>;
        update: (a: unknown) => Promise<MkVoiceSessionRow>;
      };
    };
  }

  private serializeSession(row: MkVoiceSessionRow) {
    return {
      id: row.id,
      user_id: row.user_id,
      conversation_id: row.conversation_id,
      provider: row.provider,
      model: row.model,
      status: row.status,
      started_at: row.started_at,
      ended_at: row.ended_at,
      duration_seconds: row.duration_seconds,
      allocated_limit_farm: minorToFarm(row.allocated_limit_minor),
      settled_farm: minorToFarm(row.settled_minor),
      warning_sent: row.warning_sent,
      transcript: Array.isArray(row.transcript_json) ? row.transcript_json : [],
    };
  }

  /**
   * Start a Call Mkulima real-time voice session:
   * 1. Mandatory prepaid FARM Wallet reservation BEFORE issuing credentials.
   * 2. Load existing conversation context for voice↔text continuity.
   * 3. Request ephemeral client secret from xAI Realtime Voice API.
   * 4. Release reservation cleanly if provider is unconfigured or fails.
   */
  async startSession(
    userId: string,
    input: {
      conversation_id?: string;
      voice?: string;
      idempotency_key?: string;
    },
  ) {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException(
        'Real-time voice provider is not configured. Set XAI_API_KEY (or MKULIMA_VOICE_API_KEY) to enable Call Mkulima.',
      );
    }

    // Load existing conversation context if provided
    let conversationId: string | null = null;
    let contextMessages: Array<{ role: string; content: string }> = [];
    if (input.conversation_id) {
      const conv = await this.prisma.ai_conversations.findFirst({
        where: { id: input.conversation_id, user_id: userId },
      });
      if (!conv) throw new NotFoundException('Conversation not found');
      conversationId = conv.id;
      const history = await this.prisma.ai_messages.findMany({
        where: {
          conversation_id: conv.id,
          user_id: userId,
          role: { in: ['user', 'assistant'] },
        },
        orderBy: { created_at: 'desc' },
        take: 12,
      });
      contextMessages = history.reverse().map((m) => ({
        role: m.role,
        content: m.content,
      }));
    }

    // Mandatory Prepaid Payment Gate (separate xai-voice-realtime pricing rule)
    const unitPricing = await this.billing.resolveProviderUnitPrice(
      VOICE_REALTIME_PROVIDER,
      VOICE_REALTIME_MODEL,
    );
    const perMinuteUsd = unitPricing?.unitCostUsd ?? 0.05;
    const initialQuote = await this.billing.quote(
      perMinuteUsd * DEFAULT_INITIAL_MINUTES,
      unitPricing?.serviceFeeRate,
    );

    const reservation = await this.billing.reserveForOperation({
      userId,
      idempotencyKey: input.idempotency_key,
      provider: VOICE_REALTIME_PROVIDER,
      model: VOICE_REALTIME_MODEL,
      conversationId,
      estimatedMaxChargeFarm: Math.max(
        this.billing.minBalance(),
        initialQuote.charge_farm,
      ),
    });

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(this.clientSecretsUrl(), {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey()}`,
        },
        body: JSON.stringify({
          expires_after: { seconds: 300 },
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        this.logger.warn(
          `Realtime voice client_secrets failed: HTTP ${res.status} ${errText.slice(0, 200)}`,
        );
        await this.billing.releaseReservation(
          reservation.reservation.id,
          'failed',
        );
        throw new HttpException(
          'Real-time voice provider is currently unavailable. Your wallet reservation was released.',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }

      const secretBody = (await res.json()) as {
        client_secret?: { value?: string; expires_at?: number | string };
        value?: string;
        expires_at?: number | string;
      };
      const clientSecret =
        secretBody.client_secret?.value ?? secretBody.value ?? null;
      if (!clientSecret) {
        await this.billing.releaseReservation(
          reservation.reservation.id,
          'failed',
        );
        throw new HttpException(
          'Voice provider did not return an ephemeral session credential. Reservation released.',
          HttpStatus.BAD_GATEWAY,
        );
      }

      const row = await this.prismaAny().mk_voice_sessions.create({
        data: {
          user_id: userId,
          conversation_id: conversationId,
          provider: VOICE_REALTIME_PROVIDER,
          model: VOICE_REALTIME_MODEL,
          status: 'active',
          duration_seconds: 0,
          reservation_id: reservation.reservation.id,
          allocated_limit_minor: farmToMinor(
            reservation.reservation.reserved_farm,
          ),
          settled_minor: BigInt(0),
          warning_sent: false,
          transcript_json: [],
        },
      });

      return {
        session: this.serializeSession(row),
        realtime: {
          ws_url: this.realtimeWsUrl(),
          client_secret: clientSecret,
          expires_at:
            secretBody.client_secret?.expires_at ??
            secretBody.expires_at ??
            null,
          voice:
            input.voice ||
            this.config.get<string>('MKULIMA_CALL_VOICE') ||
            'eve',
        },
        conversation_context: contextMessages,
      };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      throw new HttpException(
        'Could not start Call Mkulima voice session. Your reservation was released.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Continuous prepaid usage monitoring heartbeat during an active voice call.
   * Extends the reservation before funds run out, emits a low-balance warning
   * when approaching the limit, and automatically pauses/settles the session
   * (`paused_low_balance`) when authorised funds are exhausted.
   */
  async heartbeat(
    userId: string,
    sessionId: string,
    input: {
      duration_seconds: number;
      transcript_chunk?: VoiceTranscriptTurn[];
    },
  ): Promise<{
    session: ReturnType<MkulimaVoiceService['serializeSession']>;
    accrued_farm: number;
    remaining_allocated_farm: number;
    low_balance_warning: boolean;
    warning_message?: string;
    should_stop: boolean;
    billing?: CustomerBillingItem | null;
  }> {
    const row = await this.prismaAny().mk_voice_sessions.findFirst({
      where: { id: sessionId, user_id: userId },
    });
    if (!row) throw new NotFoundException('Voice session not found');

    const durationSeconds = Math.max(
      row.duration_seconds,
      Math.floor(Number(input.duration_seconds ?? row.duration_seconds)),
    );
    if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
      throw new BadRequestException('Invalid duration_seconds');
    }

    const existingTranscript = Array.isArray(row.transcript_json)
      ? (row.transcript_json as VoiceTranscriptTurn[])
      : [];
    const mergedTranscript = Array.isArray(input.transcript_chunk)
      ? [...existingTranscript, ...input.transcript_chunk].slice(-200)
      : existingTranscript;

    if (row.status !== 'active') {
      return {
        session: this.serializeSession(row),
        accrued_farm: minorToFarm(row.settled_minor),
        remaining_allocated_farm: 0,
        low_balance_warning: row.warning_sent,
        should_stop: true,
      };
    }

    const unitPricing = await this.billing.resolveProviderUnitPrice(
      VOICE_REALTIME_PROVIDER,
      VOICE_REALTIME_MODEL,
    );
    const perMinuteUsd = unitPricing?.unitCostUsd ?? 0.05;
    const billedMinutes = Math.max(0.05, durationSeconds / 60);
    const costUsd = perMinuteUsd * billedMinutes;
    const quote = await this.billing.quote(
      costUsd,
      unitPricing?.serviceFeeRate,
    );
    const accruedFarm = quote.charge_farm;

    let allocatedFarm = minorToFarm(row.allocated_limit_minor);
    let warningSent = row.warning_sent;
    let lowBalanceWarning = false;
    let warningMessage: string | undefined;

    // Try to extend reservation before exhausting allocated funds
    if (
      allocatedFarm > 0 &&
      accruedFarm >= allocatedFarm * WARNING_THRESHOLD_RATIO &&
      row.reservation_id
    ) {
      const extQuote = await this.billing.quote(
        perMinuteUsd * EXTENSION_MINUTES,
        unitPricing?.serviceFeeRate,
      );
      const ext = await this.billing.extendReservation({
        reservationId: row.reservation_id,
        userId,
        additionalFarm: Math.max(
          this.billing.minBalance(),
          extQuote.charge_farm,
        ),
      });
      if (ext.extended) {
        allocatedFarm = ext.reserved_farm;
      } else {
        lowBalanceWarning = true;
        warningSent = true;
        warningMessage = ext.reason || LOW_BALANCE_MESSAGE;
      }
    }

    // Hard stop: authorised funds exhausted and cannot extend
    if (allocatedFarm > 0 && accruedFarm >= allocatedFarm) {
      let receipt: CustomerBillingItem | null = null;
      let settledFarm = accruedFarm;
      if (row.reservation_id) {
        const settled = await this.billing.settleDirectCostReservation({
          reservationId: row.reservation_id,
          userId,
          provider: VOICE_REALTIME_PROVIDER,
          model: VOICE_REALTIME_MODEL,
          costUsd,
          serviceFeeRate: unitPricing?.serviceFeeRate,
          costSource: unitPricing?.source,
          conversationId: row.conversation_id,
          reconciliationDetails: {
            voice_session_id: row.id,
            duration_seconds: durationSeconds,
            stop_reason: 'paused_low_balance',
          },
        });
        receipt = settled.customer_receipt;
        settledFarm = receipt.amount_farm;
      }

      const paused = await this.prismaAny().mk_voice_sessions.update({
        where: { id: row.id },
        data: {
          status: 'paused_low_balance',
          ended_at: new Date(),
          duration_seconds: durationSeconds,
          warning_sent: true,
          settled_minor: farmToMinor(settledFarm),
          transcript_json: mergedTranscript,
        },
      });

      await this.appendTranscriptToConversation(
        userId,
        row.conversation_id,
        mergedTranscript,
      );

      return {
        session: this.serializeSession(paused),
        accrued_farm: settledFarm,
        remaining_allocated_farm: 0,
        low_balance_warning: true,
        warning_message: warningMessage || LOW_BALANCE_MESSAGE,
        should_stop: true,
        billing: receipt,
      };
    }

    const updated = await this.prismaAny().mk_voice_sessions.update({
      where: { id: row.id },
      data: {
        duration_seconds: durationSeconds,
        allocated_limit_minor: farmToMinor(allocatedFarm),
        warning_sent: warningSent,
        transcript_json: mergedTranscript,
      },
    });

    return {
      session: this.serializeSession(updated),
      accrued_farm: accruedFarm,
      remaining_allocated_farm: Math.max(0, allocatedFarm - accruedFarm),
      low_balance_warning: lowBalanceWarning,
      ...(warningMessage ? { warning_message: warningMessage } : {}),
      should_stop: false,
    };
  }

  async getSession(userId: string, sessionId: string) {
    const row = await this.prismaAny().mk_voice_sessions.findFirst({
      where: { id: sessionId, user_id: userId },
    });
    if (!row) throw new NotFoundException('Voice session not found');
    return { session: this.serializeSession(row) };
  }

  /**
   * End a Call Mkulima voice session: settle actual duration as
   * "Mkulima Usage Fees", release unused reserved funds, and persist
   * transcript turns to the linked text conversation for context continuity.
   */
  async endSession(
    userId: string,
    sessionId: string,
    input: {
      duration_seconds?: number;
      transcript?: VoiceTranscriptTurn[];
    },
  ): Promise<{
    session: ReturnType<MkulimaVoiceService['serializeSession']>;
    billing: CustomerBillingItem | null;
  }> {
    const row = await this.prismaAny().mk_voice_sessions.findFirst({
      where: { id: sessionId, user_id: userId },
    });
    if (!row) throw new NotFoundException('Voice session not found');

    if (row.status === 'ended' || row.status === 'paused_low_balance') {
      return { session: this.serializeSession(row), billing: null };
    }

    const elapsedFallback = Math.max(
      0,
      Math.floor((Date.now() - new Date(row.started_at).getTime()) / 1000),
    );
    const durationSeconds = Math.max(
      row.duration_seconds,
      input.duration_seconds !== undefined
        ? Math.floor(Number(input.duration_seconds))
        : elapsedFallback,
    );

    const transcript: VoiceTranscriptTurn[] = Array.isArray(input.transcript)
      ? input.transcript
      : Array.isArray(row.transcript_json)
        ? (row.transcript_json as VoiceTranscriptTurn[])
        : [];

    let receipt: CustomerBillingItem | null = null;
    let settledFarm = 0;

    if (row.reservation_id) {
      if (durationSeconds <= 0) {
        await this.billing.releaseReservation(row.reservation_id, 'cancelled');
      } else {
        const unitPricing = await this.billing.resolveProviderUnitPrice(
          VOICE_REALTIME_PROVIDER,
          VOICE_REALTIME_MODEL,
        );
        const perMinuteUsd = unitPricing?.unitCostUsd ?? 0.05;
        const costUsd = perMinuteUsd * Math.max(1 / 60, durationSeconds / 60);
        const settled = await this.billing.settleDirectCostReservation({
          reservationId: row.reservation_id,
          userId,
          provider: VOICE_REALTIME_PROVIDER,
          model: VOICE_REALTIME_MODEL,
          costUsd,
          serviceFeeRate: unitPricing?.serviceFeeRate,
          costSource: unitPricing?.source,
          conversationId: row.conversation_id,
          reconciliationDetails: {
            voice_session_id: row.id,
            duration_seconds: durationSeconds,
          },
        });
        receipt = settled.customer_receipt;
        settledFarm = receipt.amount_farm;
      }
    }

    const ended = await this.prismaAny().mk_voice_sessions.update({
      where: { id: row.id },
      data: {
        status: 'ended',
        ended_at: new Date(),
        duration_seconds: durationSeconds,
        settled_minor: farmToMinor(settledFarm),
        transcript_json: transcript,
      },
    });

    await this.appendTranscriptToConversation(
      userId,
      row.conversation_id,
      transcript,
    );

    return {
      session: this.serializeSession(ended),
      billing: receipt,
    };
  }

  private async appendTranscriptToConversation(
    userId: string,
    conversationId: string | null,
    transcript: VoiceTranscriptTurn[],
  ): Promise<void> {
    if (!conversationId || !transcript.length) return;
    const conv = await this.prisma.ai_conversations.findFirst({
      where: { id: conversationId, user_id: userId },
    });
    if (!conv) return;

    for (const turn of transcript.slice(0, 40)) {
      const text = (turn.text ?? '').trim();
      if (!text) continue;
      const role = turn.role === 'assistant' ? 'assistant' : 'user';
      await this.prisma.ai_messages.create({
        data: {
          conversation_id: conv.id,
          user_id: userId,
          role,
          content: `[Voice] ${text}`,
        },
      });
    }
  }
}
