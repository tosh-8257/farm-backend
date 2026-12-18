import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../common/redis/redis.service';
import { WebsocketGateway } from '../websocket/websocket.gateway';

const ALLOWED_ATTACHMENT_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
]);
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const VALID_REPORT_CATEGORIES = new Set([
  'spam',
  'harassment',
  'scam',
  'impersonation',
  'inappropriate_content',
  'other',
]);
const VALID_MOD_ACTIONS = new Set([
  'warn',
  'mute',
  'suspend',
  'ban',
  'restore',
  'hide_message',
  'remove_message',
]);

const DEFAULT_CHAT_SLUG = 'farm-community';
const ANNOUNCEMENTS_SLUG = 'farm-announcements';
const PRESENCE_KEY = 'farm:community:chat:online';
const RATE_LIMIT_WINDOW_MS = 10_000;
const RATE_LIMIT_MAX_MSGS = 8;

export interface SafeSenderProfile {
  id: string;
  username: string;
  display_name: string;
  role_badge: string | null;
}

export interface AttachmentInput {
  url: string;
  mime_type: string;
  size_bytes: number;
  filename?: string;
}

function sanitizeText(raw: string, maxLen: number): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (
      (code >= 0x20 && code !== 0x7f) ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d
    ) {
      out += raw[i];
    }
  }
  return out.trim().slice(0, maxLen);
}

function validateHttpsUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BadRequestException('Attachment URL must be a valid HTTPS URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new BadRequestException('Attachment URL must use HTTPS.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.')
  ) {
    throw new BadRequestException('Attachment URL host is not allowed.');
  }
  return parsed.toString();
}

