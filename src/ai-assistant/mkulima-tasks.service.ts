import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../common/redis/redis.service';
import { AiProvider, ChatMessage } from './ai-provider';
import {
  CustomerBillingItem,
  MkulimaBillingService,
} from './mkulima-billing.service';
import {
  MkulimaAgentRecord,
  MkulimaAgentsService,
} from './mkulima-agents.service';

export type MessageClassification =
  | 'new_task'
  | 'task_update'
  | 'question_about_task'
  | 'cancellation_request'
  | 'agent_specific_instruction'
  | 'continuation_request';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'canceled';

export interface MkulimaTaskRecord {
  id: string;
  conversation_id: string;
  user_id: string;
  parent_message_id: string | null;
  result_message_id: string | null;
  agent_id: string | null;
  agent_slug: string | null;
  agent_name: string | null;
  classification: MessageClassification;
  status: TaskStatus;
  progress: number;
  status_message: string | null;
  prompt: string;
  context_snapshot: unknown;
  result_content: string | null;
  error_message: string | null;
  reservation_id: string | null;
  billing_record_id: string | null;
  idempotency_key: string;
  event_channel: string;
  retry_count: number;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface TaskEventPayload {
  type:
    | 'task.queued'
    | 'task.running'
    | 'task.progress'
    | 'task.completed'
    | 'task.failed'
    | 'task.canceled'
    | 'task.updated';
  task_id: string;
  conversation_id: string;
  agent_id: string | null;
  agent_slug: string | null;
  agent_name: string | null;
  status: TaskStatus;
  progress: number;
  status_message?: string | null;
  result_content?: string | null;
  error_message?: string | null;
  billing?: CustomerBillingItem | null;
  timestamp: string;
}

export interface AgentChatResponseItem {
  task_id: string;
  agent_id: string;
  agent_slug: string;
  agent_name: string;
  agent_icon: string;
  status: TaskStatus;
  message_id: string | null;
  reply: string | null;
  error: string | null;
  billing: CustomerBillingItem | null;
}

export interface Phase2ChatOrchestrationResult {
  conversation_id: string;
  title: string;
  user_message_id: string;
  classification: MessageClassification;
  reply: string;
  message_id: string;
  background: boolean;
  mentions: { agent_id: string; agent_slug: string; agent_name: string }[];
  tasks: MkulimaTaskRecord[];
  active_tasks: MkulimaTaskRecord[];
  agent_responses: AgentChatResponseItem[];
  billing: CustomerBillingItem | null;
}

const HISTORY_LIMIT = 20;
const REDIS_STATE_TTL_SECONDS = 3600;

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asOptStr(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function normalizeTaskRow(row: Record<string, unknown>): MkulimaTaskRecord {
  return {
    id: asStr(row.id),
    conversation_id: asStr(row.conversation_id),
    user_id: asStr(row.user_id),
    parent_message_id: asOptStr(row.parent_message_id),
    result_message_id: asOptStr(row.result_message_id),
    agent_id: asOptStr(row.agent_id),
    agent_slug: asOptStr(row.agent_slug),
    agent_name: asOptStr(row.agent_name),
    classification: (row.classification as MessageClassification) || 'new_task',
    status: (row.status as TaskStatus) || 'queued',
    progress: Number(row.progress ?? 0),
    status_message: asOptStr(row.status_message),
    prompt: asStr(row.prompt),
    context_snapshot: row.context_snapshot ?? null,
    result_content: asOptStr(row.result_content),
    error_message: asOptStr(row.error_message),
    reservation_id: asOptStr(row.reservation_id),
    billing_record_id: asOptStr(row.billing_record_id),
    idempotency_key: asStr(row.idempotency_key),
    event_channel: asStr(row.event_channel),
    retry_count: Number(row.retry_count ?? 0),
    started_at: row.started_at instanceof Date ? row.started_at : null,
    completed_at: row.completed_at instanceof Date ? row.completed_at : null,
    created_at: row.created_at instanceof Date ? row.created_at : new Date(),
    updated_at: row.updated_at instanceof Date ? row.updated_at : new Date(),
  };
}

export function classifyIncomingMessage(
  message: string,
  activeTasksCount: number,
  mentionedAgentCount: number,
): MessageClassification {
  const text = (message ?? '').trim();

  if (
    /^(cancel|stop|abort|kill)\b/i.test(text) ||
    /\b(cancel|stop|abort|kill)\s+(the\s+|my\s+|current\s+|running\s+|that\s+|all\s+)?(task|tasks|job|run|operation|it|that|everything)\b/i.test(
      text,
    )
  ) {
    return 'cancellation_request';
  }

  if (
    /^(continue|resume|retry|try again|pick up|keep going)\b/i.test(text) ||
    /\b(continue|resume|retry|re-run|rerun)\s+(the\s+|my\s+|last\s+|failed\s+|that\s+)?(task|job|run|work|it|that)?\b/i.test(
      text,
    )
  ) {
    return 'continuation_request';
  }

  if (mentionedAgentCount > 0) {
    return 'agent_specific_instruction';
  }

  if (
    activeTasksCount > 0 &&
    (/\b(status|progress|how far|done yet|finished yet|still running|still working|working on|update on|eta|how is .* going|what are you doing)\b/i.test(
      text,
    ) ||
      (/\?\s*$/.test(text) &&
        /\b(task|tasks|agent|agents|job|running|progress|status)\b/i.test(
          text,
        )))
  ) {
    return 'question_about_task';
  }

  if (
    activeTasksCount > 0 &&
    /\b(also include|change the|update the|instead of|add to the|make sure it|focus more on|narrow it to|actually,?\s|modify the|adjust the)\b/i.test(
      text,
    )
  ) {
    return 'task_update';
  }

  return 'new_task';
}

@Injectable()
export class MkulimaTasksService {
  private readonly logger = new Logger(MkulimaTasksService.name);
  private readonly localBus = new EventEmitter();
  private readonly inFlightControllers = new Map<string, AbortController>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: AiProvider,
    private readonly billing: MkulimaBillingService,
    private readonly agents: MkulimaAgentsService,
    @Optional() private readonly redis?: RedisService,
  ) {
    this.localBus.setMaxListeners(200);
  }

  private taskStateKey(taskId: string): string {
    return 'mk:task:' + taskId + ':state';
  }

  private taskChannel(taskId: string): string {
    return 'mk:task:' + taskId + ':events';
  }

  private async publishTaskEvent(payload: TaskEventPayload): Promise<void> {
    const channel = this.taskChannel(payload.task_id);
    this.localBus.emit(channel, payload);

    try {
      const client = this.redis?.getClient();
      if (client) {
        const serialized = JSON.stringify(payload);
        await Promise.all([
          client.set(
            this.taskStateKey(payload.task_id),
            serialized,
            'EX',
            REDIS_STATE_TTL_SECONDS,
          ),
          client.publish(channel, serialized),
        ]);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        'Redis task event publish failed for ' + payload.task_id + ': ' + msg,
      );
    }
  }

  async listTasks(
    userId: string,
    filters?: { conversationId?: string; status?: string; limit?: number },
  ): Promise<MkulimaTaskRecord[]> {
    const where: Record<string, unknown> = { user_id: userId };
    if (filters?.conversationId) {
      where.conversation_id = filters.conversationId;
    }
    if (filters?.status) {
      where.status = filters.status;
    }
    const take = Math.min(Math.max(Number(filters?.limit) || 50, 1), 100);
    const rows = await this.prisma.mk_chat_tasks.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take,
    });
    return rows.map((r) =>
      normalizeTaskRow(r as unknown as Record<string, unknown>),
    );
  }

  async getActiveTasksCount(
    userId: string,
    conversationId: string,
  ): Promise<number> {
    const rows = await this.prisma.mk_chat_tasks.findMany({
      where: {
        user_id: userId,
        conversation_id: conversationId,
        status: { in: ['queued', 'running'] },
      },
      select: { id: true },
    });
    return rows.length;
  }

  async getTask(userId: string, taskId: string): Promise<MkulimaTaskRecord> {
    const row = await this.prisma.mk_chat_tasks.findFirst({
      where: { id: taskId, user_id: userId },
    });
    if (!row) throw new NotFoundException('Task not found');
    const task = normalizeTaskRow(row);

    if (task.status === 'queued' || task.status === 'running') {
      try {
        const client = this.redis?.getClient();
        if (client) {
          const cached = await client.get(this.taskStateKey(taskId));
          if (cached) {
            const parsed = JSON.parse(cached) as Partial<TaskEventPayload>;
            if (typeof parsed.progress === 'number') {
              task.progress = Math.max(task.progress, parsed.progress);
            }
            if (parsed.status_message) {
              task.status_message = parsed.status_message;
            }
          }
        }
      } catch {
        // PostgreSQL remains source of truth
      }
    }
    return task;
  }

  async subscribeTaskEvents(
    userId: string,
    taskId: string,
    onEvent: (event: TaskEventPayload) => void,
  ): Promise<{ task: MkulimaTaskRecord; unsubscribe: () => void }> {
    const task = await this.getTask(userId, taskId);
    const channel = this.taskChannel(taskId);
    const listener = (evt: TaskEventPayload) => onEvent(evt);
    this.localBus.on(channel, listener);
    return {
      task,
      unsubscribe: () => {
        this.localBus.off(channel, listener);
      },
    };
  }

  async orchestrateChat(
    userId: string,
    input: {
      message: string;
      conversation_id?: string;
      idempotency_key?: string;
      model?: string;
      language?: string;
      mentioned_agent_ids?: string[];
      mentioned_handles?: string[];
      background?: boolean;
      auto_select_agent?: boolean;
      target_task_id?: string;
    },
  ): Promise<Phase2ChatOrchestrationResult> {
    const message = (input.message ?? '').trim();
    if (!message || message.length > 4000) {
      throw new BadRequestException('Message must be 1-4000 characters');
    }

    let conv = input.conversation_id
      ? await this.prisma.ai_conversations.findFirst({
          where: { id: input.conversation_id, user_id: userId },
        })
      : null;
    if (input.conversation_id && !conv) {
      throw new NotFoundException('Conversation not found');
    }
    if (!conv) {
      conv = await this.prisma.ai_conversations.create({
        data: { user_id: userId, title: message.slice(0, 60) },
      });
    }

    const activeRows = await this.prisma.mk_chat_tasks.findMany({
      where: {
        user_id: userId,
        conversation_id: conv.id,
        status: { in: ['queued', 'running'] },
      },
      orderBy: { created_at: 'desc' },
    });
    const activeTasks = activeRows.map((r) =>
      normalizeTaskRow(r as unknown as Record<string, unknown>),
    );

    const mentionedAgents = await this.agents.resolveMentionedAgents(userId, {
      message,
      mentioned_agent_ids: input.mentioned_agent_ids,
      mentioned_handles: input.mentioned_handles,
    });

    const classification = classifyIncomingMessage(
      message,
      activeTasks.length,
      mentionedAgents.length,
    );

    const userMsg = await this.prisma.ai_messages.create({
      data: {
        conversation_id: conv.id,
        user_id: userId,
        role: 'user',
        content: message,
      },
    });

    if (mentionedAgents.length > 0) {
      await this.prisma.mk_chat_mentions.createMany({
        data: mentionedAgents.map((a) => ({
          conversation_id: conv.id,
          message_id: userMsg.id,
          user_id: userId,
          agent_id: a.id,
          agent_slug: a.slug,
        })),
      });
    }

    if (classification === 'question_about_task' && activeTasks.length > 0) {
      const lines = activeTasks.map(
        (t) =>
          '- ' +
          (t.agent_name ?? 'Mkulima') +
          ' (@' +
          (t.agent_slug ?? 'mkulima') +
          '): ' +
          t.status +
          ' (' +
          String(t.progress) +
          '%)' +
          (t.status_message ? ' - ' + t.status_message : ''),
      );
      const reply =
        'Here is the live status of your running tasks (none were interrupted):\n' +
        lines.join('\n');
      const assistantMsg = await this.prisma.ai_messages.create({
        data: {
          conversation_id: conv.id,
          user_id: userId,
          role: 'assistant',
          content: reply,
          tool_name: 'task_status',
        },
      });
      return {
        conversation_id: conv.id,
        title: conv.title ?? 'Mkulima Chat',
        user_message_id: userMsg.id,
        classification,
        reply,
        message_id: assistantMsg.id,
        background: false,
        mentions: [],
        tasks: [],
        active_tasks: activeTasks,
        agent_responses: [],
        billing: null,
      };
    }

    if (classification === 'cancellation_request' && activeTasks.length > 0) {
      const target =
        (input.target_task_id
          ? activeTasks.find((t) => t.id === input.target_task_id)
          : undefined) ?? activeTasks[0];
      const canceled = await this.cancelTask(userId, target.id);
      const reply =
        'Canceled task for ' +
        (canceled.agent_name ?? 'Mkulima') +
        '. Any unused reserved funds have been released back to your FARM Wallet.';
      const assistantMsg = await this.prisma.ai_messages.create({
        data: {
          conversation_id: conv.id,
          user_id: userId,
          role: 'assistant',
          content: reply,
          tool_name: 'task_cancel',
        },
      });
      const remaining = activeTasks.filter((t) => t.id !== target.id);
      return {
        conversation_id: conv.id,
        title: conv.title ?? 'Mkulima Chat',
        user_message_id: userMsg.id,
        classification,
        reply,
        message_id: assistantMsg.id,
        background: false,
        mentions: [],
        tasks: [canceled],
        active_tasks: remaining,
        agent_responses: [],
        billing: null,
      };
    }

    if (classification === 'task_update' && activeTasks.length > 0) {
      const target =
        (input.target_task_id
          ? activeTasks.find((t) => t.id === input.target_task_id)
          : undefined) ?? activeTasks[0];
      const prevContext =
        target.context_snapshot &&
        typeof target.context_snapshot === 'object' &&
        !Array.isArray(target.context_snapshot)
          ? (target.context_snapshot as Record<string, unknown>)
          : {};
      const existingUpdates: string[] = Array.isArray(
        prevContext.follow_up_updates,
      )
        ? prevContext.follow_up_updates.filter(
            (v): v is string => typeof v === 'string',
          )
        : [];
      const updatedContext = {
        ...prevContext,
        follow_up_updates: [...existingUpdates, message],
      };
      const updatedRow = await this.prisma.mk_chat_tasks.update({
        where: { id: target.id },
        data: {
          context_snapshot: updatedContext,
          status_message: 'Follow-up instruction attached',
          updated_at: new Date(),
        },
      });
      const updatedTask = normalizeTaskRow(updatedRow);
      await this.publishTaskEvent({
        type: 'task.updated',
        task_id: updatedTask.id,
        conversation_id: conv.id,
        agent_id: updatedTask.agent_id,
        agent_slug: updatedTask.agent_slug,
        agent_name: updatedTask.agent_name,
        status: updatedTask.status,
        progress: updatedTask.progress,
        status_message: updatedTask.status_message,
        timestamp: new Date().toISOString(),
      });
      const reply =
        'Added your follow-up note to the running ' +
        (updatedTask.agent_name ?? 'Mkulima') +
        ' task without interrupting it.';
      const assistantMsg = await this.prisma.ai_messages.create({
        data: {
          conversation_id: conv.id,
          user_id: userId,
          role: 'assistant',
          content: reply,
          tool_name: 'task_update',
        },
      });
      return {
        conversation_id: conv.id,
        title: conv.title ?? 'Mkulima Chat',
        user_message_id: userMsg.id,
        classification,
        reply,
        message_id: assistantMsg.id,
        background: false,
        mentions: [],
        tasks: [updatedTask],
        active_tasks: activeTasks,
        agent_responses: [],
        billing: null,
      };
    }

    if (classification === 'continuation_request') {
      const targetRow = input.target_task_id
        ? await this.prisma.mk_chat_tasks.findFirst({
            where: { id: input.target_task_id, user_id: userId },
          })
        : await this.prisma.mk_chat_tasks.findFirst({
            where: {
              user_id: userId,
              conversation_id: conv.id,
              status: { in: ['failed', 'canceled', 'completed'] },
            },
            orderBy: { updated_at: 'desc' },
          });

      if (targetRow) {
        const retried = await this.continueTask(userId, targetRow.id, {
          prompt: message,
          background: input.background,
        });
        return {
          conversation_id: conv.id,
          title: conv.title ?? 'Mkulima Chat',
          user_message_id: userMsg.id,
          classification,
          reply:
            retried.task.result_content ??
            'Continuing task for ' +
              (retried.task.agent_name ?? 'Mkulima') +
              '...',
          message_id: retried.task.result_message_id ?? userMsg.id,
          background: Boolean(input.background),
          mentions: retried.task.agent_id
            ? [
                {
                  agent_id: retried.task.agent_id,
                  agent_slug: retried.task.agent_slug ?? 'research',
                  agent_name: retried.task.agent_name ?? 'Mkulima',
                },
              ]
            : [],
          tasks: [retried.task],
          active_tasks: activeTasks,
          agent_responses: retried.response ? [retried.response] : [],
          billing: retried.billing,
        };
      }
    }

    if (!this.provider.isConfigured()) {
      throw new HttpException(
        'Mkulima AI is not configured yet.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const targetAgents: MkulimaAgentRecord[] =
      mentionedAgents.length > 0
        ? mentionedAgents
        : [await this.agents.selectBestAgent(userId, message)];

    const historyRows = await this.prisma.ai_messages.findMany({
      where: {
        conversation_id: conv.id,
        user_id: userId,
        role: { in: ['user', 'assistant'] },
      },
      orderBy: { created_at: 'desc' },
      take: HISTORY_LIMIT,
    });
    const historySnapshot = historyRows.reverse().map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    }));

    const createdTasks: {
      task: MkulimaTaskRecord;
      agent: MkulimaAgentRecord;
    }[] = [];

    for (let i = 0; i < targetAgents.length; i++) {
      const agent = targetAgents[i];
      const taskId = randomUUID();
      const baseKey = input.idempotency_key?.trim()
        ? input.idempotency_key.trim() + ':' + agent.slug + ':' + String(i)
        : 'mktask-' + taskId;
      const eventChannel = this.taskChannel(taskId);

      const row = await this.prisma.mk_chat_tasks.create({
        data: {
          id: taskId,
          conversation_id: conv.id,
          user_id: userId,
          parent_message_id: userMsg.id,
          agent_id: agent.id,
          agent_slug: agent.slug,
          agent_name: agent.name,
          classification,
          status: 'queued',
          progress: 5,
          status_message: 'Queued for ' + agent.name,
          prompt: message,
          context_snapshot: {
            conversation_id: conv.id,
            language: input.language ?? null,
            agent_slug: agent.slug,
            history_count: historySnapshot.length,
          },
          idempotency_key: baseKey,
          event_channel: eventChannel,
        },
      });

      const task = normalizeTaskRow(row);
      createdTasks.push({ task, agent });

      await this.publishTaskEvent({
        type: 'task.queued',
        task_id: task.id,
        conversation_id: conv.id,
        agent_id: agent.id,
        agent_slug: agent.slug,
        agent_name: agent.name,
        status: 'queued',
        progress: 5,
        status_message: task.status_message,
        timestamp: new Date().toISOString(),
      });
    }

    if (input.background) {
      for (const item of createdTasks) {
        void this.executeSingleAgentTask(item.task, item.agent, {
          history: historySnapshot,
          language: input.language,
          modelOverride: input.model,
          attempt: 1,
        }).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.error(
            'Background task ' + item.task.id + ' failed: ' + msg,
          );
        });
      }

      const launchedNames = targetAgents.map((a) => '@' + a.slug).join(', ');
      return {
        conversation_id: conv.id,
        title: conv.title ?? 'Mkulima Chat',
        user_message_id: userMsg.id,
        classification,
        reply:
          'Started ' +
          String(targetAgents.length) +
          ' background task(s) with ' +
          launchedNames +
          '. You can keep chatting while they run.',
        message_id: userMsg.id,
        background: true,
        mentions: targetAgents.map((a) => ({
          agent_id: a.id,
          agent_slug: a.slug,
          agent_name: a.name,
        })),
        tasks: createdTasks.map((c) => c.task),
        active_tasks: [...createdTasks.map((c) => c.task), ...activeTasks],
        agent_responses: [],
        billing: null,
      };
    }

    const execResults = await Promise.all(
      createdTasks.map((item) =>
        this.executeSingleAgentTask(item.task, item.agent, {
          history: historySnapshot,
          language: input.language,
          modelOverride: input.model,
          attempt: 1,
        }),
      ),
    );

    const updatedTasks = execResults.map((r) => r.task);
    const agentResponses = execResults.map((r) => r.response);

    const firstHardError = execResults.find(
      (r) => r.hardException instanceof HttpException,
    )?.hardException;
    if (
      execResults.every((r) => r.task.status === 'failed') &&
      firstHardError
    ) {
      throw firstHardError;
    }

    const aggregatedReply =
      agentResponses.length === 1
        ? (agentResponses[0].reply ?? agentResponses[0].error ?? '')
        : agentResponses
            .map(
              (r) =>
                '### ' +
                r.agent_name +
                ' (@' +
                r.agent_slug +
                ')\n' +
                (r.reply ?? 'Error: ' + (r.error ?? 'Task failed')),
            )
            .join('\n\n');

    const lastMessageId =
      agentResponses.find((r) => r.message_id)?.message_id ?? userMsg.id;
    const primaryBilling =
      agentResponses.find((r) => r.billing !== null)?.billing ?? null;

    await this.prisma.ai_conversations.update({
      where: { id: conv.id },
      data: { updated_at: new Date() },
    });

    return {
      conversation_id: conv.id,
      title: conv.title ?? 'Mkulima Chat',
      user_message_id: userMsg.id,
      classification,
      reply: aggregatedReply,
      message_id: lastMessageId,
      background: false,
      mentions: targetAgents.map((a) => ({
        agent_id: a.id,
        agent_slug: a.slug,
        agent_name: a.name,
      })),
      tasks: updatedTasks,
      active_tasks: activeTasks,
      agent_responses: agentResponses,
      billing: primaryBilling,
    };
  }

  private async executeSingleAgentTask(
    task: MkulimaTaskRecord,
    agent: MkulimaAgentRecord,
    opts: {
      history: { role: 'user' | 'assistant'; content: string }[];
      language?: string;
      modelOverride?: string;
      attempt: number;
      reservationIdempotencyKey?: string;
    },
  ): Promise<{
    task: MkulimaTaskRecord;
    response: AgentChatResponseItem;
    billing: CustomerBillingItem | null;
    hardException?: HttpException;
  }> {
    this.agents.assertAgentPermission(agent, 'chat:write');

    const model = this.provider.model(
      opts.modelOverride || agent.model_config.model,
    );
    const abortCtrl = new AbortController();
    this.inFlightControllers.set(task.id, abortCtrl);

    const runId = randomUUID();
    const resIdempotencyKey =
      opts.reservationIdempotencyKey ?? task.idempotency_key;

    let reservationId: string | null = null;
    try {
      const reservationRes = await this.billing.reserveForOperation({
        userId: task.user_id,
        idempotencyKey: resIdempotencyKey,
        model,
        provider: 'xai',
        conversationId: task.conversation_id,
        taskId: task.id,
        promptChars: task.prompt.length + agent.system_instructions.length,
      });

      if (reservationRes.duplicate) {
        const existingReceipt = reservationRes.existing_receipt ?? null;
        return {
          task,
          response: {
            task_id: task.id,
            agent_id: agent.id,
            agent_slug: agent.slug,
            agent_name: agent.name,
            agent_icon: agent.icon,
            status: task.status,
            message_id: task.result_message_id,
            reply: task.result_content,
            error: null,
            billing: existingReceipt,
          },
          billing: existingReceipt,
        };
      }

      reservationId = reservationRes.reservation.id;
      const startedAt = new Date();

      await this.prisma.mk_agent_runs.create({
        data: {
          id: runId,
          task_id: task.id,
          agent_id: agent.id,
          user_id: task.user_id,
          conversation_id: task.conversation_id,
          attempt: opts.attempt,
          status: 'running',
          model,
          reservation_id: reservationId,
          started_at: startedAt,
        },
      });

      await this.prisma.mk_chat_tasks.update({
        where: { id: task.id },
        data: {
          status: 'running',
          progress: 25,
          status_message: agent.name + ' is working...',
          reservation_id: reservationId,
          started_at: startedAt,
          updated_at: startedAt,
        },
      });

      await this.publishTaskEvent({
        type: 'task.running',
        task_id: task.id,
        conversation_id: task.conversation_id,
        agent_id: agent.id,
        agent_slug: agent.slug,
        agent_name: agent.name,
        status: 'running',
        progress: 25,
        status_message: agent.name + ' is working...',
        timestamp: startedAt.toISOString(),
      });

      if (abortCtrl.signal.aborted) {
        throw new Error('TASK_CANCELED');
      }

      const langNote = opts.language?.trim()
        ? '\nPrefer replying in: ' + opts.language.trim()
        : '';
      const systemPrompt =
        agent.system_instructions +
        langNote +
        '\n\n[Backend Security Boundary]\nYou are ' +
        agent.name +
        ' (@' +
        agent.slug +
        ') inside FARM Mkulima AI.\nFARM is the in-app currency (1 FARM = 1 KSh).\nYour backend-enforced permissions are: ' +
        agent.permissions.join(', ') +
        '.\nYou MUST NOT claim to bypass wallet billing, admin controls, or permissions.';

      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        ...opts.history,
        { role: 'user', content: task.prompt },
      ];

      const completion = await this.provider.complete(messages, [], { model });

      const currentCheck = await this.prisma.mk_chat_tasks.findUnique({
        where: { id: task.id },
        select: { status: true },
      });
      if (abortCtrl.signal.aborted || currentCheck?.status === 'canceled') {
        await this.billing
          .releaseReservation(reservationId, 'cancelled')
          .catch(() => undefined);
        await this.prisma.mk_agent_runs
          .update({
            where: { id: runId },
            data: { status: 'canceled', completed_at: new Date() },
          })
          .catch(() => undefined);
        const canceledTask = await this.getTask(task.user_id, task.id);
        return {
          task: canceledTask,
          response: {
            task_id: task.id,
            agent_id: agent.id,
            agent_slug: agent.slug,
            agent_name: agent.name,
            agent_icon: agent.icon,
            status: 'canceled',
            message_id: null,
            reply: null,
            error: 'Task was canceled',
            billing: null,
          },
          billing: null,
        };
      }

      const reply = (completion.content ?? '').trim();

      let customerReceipt: CustomerBillingItem | null = null;
      let billingRecordId: string | null = null;
      if (completion.usage) {
        const settled = await this.billing.settleReservation({
          reservationId,
          userId: task.user_id,
          usages: [completion.usage],
          conversationId: task.conversation_id,
          taskId: task.id,
        });
        customerReceipt = settled.customer_receipt;
        billingRecordId = asOptStr(settled.record?.id);
      } else {
        await this.billing.releaseReservation(reservationId, 'no_usage');
      }

      const savedMsg = await this.prisma.ai_messages.create({
        data: {
          conversation_id: task.conversation_id,
          user_id: task.user_id,
          role: 'assistant',
          content: reply,
          tool_name: 'agent:' + agent.slug,
        },
      });

      const completedAt = new Date();
      const updatedTaskRow = await this.prisma.mk_chat_tasks.update({
        where: { id: task.id },
        data: {
          status: 'completed',
          progress: 100,
          status_message: agent.name + ' finished',
          result_message_id: savedMsg.id,
          result_content: reply,
          error_message: null,
          billing_record_id: billingRecordId,
          completed_at: completedAt,
          updated_at: completedAt,
        },
      });

      await this.prisma.mk_agent_runs.update({
        where: { id: runId },
        data: {
          status: 'completed',
          prompt_tokens: Number(completion.usage?.prompt_tokens ?? 0),
          completion_tokens: Number(completion.usage?.output_tokens ?? 0),
          billing_record_id: billingRecordId,
          completed_at: completedAt,
        },
      });

      await this.prisma.mk_agents
        .update({
          where: { id: agent.id },
          data: { usage_count: { increment: 1 }, last_used_at: completedAt },
        })
        .catch(() => undefined);

      const finalTask = normalizeTaskRow(updatedTaskRow);

      await this.publishTaskEvent({
        type: 'task.completed',
        task_id: finalTask.id,
        conversation_id: finalTask.conversation_id,
        agent_id: agent.id,
        agent_slug: agent.slug,
        agent_name: agent.name,
        status: 'completed',
        progress: 100,
        status_message: finalTask.status_message,
        result_content: reply,
        billing: customerReceipt,
        timestamp: completedAt.toISOString(),
      });

      return {
        task: finalTask,
        response: {
          task_id: finalTask.id,
          agent_id: agent.id,
          agent_slug: agent.slug,
          agent_name: agent.name,
          agent_icon: agent.icon,
          status: 'completed',
          message_id: savedMsg.id,
          reply,
          error: null,
          billing: customerReceipt,
        },
        billing: customerReceipt,
      };
    } catch (err) {
      const isCanceled =
        err instanceof Error && err.message === 'TASK_CANCELED';
      if (reservationId) {
        await this.billing
          .releaseReservation(
            reservationId,
            isCanceled ? 'cancelled' : 'failed',
          )
          .catch(() => undefined);
      }

      const errorMessage =
        err instanceof Error ? err.message : 'Agent execution failed';
      const failedAt = new Date();
      const targetStatus: TaskStatus = isCanceled ? 'canceled' : 'failed';

      const updatedTaskRow = await this.prisma.mk_chat_tasks.update({
        where: { id: task.id },
        data: {
          status: targetStatus,
          status_message: isCanceled ? 'Task canceled' : agent.name + ' failed',
          error_message: isCanceled ? null : errorMessage,
          completed_at: failedAt,
          updated_at: failedAt,
        },
      });

      await this.prisma.mk_agent_runs
        .update({
          where: { id: runId },
          data: {
            status: targetStatus,
            error_message: isCanceled ? null : errorMessage,
            completed_at: failedAt,
          },
        })
        .catch(() => undefined);

      const failedTask = normalizeTaskRow(updatedTaskRow);

      await this.publishTaskEvent({
        type: isCanceled ? 'task.canceled' : 'task.failed',
        task_id: failedTask.id,
        conversation_id: failedTask.conversation_id,
        agent_id: agent.id,
        agent_slug: agent.slug,
        agent_name: agent.name,
        status: targetStatus,
        progress: failedTask.progress,
        status_message: failedTask.status_message,
        error_message: failedTask.error_message,
        timestamp: failedAt.toISOString(),
      });

      return {
        task: failedTask,
        response: {
          task_id: failedTask.id,
          agent_id: agent.id,
          agent_slug: agent.slug,
          agent_name: agent.name,
          agent_icon: agent.icon,
          status: targetStatus,
          message_id: null,
          reply: null,
          error: errorMessage,
          billing: null,
        },
        billing: null,
        hardException: err instanceof HttpException ? err : undefined,
      };
    } finally {
      this.inFlightControllers.delete(task.id);
    }
  }

  async cancelTask(userId: string, taskId: string): Promise<MkulimaTaskRecord> {
    const task = await this.getTask(userId, taskId);
    if (task.status === 'completed') {
      throw new ConflictException('Completed tasks cannot be canceled');
    }
    if (task.status === 'canceled') {
      return task;
    }

    const ctrl = this.inFlightControllers.get(taskId);
    if (ctrl) {
      ctrl.abort();
      this.inFlightControllers.delete(taskId);
    }

    if (task.reservation_id) {
      await this.billing
        .releaseReservation(task.reservation_id, 'cancelled')
        .catch(() => undefined);
    }

    const now = new Date();
    const updatedRow = await this.prisma.mk_chat_tasks.update({
      where: { id: taskId },
      data: {
        status: 'canceled',
        status_message: 'Canceled by user',
        completed_at: now,
        updated_at: now,
      },
    });

    await this.prisma.mk_agent_runs
      .updateMany({
        where: { task_id: taskId, status: { in: ['queued', 'running'] } },
        data: { status: 'canceled', completed_at: now },
      })
      .catch(() => undefined);

    const canceledTask = normalizeTaskRow(updatedRow);

    await this.publishTaskEvent({
      type: 'task.canceled',
      task_id: canceledTask.id,
      conversation_id: canceledTask.conversation_id,
      agent_id: canceledTask.agent_id,
      agent_slug: canceledTask.agent_slug,
      agent_name: canceledTask.agent_name,
      status: 'canceled',
      progress: canceledTask.progress,
      status_message: canceledTask.status_message,
      timestamp: now.toISOString(),
    });

    return canceledTask;
  }

  async continueTask(
    userId: string,
    taskId: string,
    input?: { prompt?: string; background?: boolean; model?: string },
  ): Promise<{
    task: MkulimaTaskRecord;
    response: AgentChatResponseItem | null;
    billing: CustomerBillingItem | null;
  }> {
    if (!this.provider.isConfigured()) {
      throw new HttpException(
        'Mkulima AI is not configured yet.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const existing = await this.getTask(userId, taskId);
    if (existing.status === 'running' || existing.status === 'queued') {
      throw new ConflictException('Task is already running');
    }

    if (existing.status === 'failed' && existing.reservation_id) {
      await this.billing
        .releaseReservation(existing.reservation_id, 'failed')
        .catch(() => undefined);
    }

    const agent = existing.agent_id
      ? await this.agents.getAgentForUser(userId, existing.agent_id)
      : await this.agents.selectBestAgent(userId, existing.prompt);

    const nextRetryCount = existing.retry_count + 1;
    const nextPrompt = input?.prompt?.trim()
      ? existing.prompt +
        '\n\n[Continuation / Follow-up]\n' +
        input.prompt.trim()
      : existing.prompt;

    const retryIdempotencyKey =
      'mktask-retry-' +
      existing.id +
      '-' +
      String(nextRetryCount) +
      '-' +
      randomUUID().slice(0, 8);

    const updatedRow = await this.prisma.mk_chat_tasks.update({
      where: { id: existing.id },
      data: {
        status: 'queued',
        progress: 5,
        status_message:
          'Retrying with ' +
          agent.name +
          ' (attempt ' +
          String(nextRetryCount + 1) +
          ')',
        prompt: nextPrompt,
        error_message: null,
        retry_count: nextRetryCount,
        completed_at: null,
        updated_at: new Date(),
      },
    });
    const queuedTask = normalizeTaskRow(updatedRow);

    const historyRows = await this.prisma.ai_messages.findMany({
      where: {
        conversation_id: queuedTask.conversation_id,
        user_id: userId,
        role: { in: ['user', 'assistant'] },
      },
      orderBy: { created_at: 'desc' },
      take: HISTORY_LIMIT,
    });
    const history = historyRows.reverse().map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    }));

    if (input?.background) {
      void this.executeSingleAgentTask(queuedTask, agent, {
        history,
        modelOverride: input?.model,
        attempt: nextRetryCount + 1,
        reservationIdempotencyKey: retryIdempotencyKey,
      }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          'Background retry for ' + queuedTask.id + ' failed: ' + msg,
        );
      });
      return { task: queuedTask, response: null, billing: null };
    }

    const result = await this.executeSingleAgentTask(queuedTask, agent, {
      history,
      modelOverride: input?.model,
      attempt: nextRetryCount + 1,
      reservationIdempotencyKey: retryIdempotencyKey,
    });

    if (result.hardException) {
      throw result.hardException;
    }

    return {
      task: result.task,
      response: result.response,
      billing: result.billing,
    };
  }
}
