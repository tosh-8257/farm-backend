import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { AiProvider, ChatMessage, ProviderUsage } from './ai-provider';
import {
  CustomerBillingItem,
  MkulimaBillingService,
} from './mkulima-billing.service';

const HISTORY_LIMIT = 24;

const MKULIMA_SYSTEM_PROMPT = `You are Mkulima, the AI assistant inside the FARM app (Kenya & Africa).
FARM is the in-app currency (1 FARM = 1 KSh).
Be helpful, clear, concise, and practical. Reply in the language the user writes in (including English, Swahili, and Sheng).
Never ask for or accept a user's PIN, password, or private keys in chat.
Never invent account balances or transactions.`;

export interface MkulimaChatInput {
  message: string;
  conversation_id?: string;
  idempotency_key?: string;
  model?: string;
  language?: string;
}

export interface MkulimaChatResult {
  conversation_id: string;
  title: string;
  message_id: string;
  reply: string;
  duplicate?: boolean;
  billing: CustomerBillingItem | null;
}

@Injectable()
export class MkulimaChatService {
  private readonly logger = new Logger(MkulimaChatService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: AiProvider,
    private readonly billing: MkulimaBillingService,
  ) {}

  listConversations(userId: string) {
    return this.prisma.ai_conversations.findMany({
      where: { user_id: userId },
      orderBy: { updated_at: 'desc' },
      take: 50,
    });
  }

  async getConversation(userId: string, id: string) {
    const conv = await this.prisma.ai_conversations.findFirst({
      where: { id, user_id: userId },
    });
    if (!conv) throw new NotFoundException('Conversation not found');
    const messages = await this.prisma.ai_messages.findMany({
      where: {
        conversation_id: id,
        user_id: userId,
        role: { in: ['user', 'assistant'] },
      },
      orderBy: { created_at: 'asc' },
    });
    return { ...conv, messages };
  }

  async renameConversation(userId: string, id: string, title: string) {
    const clean = (title ?? '').trim();
    if (!clean || clean.length > 120) {
      throw new BadRequestException('Title must be 1-120 characters');
    }
    const existing = await this.prisma.ai_conversations.findFirst({
      where: { id, user_id: userId },
    });
    if (!existing) throw new NotFoundException('Conversation not found');
    return this.prisma.ai_conversations.update({
      where: { id },
      data: { title: clean, updated_at: new Date() },
    });
  }

  async deleteConversation(userId: string, id: string) {
    const r = await this.prisma.ai_conversations.deleteMany({
      where: { id, user_id: userId },
    });
    if (!r.count) throw new NotFoundException('Conversation not found');
    return { deleted: true };
  }

  private validateMessage(text: string): string {
    const clean = (text ?? '').trim();
    if (!clean || clean.length > 4000) {
      throw new BadRequestException('Message must be 1-4000 characters');
    }
    return clean;
  }