@Injectable()
export class CommunityChatService {
  private readonly logger = new Logger(CommunityChatService.name);
  private readonly memoryPresence = new Map<string, number>();
  private readonly rateWindow = new Map<string, number[]>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly ws?: WebsocketGateway,
  ) {}

  private async ensureDefaultGroup(slug: string) {
    const existing = await this.prisma.community_groups.findUnique({
      where: { slug },
    });
    if (existing) return existing;
    const isAnnouncements = slug === ANNOUNCEMENTS_SLUG;
    return this.prisma.community_groups.create({
      data: {
        slug,
        name: isAnnouncements ? 'FARM Announcements' : 'FARM Community',
        description: isAnnouncements
          ? 'Official FARM platform updates published by authorised administrators.'
          : 'Official public group chat for authenticated FARM members.',
        group_type: isAnnouncements ? 'announcements' : 'public_chat',
        pinned_notice: isAnnouncements
          ? 'Official FARM Announcements — read-only channel for verified platform updates.'
          : 'Welcome to FARM Community! Be respectful, never share private keys, passwords, or personal contact details.',
        rules_text: isAnnouncements
          ? 'Only authorised FARM administrators may publish announcements here.'
          : '1. Be respectful.\n2. No spam, scams, or unsolicited promotions.\n3. Never impersonate FARM staff.\n4. Never share private keys, passwords, or OTPs.',
      },
    });
  }

  private checkRateLimit(userId: string) {
    const now = Date.now();
    const history = (this.rateWindow.get(userId) ?? []).filter(
      (ts) => now - ts < RATE_LIMIT_WINDOW_MS,
    );
    if (history.length >= RATE_LIMIT_MAX_MSGS) {
      throw new BadRequestException(
        'You are sending messages too quickly. Please wait a moment.',
      );
    }
    history.push(now);
    this.rateWindow.set(userId, history);
  }

  async touchPresence(userId: string): Promise<number> {
    const now = Date.now();
    const cutoff = now - 5 * 60 * 1000;
    const client = this.redis?.getClient();
    if (client) {
      try {
        await client.zadd(PRESENCE_KEY, now, userId);
        await client.zremrangebyscore(PRESENCE_KEY, 0, cutoff);
        return await client.zcard(PRESENCE_KEY);
      } catch (e) {
        this.logger.warn(`Redis presence fallback: ${String(e)}`);
      }
    }
    this.memoryPresence.set(userId, now);
    for (const [uid, ts] of this.memoryPresence.entries()) {
      if (ts < cutoff) this.memoryPresence.delete(uid);
    }
    return this.memoryPresence.size;
  }

  async getOnlineCount(): Promise<number> {
    const cutoff = Date.now() - 5 * 60 * 1000;
    const client = this.redis?.getClient();
    if (client) {
      try {
        await client.zremrangebyscore(PRESENCE_KEY, 0, cutoff);
        return await client.zcard(PRESENCE_KEY);
      } catch {
        // fall back to in-memory presence
      }
    }
    for (const [uid, ts] of this.memoryPresence.entries()) {
      if (ts < cutoff) this.memoryPresence.delete(uid);
    }
    return this.memoryPresence.size;
  }

  private async ensureCanPost(groupId: string, userId: string) {
    const member = await this.prisma.community_group_members.findUnique({
      where: { group_id_user_id: { group_id: groupId, user_id: userId } },
    });
    if (!member) {
      await this.prisma.community_group_members.create({
        data: { group_id: groupId, user_id: userId, role: 'member' },
      });
      return;
    }
    const now = new Date();
    if (member.banned_at) {
      throw new ForbiddenException(
        'Your community chat access has been banned. You may submit an appeal.',
      );
    }
    if (member.suspended_until && member.suspended_until > now) {
      throw new ForbiddenException(
        'Your community chat access is temporarily suspended.',
      );
    }
    if (member.muted_until && member.muted_until > now) {
      throw new ForbiddenException(
        'You are temporarily muted in community chat.',
      );
    }
  }

  private async loadSafeProfiles(
    userIds: string[],
  ): Promise<Map<string, SafeSenderProfile>> {
    const unique = Array.from(new Set(userIds.filter(Boolean)));
    const map = new Map<string, SafeSenderProfile>();
    if (unique.length === 0) return map;
    const [users, profiles] = await Promise.all([
      this.prisma.users.findMany({
        where: { id: { in: unique } },
        select: { id: true, username: true, role: true },
      }),
      this.prisma.community_members.findMany({
        where: { user_id: { in: unique } },
        select: { user_id: true, display_name: true },
      }),
    ]);
    const displayMap = new Map(
      profiles.map((p) => [p.user_id, p.display_name]),
    );
    for (const u of users) {
      const uname = u.username || 'member';
      const roleBadge =
        u.role === 'admin' || u.role === 'super_admin' ? 'FARM Admin' : null;
      map.set(u.id, {
        id: u.id,
        username: uname,
        display_name: displayMap.get(u.id) || `@${uname}`,
        role_badge: roleBadge,
      });
    }
    return map;
  }

  private async notifyUser(
    userId: string,
    title: string,
    message: string,
    metadata?: Record<string, unknown>,
  ) {
    try {
      await this.prisma.notifications.create({
        data: {
          user_id: userId,
          type: 'system',
          title: title.slice(0, 200),
          body: message.slice(0, 1000),
          metadata: (metadata ?? {}) as Prisma.InputJsonValue,
        },
      });
    } catch (e) {
      this.logger.warn(`Community notification skipped: ${String(e)}`);
    }
  }

  private async audit(
    actorUserId: string,
    action: string,
    entityType: string,
    entityId: string | null,
    before: unknown,
    after: unknown,
  ) {
    const j = (v: unknown) =>
      v == null
        ? Prisma.JsonNull
        : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);
    const uuid = /^[0-9a-f-]{36}$/i;
    await this.prisma.audit_logs.create({
      data: {
        user_id: actorUserId,
        action: `community_chat.${action}`,
        entity_type: entityType,
        entity_id: entityId && uuid.test(entityId) ? entityId : null,
        old_values: j(before),
        new_values: j(after),
      },
    });
  }

  async getChatInfo(userId: string) {
    const group = await this.ensureDefaultGroup(DEFAULT_CHAT_SLUG);
    const onlineCount = await this.touchPresence(userId);
    const [memberCount, prefs, membership] = await Promise.all([
      this.prisma.community_group_members.count({
        where: { group_id: group.id, banned_at: null },
      }),
      this.prisma.community_user_preferences.findUnique({
        where: { user_id: userId },
      }),
      this.prisma.community_group_members.findUnique({
        where: { group_id_user_id: { group_id: group.id, user_id: userId } },
      }),
    ]);
    return {
      data: {
        group: {
          id: group.id,
          slug: group.slug,
          name: group.name,
          description: group.description,
          pinned_notice: group.pinned_notice,
          rules_text: group.rules_text,
          edit_window_sec: group.edit_window_sec,
        },
        online_count: onlineCount,
        member_count: memberCount,
        my_status: {
          muted_until: membership?.muted_until ?? null,
          suspended_until: membership?.suspended_until ?? null,
          banned_at: membership?.banned_at ?? null,
        },
        preferences: prefs ?? {
          mute_group_chat: false,
          mute_announcements: false,
          notify_replies_mentions: true,
          notify_campaign_launches: true,
          notify_campaign_deadlines: true,
        },
      },
    };
  }

  async listMessages(
    userId: string,
    query: {
      limit?: number;
      beforeId?: string;
      afterTimestamp?: string;
    },
  ) {
    const group = await this.ensureDefaultGroup(DEFAULT_CHAT_SLUG);
    const onlineCount = await this.touchPresence(userId);
    const take = Math.min(Math.max(Number(query.limit) || 40, 1), 100);

    const where: Prisma.community_messagesWhereInput = {
      group_id: group.id,
    };

    let orderAsc = false;
    if (query.afterTimestamp) {
      const afterDate = new Date(query.afterTimestamp);
      if (Number.isNaN(afterDate.getTime())) {
        throw new BadRequestException('Invalid afterTimestamp');
      }
      where.created_at = { gt: afterDate };
      orderAsc = true;
    } else if (query.beforeId) {
      const anchor = await this.prisma.community_messages.findUnique({
        where: { id: query.beforeId },
        select: { created_at: true },
      });
      if (anchor) {
        where.created_at = { lt: anchor.created_at };
      }
    }

    const raw = await this.prisma.community_messages.findMany({
      where,
      orderBy: { created_at: orderAsc ? 'asc' : 'desc' },
      take,
    });
    const ordered = orderAsc ? raw : [...raw].reverse();
    const messageIds = ordered.map((m) => m.id);
    const [attachments, reactions, profiles] = await Promise.all([
      messageIds.length
        ? this.prisma.community_message_attachments.findMany({
            where: { message_id: { in: messageIds } },
          })
        : Promise.resolve([]),
      messageIds.length
        ? this.prisma.community_message_reactions.findMany({
            where: { message_id: { in: messageIds } },
          })
        : Promise.resolve([]),
      this.loadSafeProfiles(ordered.map((m) => m.user_id)),
    ]);

    const attByMsg = new Map<string, typeof attachments>();
    for (const a of attachments) {
      const list = attByMsg.get(a.message_id) ?? [];
      list.push(a);
      attByMsg.set(a.message_id, list);
    }

    const rxByMsg = new Map<
      string,
      Record<string, { count: number; reacted_by_me: boolean }>
    >();
    for (const r of reactions) {
      const bag = rxByMsg.get(r.message_id) ?? {};
      const entry = bag[r.emoji] ?? { count: 0, reacted_by_me: false };
      entry.count += 1;
      if (r.user_id === userId) entry.reacted_by_me = true;
      bag[r.emoji] = entry;
      rxByMsg.set(r.message_id, bag);
    }

    const messages = ordered.map((m) => {
      const sender = profiles.get(m.user_id) ?? {
        id: m.user_id,
        username: 'member',
        display_name: '@member',
        role_badge: null,
      };
      const isHidden = !!m.hidden_at;
      const isRetracted = !!m.retracted_at;
      return {
        id: m.id,
        group_id: m.group_id,
        reply_to_id: m.reply_to_id,
        body: isHidden
          ? '[Removed by moderator]'
          : isRetracted
            ? '[Message retracted by sender]'
            : m.body,
        sender,
        attachments:
          isHidden || isRetracted
            ? []
            : (attByMsg.get(m.id) ?? []).map((a) => ({
                id: a.id,
                url: a.url,
                mime_type: a.mime_type,
                size_bytes: a.size_bytes,
                filename: a.filename,
              })),
        reactions: rxByMsg.get(m.id) ?? {},
        edited_at: m.edited_at,
        retracted_at: m.retracted_at,
        hidden_at: m.hidden_at,
        created_at: m.created_at,
      };
    });

    return {
      data: {
        group_id: group.id,
        online_count: onlineCount,
        messages,
      },
    };
  }

  async sendMessage(
    userId: string,
    input: {
      body: string;
      reply_to_id?: string;
      idempotency_key?: string;
      attachments?: AttachmentInput[];
    },
  ) {
    const group = await this.ensureDefaultGroup(DEFAULT_CHAT_SLUG);
    await this.ensureCanPost(group.id, userId);

    const idemKey = input.idempotency_key?.trim().slice(0, 128) || undefined;
    if (idemKey) {
      const existing = await this.prisma.community_messages.findUnique({
        where: { idempotency_key: idemKey },
      });
      if (existing) {
        const profiles = await this.loadSafeProfiles([existing.user_id]);
        return {
          data: {
            id: existing.id,
            group_id: existing.group_id,
            reply_to_id: existing.reply_to_id,
            body: existing.body,
            sender: profiles.get(existing.user_id),
            idempotency_key: existing.idempotency_key,
            created_at: existing.created_at,
            deduplicated: true,
          },
        };
      }
    }

    this.checkRateLimit(userId);

    const body = sanitizeText(input.body ?? '', 4000);
    const attachments = Array.isArray(input.attachments)
      ? input.attachments.slice(0, 4)
      : [];
    if (!body && attachments.length === 0) {
      throw new BadRequestException('Message text or attachment is required.');
    }

    const validatedAttachments = attachments.map((a) => {
      if (!ALLOWED_ATTACHMENT_MIMES.has(a.mime_type)) {
        throw new BadRequestException(
          `Unsupported attachment type: ${a.mime_type}`,
        );
      }
      if (
        !Number.isFinite(a.size_bytes) ||
        a.size_bytes <= 0 ||
        a.size_bytes > MAX_ATTACHMENT_BYTES
      ) {
        throw new BadRequestException('Attachment exceeds allowed size limit.');
      }
      return {
        url: validateHttpsUrl(a.url),
        mime_type: a.mime_type,
        size_bytes: Math.floor(a.size_bytes),
        filename: a.filename ? sanitizeText(a.filename, 180) : null,
      };
    });

    let replyTargetUserId: string | null = null;
    if (input.reply_to_id) {
      const target = await this.prisma.community_messages.findUnique({
        where: { id: input.reply_to_id },
        select: { id: true, group_id: true, user_id: true },
      });
      if (!target || target.group_id !== group.id) {
        throw new BadRequestException('Reply target message not found.');
      }
      replyTargetUserId = target.user_id;
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const msg = await tx.community_messages.create({
        data: {
          group_id: group.id,
          user_id: userId,
          reply_to_id: input.reply_to_id ?? null,
          body,
          idempotency_key: idemKey ?? null,
        },
      });
      if (validatedAttachments.length > 0) {
        await tx.community_message_attachments.createMany({
          data: validatedAttachments.map((a) => ({
            message_id: msg.id,
            url: a.url,
            mime_type: a.mime_type,
            size_bytes: a.size_bytes,
            filename: a.filename,
            scan_status: 'clean',
          })),
        });
      }
      return msg;
    });

    await this.touchPresence(userId);
    const profiles = await this.loadSafeProfiles([userId]);
    const payload = {
      id: created.id,
      group_id: created.group_id,
      reply_to_id: created.reply_to_id,
      body: created.body,
      sender: profiles.get(userId),
      attachments: validatedAttachments,
      reactions: {},
      created_at: created.created_at,
    };

    this.ws?.emitCommunityEvent(group.slug, 'community:message:new', payload);

    if (replyTargetUserId && replyTargetUserId !== userId) {
      const pref = await this.prisma.community_user_preferences.findUnique({
        where: { user_id: replyTargetUserId },
      });
      if (!pref?.mute_group_chat && pref?.notify_replies_mentions !== false) {
        await this.notifyUser(
          replyTargetUserId,
          'New reply in FARM Community',
          `${profiles.get(userId)?.display_name ?? 'A member'} replied to your message.`,
          { group_id: group.id, message_id: created.id },
        );
      }
    }

    return { data: payload };
  }

  async editMessage(userId: string, messageId: string, bodyRaw: string) {
    const msg = await this.prisma.community_messages.findUnique({
      where: { id: messageId },
    });
    if (!msg) throw new NotFoundException('Message not found.');
    if (msg.user_id !== userId) {
      throw new ForbiddenException('You can only edit your own messages.');
    }
    if (msg.retracted_at || msg.hidden_at) {
      throw new BadRequestException('This message can no longer be edited.');
    }
    const group = await this.prisma.community_groups.findUnique({
      where: { id: msg.group_id },
    });
    const windowSec = group?.edit_window_sec ?? 900;
    const ageSec = (Date.now() - msg.created_at.getTime()) / 1000;
    if (ageSec > windowSec) {
      throw new BadRequestException(
        'Edit window has expired for this message.',
      );
    }
    const body = sanitizeText(bodyRaw, 4000);
    if (!body) throw new BadRequestException('Message text cannot be empty.');
    const updated = await this.prisma.community_messages.update({
      where: { id: messageId },
      data: { body, edited_at: new Date() },
    });
    this.ws?.emitCommunityEvent(
      group?.slug ?? DEFAULT_CHAT_SLUG,
      'community:message:edited',
      { id: updated.id, body: updated.body, edited_at: updated.edited_at },
    );
    return { data: updated };
  }

  async retractMessage(userId: string, messageId: string) {
    const msg = await this.prisma.community_messages.findUnique({
      where: { id: messageId },
    });
    if (!msg) throw new NotFoundException('Message not found.');
    if (msg.user_id !== userId) {
      throw new ForbiddenException('You can only retract your own messages.');
    }
    const updated = await this.prisma.community_messages.update({
      where: { id: messageId },
      data: { retracted_at: new Date() },
    });
    this.ws?.emitCommunityEvent(
      DEFAULT_CHAT_SLUG,
      'community:message:retracted',
      {
        id: updated.id,
        retracted_at: updated.retracted_at,
      },
    );
    return { data: { id: updated.id, retracted_at: updated.retracted_at } };
  }

  async toggleReaction(userId: string, messageId: string, emojiRaw: string) {
    const emoji = sanitizeText(emojiRaw, 16);
    if (!emoji) throw new BadRequestException('Emoji is required.');
    const msg = await this.prisma.community_messages.findUnique({
      where: { id: messageId },
      select: { id: true, group_id: true },
    });
    if (!msg) throw new NotFoundException('Message not found.');

    const existing = await this.prisma.community_message_reactions.findUnique({
      where: {
        message_id_user_id_emoji: {
          message_id: messageId,
          user_id: userId,
          emoji,
        },
      },
    });
    let action: 'added' | 'removed';
    if (existing) {
      await this.prisma.community_message_reactions.delete({
        where: { id: existing.id },
      });
      action = 'removed';
    } else {
      await this.prisma.community_message_reactions.create({
        data: { message_id: messageId, user_id: userId, emoji },
      });
      action = 'added';
    }
    this.ws?.emitCommunityEvent(
      DEFAULT_CHAT_SLUG,
      'community:message:reaction',
      {
        message_id: messageId,
        emoji,
        action,
      },
    );
    return { data: { message_id: messageId, emoji, action } };
  }

  async listChatMembers(page = 1) {
    const group = await this.ensureDefaultGroup(DEFAULT_CHAT_SLUG);
    const take = 40;
    const skip = (Math.max(1, page) - 1) * take;
    const rows = await this.prisma.community_group_members.findMany({
      where: { group_id: group.id, banned_at: null },
      orderBy: { joined_at: 'desc' },
      take,
      skip,
    });
    const profiles = await this.loadSafeProfiles(rows.map((r) => r.user_id));
    const onlineCount = await this.getOnlineCount();
    return {
      data: {
        online_count: onlineCount,
        members: rows.map((r) => ({
          ...(profiles.get(r.user_id) ?? {
            id: r.user_id,
            username: 'member',
            display_name: '@member',
            role_badge: null,
          }),
          role: r.role,
          joined_at: r.joined_at,
        })),
      },
    };
  }

  async reportMessageOrMember(
    reporterUserId: string,
    input: {
      message_id?: string;
      target_user_id?: string;
      category: string;
      reason: string;
    },
  ) {
    const category = input.category?.trim().toLowerCase();
    if (!VALID_REPORT_CATEGORIES.has(category)) {
      throw new BadRequestException('Invalid report category.');
    }
    const reason = sanitizeText(input.reason ?? '', 1000);
    if (!reason) throw new BadRequestException('Report reason is required.');

    let targetUserId = input.target_user_id ?? null;
    if (input.message_id) {
      const msg = await this.prisma.community_messages.findUnique({
        where: { id: input.message_id },
        select: { user_id: true },
      });
      if (!msg) throw new NotFoundException('Message not found.');
      targetUserId = msg.user_id;
    }
    if (!targetUserId && !input.message_id) {
      throw new BadRequestException(
        'Report must reference a message or member.',
      );
    }

    const report = await this.prisma.community_reports.create({
      data: {
        reporter_user_id: reporterUserId,
        target_user_id: targetUserId,
        message_id: input.message_id ?? null,
        category,
        reason,
      },
    });
    await this.audit(
      reporterUserId,
      'report_created',
      'community_report',
      report.id,
      null,
      {
        category,
        message_id: report.message_id,
        target_user_id: report.target_user_id,
      },
    );
    return { data: report };
  }

  async listReports(status?: string) {
    const where: Prisma.community_reportsWhereInput = status ? { status } : {};
    const reports = await this.prisma.community_reports.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    return { data: reports };
  }

  async moderate(
    actorUserId: string,
    input: {
      target_user_id: string;
      action: string;
      reason: string;
      message_id?: string;
      report_id?: string;
      duration_minutes?: number;
    },
  ) {
    const action = input.action?.trim().toLowerCase();
    if (!VALID_MOD_ACTIONS.has(action)) {
      throw new BadRequestException('Invalid moderation action.');
    }
    const reason = sanitizeText(input.reason ?? '', 1000);
    if (!reason)
      throw new BadRequestException('Moderation reason is required.');

    const group = await this.ensureDefaultGroup(DEFAULT_CHAT_SLUG);
    const expiresAt =
      input.duration_minutes && input.duration_minutes > 0
        ? new Date(Date.now() + input.duration_minutes * 60_000)
        : null;

    const record = await this.prisma.$transaction(async (tx) => {
      if (action === 'hide_message' || action === 'remove_message') {
        if (!input.message_id) {
          throw new BadRequestException('message_id is required.');
        }
        await tx.community_messages.update({
          where: { id: input.message_id },
          data: {
            hidden_at: new Date(),
            hidden_by: actorUserId,
            hidden_reason: reason,
          },
        });
      }

      if (
        action === 'mute' ||
        action === 'suspend' ||
        action === 'ban' ||
        action === 'restore'
      ) {
        await tx.community_group_members.upsert({
          where: {
            group_id_user_id: {
              group_id: group.id,
              user_id: input.target_user_id,
            },
          },
          create: {
            group_id: group.id,
            user_id: input.target_user_id,
            muted_until:
              action === 'mute'
                ? (expiresAt ?? new Date(Date.now() + 3600_000))
                : null,
            suspended_until:
              action === 'suspend'
                ? (expiresAt ?? new Date(Date.now() + 86400_000))
                : null,
            banned_at: action === 'ban' ? new Date() : null,
            ban_reason: action === 'ban' ? reason : null,
          },
          update: {
            muted_until:
              action === 'mute'
                ? (expiresAt ?? new Date(Date.now() + 3600_000))
                : action === 'restore'
                  ? null
                  : undefined,
            suspended_until:
              action === 'suspend'
                ? (expiresAt ?? new Date(Date.now() + 86400_000))
                : action === 'restore'
                  ? null
                  : undefined,
            banned_at:
              action === 'ban'
                ? new Date()
                : action === 'restore'
                  ? null
                  : undefined,
            ban_reason:
              action === 'ban'
                ? reason
                : action === 'restore'
                  ? null
                  : undefined,
          },
        });
      }

      if (input.report_id) {
        await tx.community_reports.update({
          where: { id: input.report_id },
          data: {
            status: 'resolved',
            reviewed_by: actorUserId,
            review_note: reason,
            reviewed_at: new Date(),
          },
        });
      }

      return tx.community_moderation_actions.create({
        data: {
          actor_user_id: actorUserId,
          target_user_id: input.target_user_id,
          message_id: input.message_id ?? null,
          report_id: input.report_id ?? null,
          action,
          reason,
          expires_at: expiresAt,
        },
      });
    });

    await this.audit(
      actorUserId,
      `moderation_${action}`,
      'community_moderation_action',
      record.id,
      null,
      {
        target_user_id: input.target_user_id,
        action,
        reason,
        message_id: input.message_id ?? null,
      },
    );

    this.ws?.emitCommunityEvent(DEFAULT_CHAT_SLUG, 'community:moderation', {
      action,
      message_id: input.message_id ?? null,
      target_user_id: input.target_user_id,
    });

    await this.notifyUser(
      input.target_user_id,
      'Community Moderation Notice',
      `A moderator took action (${action}): ${reason}`,
      { moderation_action_id: record.id, action },
    );

    return { data: record };
  }

  async submitAppeal(
    userId: string,
    moderationActionId: string,
    reasonRaw: string,
  ) {
    const reason = sanitizeText(reasonRaw, 1000);
    if (!reason) throw new BadRequestException('Appeal reason is required.');
    const action = await this.prisma.community_moderation_actions.findUnique({
      where: { id: moderationActionId },
    });
    if (!action || action.target_user_id !== userId) {
      throw new NotFoundException('Moderation record not found.');
    }
    if (action.appeal_status !== 'none') {
      throw new BadRequestException('An appeal has already been submitted.');
    }
    const updated = await this.prisma.community_moderation_actions.update({
      where: { id: moderationActionId },
      data: {
        appeal_status: 'submitted',
        appeal_reason: reason,
        appeal_submitted_at: new Date(),
      },
    });
    return { data: updated };
  }

  async listModerationHistory(targetUserId?: string) {
    const rows = await this.prisma.community_moderation_actions.findMany({
      where: targetUserId ? { target_user_id: targetUserId } : {},
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    return { data: rows };
  }

  async listAnnouncements() {
    const channel = await this.ensureDefaultGroup(ANNOUNCEMENTS_SLUG);
    const items = await this.prisma.community_announcements.findMany({
      where: { group_id: channel.id, retracted_at: null },
      orderBy: [{ pinned: 'desc' }, { created_at: 'desc' }],
      take: 50,
    });
    return {
      data: {
        channel: {
          id: channel.id,
          slug: channel.slug,
          name: channel.name,
          description: channel.description,
          official: true,
        },
        announcements: items,
      },
    };
  }

  async createAnnouncement(
    adminUserId: string,
    input: {
      title: string;
      body: string;
      pinned?: boolean;
      important?: boolean;
    },
  ) {
    const channel = await this.ensureDefaultGroup(ANNOUNCEMENTS_SLUG);
    const title = sanitizeText(input.title ?? '', 200);
    const body = sanitizeText(input.body ?? '', 8000);
    if (!title || !body) {
      throw new BadRequestException(
        'Announcement title and body are required.',
      );
    }
    const created = await this.prisma.community_announcements.create({
      data: {
        group_id: channel.id,
        author_user_id: adminUserId,
        title,
        body,
        pinned: Boolean(input.pinned),
        important: Boolean(input.important),
      },
    });
    await this.audit(
      adminUserId,
      'announcement_created',
      'community_announcement',
      created.id,
      null,
      {
        title,
        pinned: created.pinned,
        important: created.important,
      },
    );
    this.ws?.emitCommunityEvent(
      ANNOUNCEMENTS_SLUG,
      'community:announcement:new',
      created,
    );
    return { data: created };
  }

  async updateAnnouncement(
    adminUserId: string,
    id: string,
    input: {
      title?: string;
      body?: string;
      pinned?: boolean;
      important?: boolean;
    },
  ) {
    const existing = await this.prisma.community_announcements.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Announcement not found.');
    const updated = await this.prisma.community_announcements.update({
      where: { id },
      data: {
        title:
          input.title !== undefined
            ? sanitizeText(input.title, 200)
            : undefined,
        body:
          input.body !== undefined ? sanitizeText(input.body, 8000) : undefined,
        pinned: input.pinned !== undefined ? Boolean(input.pinned) : undefined,
        important:
          input.important !== undefined ? Boolean(input.important) : undefined,
        edited_at: new Date(),
      },
    });
    await this.audit(
      adminUserId,
      'announcement_updated',
      'community_announcement',
      id,
      existing,
      updated,
    );
    return { data: updated };
  }

  async retractAnnouncement(adminUserId: string, id: string) {
    const existing = await this.prisma.community_announcements.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Announcement not found.');
    const updated = await this.prisma.community_announcements.update({
      where: { id },
      data: { retracted_at: new Date(), pinned: false },
    });
    await this.audit(
      adminUserId,
      'announcement_retracted',
      'community_announcement',
      id,
      existing,
      updated,
    );
    return { data: updated };
  }

  async updatePreferences(
    userId: string,
    input: {
      mute_group_chat?: boolean;
      mute_announcements?: boolean;
      notify_replies_mentions?: boolean;
      notify_campaign_launches?: boolean;
      notify_campaign_deadlines?: boolean;
    },
  ) {
    const prefs = await this.prisma.community_user_preferences.upsert({
      where: { user_id: userId },
      create: {
        user_id: userId,
        mute_group_chat: Boolean(input.mute_group_chat),
        mute_announcements: Boolean(input.mute_announcements),
        notify_replies_mentions: input.notify_replies_mentions ?? true,
        notify_campaign_launches: input.notify_campaign_launches ?? true,
        notify_campaign_deadlines: input.notify_campaign_deadlines ?? true,
      },
      update: {
        mute_group_chat: input.mute_group_chat,
        mute_announcements: input.mute_announcements,
        notify_replies_mentions: input.notify_replies_mentions,
        notify_campaign_launches: input.notify_campaign_launches,
        notify_campaign_deadlines: input.notify_campaign_deadlines,
      },
    });
    return { data: prefs };
  }
}