  private async prepareConversationAndMessages(
    userId: string,
    message: string,
    conversationId?: string,
    language?: string,
  ): Promise<{
    conv: { id: string; title: string | null };
    messages: ChatMessage[];
  }> {
    let conv = conversationId
      ? await this.prisma.ai_conversations.findFirst({
          where: { id: conversationId, user_id: userId },
        })
      : null;
    if (conversationId && !conv) {
      throw new NotFoundException('Conversation not found');
    }
    if (!conv) {
      conv = await this.prisma.ai_conversations.create({
        data: { user_id: userId, title: message.slice(0, 60) },
      });
    }

    const history = await this.prisma.ai_messages.findMany({
      where: {
        conversation_id: conv.id,
        user_id: userId,
        role: { in: ['user', 'assistant'] },
      },
      orderBy: { created_at: 'desc' },
      take: HISTORY_LIMIT,
    });

    const systemContent = language?.trim()
      ? `${MKULIMA_SYSTEM_PROMPT}\nPrefer replying in: ${language.trim()}`
      : MKULIMA_SYSTEM_PROMPT;

    const messages: ChatMessage[] = [
      { role: 'system', content: systemContent },
      ...history.reverse().map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      })),
      { role: 'user', content: message },
    ];

    return { conv, messages };
  }

  /**
   * Standard (non-streaming) Phase 1 chat with mandatory prepaid wallet gate.
   */
  async chat(
    userId: string,
    input: MkulimaChatInput,
  ): Promise<MkulimaChatResult> {
    if (!this.provider.isConfigured()) {
      throw new HttpException(
        'Mkulima AI is not configured yet.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const message = this.validateMessage(input.message);
    const model = this.provider.model(input.model);

    // Validate conversation ownership before reserving if conversation_id was supplied
    if (input.conversation_id) {
      const owned = await this.prisma.ai_conversations.findFirst({
        where: { id: input.conversation_id, user_id: userId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Conversation not found');
    }

    // MANDATORY PREPAID PAYMENT GATE — runs strictly BEFORE calling Grok
    const reservationRes = await this.billing.reserveForOperation({
      userId,
      idempotencyKey: input.idempotency_key,
      model,
      provider: 'xai',
      conversationId: input.conversation_id ?? null,
      promptChars: message.length,
    });

    // Idempotent duplicate request: return existing settled receipt without calling Grok again
    if (reservationRes.duplicate) {
      const convId =
        input.conversation_id ??
        reservationRes.existing_receipt?.conversation_id ??
        '';
      const lastMsg = convId
        ? await this.prisma.ai_messages.findFirst({
            where: {
              conversation_id: convId,
              user_id: userId,
              role: 'assistant',
            },
            orderBy: { created_at: 'desc' },
          })
        : null;
      return {
        conversation_id: convId,
        title: 'Mkulima Chat',
        message_id: lastMsg?.id ?? '',
        reply: lastMsg?.content ?? '',
        duplicate: true,
        billing: reservationRes.existing_receipt ?? null,
      };
    }

    const reservationId = reservationRes.reservation.id;
    try {
      const { conv, messages } = await this.prepareConversationAndMessages(
        userId,
        message,
        input.conversation_id,
        input.language,
      );

      await this.prisma.ai_messages.create({
        data: {
          conversation_id: conv.id,
          user_id: userId,
          role: 'user',
          content: message,
        },
      });

      const completion = await this.provider.complete(messages, [], { model });
      const reply = (completion.content ?? '').trim();

      const savedMsg = await this.prisma.ai_messages.create({
        data: {
          conversation_id: conv.id,
          user_id: userId,
          role: 'assistant',
          content: reply,
        },
      });
      await this.prisma.ai_conversations.update({
        where: { id: conv.id },
        data: { updated_at: new Date() },
      });

      let customerReceipt: CustomerBillingItem | null = null;
      if (completion.usage) {
        const settled = await this.billing.settleReservation({
          reservationId,
          userId,
          usages: [completion.usage],
          conversationId: conv.id,
        });
        customerReceipt = settled.customer_receipt;
      } else {
        await this.billing.releaseReservation(reservationId, 'no_usage');
      }

      return {
        conversation_id: conv.id,
        title: conv.title ?? message.slice(0, 60),
        message_id: savedMsg.id,
        reply,
        billing: customerReceipt,
      };
    } catch (err) {
      await this.billing
        .releaseReservation(reservationId, 'failed')
        .catch((releaseErr: unknown) => {
          this.logger.error(
            `Failed to release reservation ${reservationId}: ${(releaseErr as Error).message}`,
          );
        });
      throw err;
    }
  }

  /**
   * Pre-authorize and return a streaming runner so HTTP 402 errors can be sent
   * as JSON BEFORE switching the response to text/event-stream.
   */
  async prepareStreamChat(userId: string, input: MkulimaChatInput) {
    if (!this.provider.isConfigured()) {
      throw new HttpException(
        'Mkulima AI is not configured yet.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const message = this.validateMessage(input.message);
    const model = this.provider.model(input.model);

    if (input.conversation_id) {
      const owned = await this.prisma.ai_conversations.findFirst({
        where: { id: input.conversation_id, user_id: userId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Conversation not found');
    }

    // MANDATORY PREPAID PAYMENT GATE — strictly BEFORE calling Grok
    const reservationRes = await this.billing.reserveForOperation({
      userId,
      idempotencyKey: input.idempotency_key,
      model,
      provider: 'xai',
      conversationId: input.conversation_id ?? null,
      promptChars: message.length,
    });

    return {
      duplicate: reservationRes.duplicate,
      existingReceipt: reservationRes.existing_receipt ?? null,
      reservationId: reservationRes.reservation.id,
      execute: async (
        callbacks: {
          onMeta?: (meta: { conversation_id: string; title: string }) => void;
          onDelta: (delta: string) => void;
          onDone: (result: MkulimaChatResult) => void;
        },
        signal?: AbortSignal,
      ) => {
        const reservationId = reservationRes.reservation.id;
        try {
          const { conv, messages } = await this.prepareConversationAndMessages(
            userId,
            message,
            input.conversation_id,
            input.language,
          );
          callbacks.onMeta?.({
            conversation_id: conv.id,
            title: conv.title ?? message.slice(0, 60),
          });

          await this.prisma.ai_messages.create({
            data: {
              conversation_id: conv.id,
              user_id: userId,
              role: 'user',
              content: message,
            },
          });

          let reply = '';
          let usage: ProviderUsage | null = null;
          for await (const chunk of this.provider.streamComplete(messages, {
            model,
            signal,
          })) {
            if (chunk.type === 'delta') {
              reply += chunk.content;
              callbacks.onDelta(chunk.content);
            } else if (chunk.type === 'usage') {
              usage = chunk.usage;
            } else if (chunk.type === 'done') {
              if (chunk.content) reply = chunk.content;
              if (chunk.usage) usage = chunk.usage;
            }
          }

          const savedMsg = await this.prisma.ai_messages.create({
            data: {
              conversation_id: conv.id,
              user_id: userId,
              role: 'assistant',
              content: reply.trim(),
            },
          });
          await this.prisma.ai_conversations.update({
            where: { id: conv.id },
            data: { updated_at: new Date() },
          });

          let customerReceipt: CustomerBillingItem | null = null;
          if (usage) {
            const settled = await this.billing.settleReservation({
              reservationId,
              userId,
              usages: [usage],
              conversationId: conv.id,
            });
            customerReceipt = settled.customer_receipt;
          } else {
            await this.billing.releaseReservation(reservationId, 'no_usage');
          }

          callbacks.onDone({
            conversation_id: conv.id,
            title: conv.title ?? message.slice(0, 60),
            message_id: savedMsg.id,
            reply: reply.trim(),
            billing: customerReceipt,
          });
        } catch (err) {
          await this.billing
            .releaseReservation(reservationId, 'failed')
            .catch((releaseErr: unknown) => {
              this.logger.error(
                `Failed to release reservation ${reservationId}: ${(releaseErr as Error).message}`,
              );
            });
          throw err;
        }
      },
    };
  }
}
