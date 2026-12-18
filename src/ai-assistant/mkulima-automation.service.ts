import { randomUUID } from 'crypto';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AiProvider, ChatMessage, ProviderUsage } from './ai-provider';
import {
  CUSTOMER_BILLING_DESCRIPTION,
  formatCustomerBillingLabel,
  LOW_BALANCE_MESSAGE,
  MkulimaBillingService,
} from './mkulima-billing.service';

export const AUTOMATION_TRIGGER_TYPES = [
  'schedule',
  'event',
  'webhook',
  'manual',
] as const;
export type AutomationTriggerType = (typeof AUTOMATION_TRIGGER_TYPES)[number];

export const AUTOMATION_STATUSES = [
  'active',
  'paused',
  'paused_low_balance',
  'disabled',
] as const;
export type AutomationStatus = (typeof AUTOMATION_STATUSES)[number];

export const MAX_CONSECUTIVE_FAILURES = 3;
export const PAUSED_LOW_BALANCE_LABEL = 'Paused — Top up FARM Wallet';

export interface CreateAutomationInput {
  name: string;
  description?: string | null;
  agent_id?: string | null;
  trigger_type?: string;
  cron_expression?: string | null;
  timezone?: string | null;
  event_type?: string | null;
  prompt: string;
  max_cost_per_run_farm?: number | null;
}

export interface UpdateAutomationInput {
  name?: string;
  description?: string | null;
  agent_id?: string | null;
  trigger_type?: string;
  cron_expression?: string | null;
  timezone?: string | null;
  event_type?: string | null;
  prompt?: string;
  max_cost_per_run_farm?: number | null;
}

export interface CustomerAutomationView {
  id: string;
  agent_id: string | null;
  name: string;
  description: string | null;
  trigger_type: string;
  cron_expression: string | null;
  timezone: string;
  event_type: string | null;
  prompt: string;
  status: string;
  status_label: string;
  max_cost_per_run_farm: number | null;
  last_run_at: Date | null;
  next_run_at: Date | null;
  failure_count: number;
  pause_reason: string | null;
  needs_top_up: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface CustomerAutomationRunView {
  id: string;
  automation_id: string;
  status: string;
  trigger_source: string;
  output_summary: string | null;
  error_message: string | null;
  billing_description: string;
  billing_display_label: string;
  amount_farm: number;
  currency: string;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

/**
 * Compute the next scheduled execution timestamp from a cron preset or standard
 * 5-field cron expression. Never throws on unknown formats — falls back to +1h.
 */
export function computeNextRunAt(
  cronExpression: string | null | undefined,
  from = new Date(),
): Date | null {
  const expr = (cronExpression ?? '').trim().toLowerCase();
  if (!expr) return null;

  const baseMs = from.getTime();
  if (expr === 'every_15m' || expr === '*/15 * * * *') {
    return new Date(baseMs + 15 * 60 * 1000);
  }
  if (expr === 'every_30m' || expr === '*/30 * * * *') {
    return new Date(baseMs + 30 * 60 * 1000);
  }
  if (expr === 'hourly' || expr === '0 * * * *') {
    return new Date(baseMs + 60 * 60 * 1000);
  }
  if (expr === 'daily' || expr === '0 9 * * *' || expr === '0 8 * * *') {
    return new Date(baseMs + 24 * 60 * 60 * 1000);
  }
  if (expr === 'weekly' || expr === '0 9 * * 1') {
    return new Date(baseMs + 7 * 24 * 60 * 60 * 1000);
  }

  const stepMinMatch = /^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/.exec(expr);
  if (stepMinMatch) {
    const mins = Math.min(Math.max(Number(stepMinMatch[1]) || 15, 5), 1440);
    return new Date(baseMs + mins * 60 * 1000);
  }

  const stepHourMatch = /^0\s+\*\/(\d+)\s+\*\s+\*\s+\*$/.exec(expr);
  if (stepHourMatch) {
    const hrs = Math.min(Math.max(Number(stepHourMatch[1]) || 1, 1), 168);
    return new Date(baseMs + hrs * 60 * 60 * 1000);
  }

  // Standard 5-part cron fallback: schedule 24h out if day/hour specified, else 1h
  const parts = expr.split(/\s+/);
  if (parts.length === 5 && parts[1] !== '*') {
    return new Date(baseMs + 24 * 60 * 60 * 1000);
  }
  return new Date(baseMs + 60 * 60 * 1000);
}

function statusToLabel(status: string): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'paused_low_balance':
      return PAUSED_LOW_BALANCE_LABEL;
    case 'paused':
      return 'Paused';
    case 'disabled':
      return 'Disabled';
    default:
      return status;
  }
}

function isLowBalanceOrLimitError(err: unknown): boolean {
  if (err instanceof HttpException) {
    const status = err.getStatus();
    if (status === Number(HttpStatus.PAYMENT_REQUIRED)) return true;
    const msg = err.message.toLowerCase();
    if (
      msg.includes('balance') ||
      msg.includes('insufficient') ||
      msg.includes('spending limit') ||
      msg.includes('top up')
    ) {
      return true;
    }
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes('insufficient') ||
      msg.includes('balance is too low') ||
      msg.includes('spending limit')
    );
  }
  return false;
}

@Injectable()
export class MkulimaAutomationService {
  private readonly logger = new Logger(MkulimaAutomationService.name);
  private tickRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: MkulimaBillingService,
    private readonly aiProvider: AiProvider,
  ) {}

  sanitizeAutomation(row: {
    id: string;
    agent_id: string | null;
    name: string;
    description: string | null;
    trigger_type: string;
    cron_expression: string | null;
    timezone: string;
    event_type: string | null;
    prompt: string;
    status: string;
    max_cost_per_run_farm: unknown;
    last_run_at: Date | null;
    next_run_at: Date | null;
    failure_count: number;
    pause_reason: string | null;
    created_at: Date;
    updated_at: Date;
  }): CustomerAutomationView {
    return {
      id: row.id,
      agent_id: row.agent_id,
      name: row.name,
      description: row.description,
      trigger_type: row.trigger_type,
      cron_expression: row.cron_expression,
      timezone: row.timezone,
      event_type: row.event_type,
      prompt: row.prompt,
      status: row.status,
      status_label: statusToLabel(row.status),
      max_cost_per_run_farm:
        row.max_cost_per_run_farm !== null &&
        row.max_cost_per_run_farm !== undefined
          ? Number(row.max_cost_per_run_farm)
          : null,
      last_run_at: row.last_run_at,
      next_run_at: row.next_run_at,
      failure_count: row.failure_count,
      pause_reason: row.pause_reason,
      needs_top_up: row.status === 'paused_low_balance',
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /**
   * Customer-facing run view — strictly "Mkulima Usage Fees", never exposes
   * provider costs, 20% service fees, or margins.
   */
  sanitizeRun(row: {
    id: string;
    automation_id: string;
    status: string;
    trigger_source: string;
    output_summary: string | null;
    error_message: string | null;
    customer_charge_farm: unknown;
    started_at: Date | null;
    completed_at: Date | null;
    created_at: Date;
  }): CustomerAutomationRunView {
    const amount = Number(row.customer_charge_farm ?? 0);
    return {
      id: row.id,
      automation_id: row.automation_id,
      status: row.status,
      trigger_source: row.trigger_source,
      output_summary: row.output_summary,
      error_message: row.error_message,
      billing_description: CUSTOMER_BILLING_DESCRIPTION,
      billing_display_label: formatCustomerBillingLabel(amount),
      amount_farm: amount,
      currency: 'FARM',
      started_at: row.started_at,
      completed_at: row.completed_at,
      created_at: row.created_at,
    };
  }

  private async requireOwnedAutomation(userId: string, automationId: string) {
    const row = await this.prisma.mk_automations.findUnique({
      where: { id: automationId },
    });
    if (!row || row.user_id !== userId) {
      throw new NotFoundException('Automation not found');
    }
    return row;
  }

  private validateTriggerType(raw?: string): AutomationTriggerType {
    const t = (raw ?? 'schedule').trim().toLowerCase();
    if (!AUTOMATION_TRIGGER_TYPES.includes(t as AutomationTriggerType)) {
      throw new BadRequestException(
        `Invalid trigger_type. Allowed: ${AUTOMATION_TRIGGER_TYPES.join(', ')}`,
      );
    }
    return t as AutomationTriggerType;
  }

  async listAutomations(userId: string): Promise<{
    automations: CustomerAutomationView[];
  }> {
    const rows = await this.prisma.mk_automations.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
    });
    return { automations: rows.map((r) => this.sanitizeAutomation(r)) };
  }

  async getAutomation(
    userId: string,
    automationId: string,
  ): Promise<CustomerAutomationView> {
    const row = await this.requireOwnedAutomation(userId, automationId);
    return this.sanitizeAutomation(row);
  }

  async createAutomation(
    userId: string,
    input: CreateAutomationInput,
  ): Promise<CustomerAutomationView> {
    const name = (input.name ?? '').trim();
    const prompt = (input.prompt ?? '').trim();
    if (!name || name.length > 140) {
      throw new BadRequestException(
        'Automation name is required (1-140 chars)',
      );
    }
    if (!prompt || prompt.length > 8000) {
      throw new BadRequestException(
        'Automation prompt is required (1-8000 chars)',
      );
    }

    const triggerType = this.validateTriggerType(input.trigger_type);
    const cronExpression =
      triggerType === 'schedule'
        ? (input.cron_expression ?? 'daily').trim()
        : input.cron_expression?.trim() || null;
    const eventType =
      triggerType === 'event'
        ? (input.event_type ?? '').trim() || null
        : input.event_type?.trim() || null;

    if (triggerType === 'event' && !eventType) {
      throw new BadRequestException(
        'event_type is required for event-triggered automations',
      );
    }

    let maxCost: number | null = null;
    if (
      input.max_cost_per_run_farm !== undefined &&
      input.max_cost_per_run_farm !== null
    ) {
      const n = Number(input.max_cost_per_run_farm);
      if (!Number.isFinite(n) || n <= 0) {
        throw new BadRequestException(
          'max_cost_per_run_farm must be a positive number',
        );
      }
      maxCost = n;
    }

    if (input.agent_id) {
      const agent = await this.prisma.mk_agents.findUnique({
        where: { id: input.agent_id },
      });
      if (!agent || (!agent.is_built_in && agent.owner_user_id !== userId)) {
        throw new BadRequestException('Selected agent is not available');
      }
    }

    const now = new Date();
    const nextRunAt =
      triggerType === 'schedule' ? computeNextRunAt(cronExpression, now) : null;

    const created = await this.prisma.mk_automations.create({
      data: {
        user_id: userId,
        agent_id: input.agent_id ?? null,
        name,
        description: input.description?.trim().slice(0, 500) || null,
        trigger_type: triggerType,
        cron_expression: cronExpression,
        timezone: (input.timezone ?? 'Africa/Nairobi').trim().slice(0, 64),
        event_type: eventType,
        prompt,
        status: 'active',
        max_cost_per_run_farm: maxCost,
        next_run_at: nextRunAt,
        failure_count: 0,
      },
    });

    return this.sanitizeAutomation(created);
  }

  async updateAutomation(
    userId: string,
    automationId: string,
    input: UpdateAutomationInput,
  ): Promise<CustomerAutomationView> {
    const existing = await this.requireOwnedAutomation(userId, automationId);

    const data: Record<string, unknown> = { updated_at: new Date() };
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name || name.length > 140) {
        throw new BadRequestException('Automation name must be 1-140 chars');
      }
      data.name = name;
    }
    if (input.description !== undefined) {
      data.description = input.description?.trim().slice(0, 500) || null;
    }
    if (input.prompt !== undefined) {
      const prompt = input.prompt.trim();
      if (!prompt || prompt.length > 8000) {
        throw new BadRequestException('Prompt must be 1-8000 chars');
      }
      data.prompt = prompt;
    }
    if (input.agent_id !== undefined) {
      if (input.agent_id) {
        const agent = await this.prisma.mk_agents.findUnique({
          where: { id: input.agent_id },
        });
        if (!agent || (!agent.is_built_in && agent.owner_user_id !== userId)) {
          throw new BadRequestException('Selected agent is not available');
        }
      }
      data.agent_id = input.agent_id || null;
    }

    const nextTriggerType =
      input.trigger_type !== undefined
        ? this.validateTriggerType(input.trigger_type)
        : (existing.trigger_type as AutomationTriggerType);
    if (input.trigger_type !== undefined) {
      data.trigger_type = nextTriggerType;
    }

    const nextCron =
      input.cron_expression !== undefined
        ? input.cron_expression?.trim() || null
        : existing.cron_expression;
    if (input.cron_expression !== undefined) {
      data.cron_expression = nextCron;
    }

    if (input.timezone !== undefined) {
      data.timezone = (input.timezone ?? 'Africa/Nairobi').trim().slice(0, 64);
    }
    if (input.event_type !== undefined) {
      data.event_type = input.event_type?.trim() || null;
    }
    if (input.max_cost_per_run_farm !== undefined) {
      if (input.max_cost_per_run_farm === null) {
        data.max_cost_per_run_farm = null;
      } else {
        const n = Number(input.max_cost_per_run_farm);
        if (!Number.isFinite(n) || n <= 0) {
          throw new BadRequestException(
            'max_cost_per_run_farm must be a positive number',
          );
        }
        data.max_cost_per_run_farm = n;
      }
    }

    if (
      nextTriggerType === 'schedule' &&
      (input.trigger_type !== undefined || input.cron_expression !== undefined)
    ) {
      data.next_run_at = computeNextRunAt(nextCron, new Date());
    } else if (nextTriggerType !== 'schedule') {
      data.next_run_at = null;
    }

    const updated = await this.prisma.mk_automations.update({
      where: { id: existing.id },
      data,
    });
    return this.sanitizeAutomation(updated);
  }

  async deleteAutomation(
    userId: string,
    automationId: string,
  ): Promise<{ deleted: true; id: string }> {
    const existing = await this.requireOwnedAutomation(userId, automationId);
    await this.prisma.mk_automations.delete({ where: { id: existing.id } });
    return { deleted: true, id: existing.id };
  }

  async pauseAutomation(
    userId: string,
    automationId: string,
  ): Promise<CustomerAutomationView> {
    const existing = await this.requireOwnedAutomation(userId, automationId);
    const updated = await this.prisma.mk_automations.update({
      where: { id: existing.id },
      data: {
        status: 'paused',
        pause_reason: 'Paused by user',
        updated_at: new Date(),
      },
    });
    return this.sanitizeAutomation(updated);
  }

  async resumeAutomation(
    userId: string,
    automationId: string,
  ): Promise<CustomerAutomationView> {
    const existing = await this.requireOwnedAutomation(userId, automationId);
    const now = new Date();
    const nextRunAt =
      existing.trigger_type === 'schedule'
        ? computeNextRunAt(existing.cron_expression, now)
        : null;
    const updated = await this.prisma.mk_automations.update({
      where: { id: existing.id },
      data: {
        status: 'active',
        failure_count: 0,
        pause_reason: null,
        next_run_at: nextRunAt,
        updated_at: now,
      },
    });
    return this.sanitizeAutomation(updated);
  }

  async listRuns(
    userId: string,
    automationId: string,
    limit = 30,
  ): Promise<{ runs: CustomerAutomationRunView[] }> {
    const existing = await this.requireOwnedAutomation(userId, automationId);
    const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const rows = await this.prisma.mk_automation_runs.findMany({
      where: { automation_id: existing.id, user_id: userId },
      orderBy: { created_at: 'desc' },
      take: safeLimit,
    });
    return { runs: rows.map((r) => this.sanitizeRun(r)) };
  }

  /**
   * Manual trigger from the customer API (enforces ownership + prepaid FARM Wallet gate).
   */
  async triggerRun(
    userId: string,
    automationId: string,
    opts?: {
      trigger_source?: AutomationTriggerType;
      trigger_payload?: Record<string, unknown>;
      idempotency_key?: string;
    },
  ): Promise<{
    automation: CustomerAutomationView;
    run: CustomerAutomationRunView;
  }> {
    const automation = await this.requireOwnedAutomation(userId, automationId);
    return this.executeAutomationRun(automation, {
      triggerSource: opts?.trigger_source ?? 'manual',
      triggerPayload: opts?.trigger_payload,
      idempotencyKey: opts?.idempotency_key,
    });
  }

  /**
   * Core execution engine with mandatory prepaid FARM Wallet gate:
   * 1. Atomically reserve funds BEFORE calling Grok.
   * 2. If balance is insufficient: NEVER call Grok, record skipped_insufficient_funds,
   *    auto-pause automation as paused_low_balance ("Paused — Top up FARM Wallet").
   * 3. On success: settle actual Grok usage via MkulimaBillingService ("Mkulima Usage Fees").
   * 4. On failure: release reservation cleanly, increment failure_count, and trigger
   *    circuit breaker + mk_system_alerts at MAX_CONSECUTIVE_FAILURES.
   */
  async executeAutomationRun(
    automation: {
      id: string;
      user_id: string;
      agent_id: string | null;
      name: string;
      description: string | null;
      trigger_type: string;
      cron_expression: string | null;
      timezone: string;
      event_type: string | null;
      prompt: string;
      status: string;
      max_cost_per_run_farm: unknown;
      last_run_at: Date | null;
      next_run_at: Date | null;
      failure_count: number;
      pause_reason: string | null;
      created_at: Date;
      updated_at: Date;
    },
    opts: {
      triggerSource: AutomationTriggerType;
      triggerPayload?: Record<string, unknown>;
      idempotencyKey?: string;
    },
  ): Promise<{
    automation: CustomerAutomationView;
    run: CustomerAutomationRunView;
  }> {
    const now = new Date();
    const idempotencyKey =
      opts.idempotencyKey?.trim() || `mkauto-${automation.id}-${randomUUID()}`;

    // Idempotency guard: if this exact run key already ran, return it without double-charging.
    const existingRun = await this.prisma.mk_automation_runs.findUnique({
      where: { idempotency_key: idempotencyKey },
    });
    if (existingRun) {
      return {
        automation: this.sanitizeAutomation(automation),
        run: this.sanitizeRun(existingRun),
      };
    }

    const model = this.aiProvider.model();
    const maxCap =
      automation.max_cost_per_run_farm !== null &&
      automation.max_cost_per_run_farm !== undefined
        ? Number(automation.max_cost_per_run_farm)
        : undefined;

    // Create initial queued run record
    const runRecord = await this.prisma.mk_automation_runs.create({
      data: {
        automation_id: automation.id,
        user_id: automation.user_id,
        idempotency_key: idempotencyKey,
        status: 'queued',
        trigger_source: opts.triggerSource,
        trigger_payload_json: (opts.triggerPayload ??
          Prisma.JsonNull) as Prisma.InputJsonValue,
      },
    });

    // Step 1: MANDATORY PREPAID FARM WALLET GATE
    let reservationId: string;
    try {
      const res = await this.billing.reserveForOperation({
        userId: automation.user_id,
        idempotencyKey: `res-${idempotencyKey}`,
        model,
        provider: 'xai',
        taskId: runRecord.id,
        promptChars: automation.prompt.length + 500,
        estimatedMaxChargeFarm: maxCap && maxCap > 0 ? maxCap : undefined,
      });
      reservationId = res.reservation.id;
    } catch (err) {
      if (isLowBalanceOrLimitError(err)) {
        const skippedRun = await this.prisma.mk_automation_runs.update({
          where: { id: runRecord.id },
          data: {
            status: 'skipped_insufficient_funds',
            error_message: LOW_BALANCE_MESSAGE,
            customer_charge_farm: 0,
            completed_at: new Date(),
          },
        });
        const pausedAuto = await this.prisma.mk_automations.update({
          where: { id: automation.id },
          data: {
            status: 'paused_low_balance',
            pause_reason: PAUSED_LOW_BALANCE_LABEL,
            updated_at: new Date(),
          },
        });
        return {
          automation: this.sanitizeAutomation(pausedAuto),
          run: this.sanitizeRun(skippedRun),
        };
      }

      const failedRun = await this.prisma.mk_automation_runs.update({
        where: { id: runRecord.id },
        data: {
          status: 'failed',
          error_message:
            err instanceof Error
              ? err.message.slice(0, 500)
              : 'Failed to authorize FARM Wallet',
          completed_at: new Date(),
        },
      });
      const updatedAuto = await this.recordFailureAndCheckCircuitBreaker(
        automation,
        failedRun.error_message ?? 'Wallet authorization error',
      );
      return {
        automation: this.sanitizeAutomation(updatedAuto),
        run: this.sanitizeRun(failedRun),
      };
    }

    // Mark running
    await this.prisma.mk_automation_runs.update({
      where: { id: runRecord.id },
      data: {
        status: 'running',
        reservation_id: reservationId,
        started_at: now,
      },
    });

    // Step 2: Execute via Grok (with optional agent system instructions)
    try {
      let systemPrompt =
        'You are Mkulima AI executing a scheduled or event-triggered user automation inside FARM. Be concise, accurate, and actionable. Never fabricate transactions or external actions you did not execute.';
      if (automation.agent_id) {
        const agent = await this.prisma.mk_agents.findUnique({
          where: { id: automation.agent_id },
        });
        if (
          agent &&
          (agent.is_built_in || agent.owner_user_id === automation.user_id)
        ) {
          systemPrompt = agent.system_instructions;
        }
      }

      const userPrompt = opts.triggerPayload
        ? `${automation.prompt}\n\nEvent payload: ${JSON.stringify(opts.triggerPayload).slice(0, 2000)}`
        : automation.prompt;

      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ];

      const completion = await this.aiProvider.complete(messages, [], {
        model,
      });

      const usage: ProviderUsage = completion.usage ?? {
        model,
        prompt_tokens: Math.max(1, Math.ceil(userPrompt.length / 4)),
        cached_tokens: 0,
        output_tokens: Math.max(
          1,
          Math.ceil((completion.content ?? '').length / 4),
        ),
        cost_usd: null,
      };

      const settlement = await this.billing.settleReservation({
        reservationId,
        userId: automation.user_id,
        usages: [usage],
        taskId: runRecord.id,
      });

      const completedAt = new Date();
      const settledRun = await this.prisma.mk_automation_runs.update({
        where: { id: runRecord.id },
        data: {
          status: 'completed',
          output_summary: (completion.content ?? '').slice(0, 4000),
          customer_charge_farm: settlement.customer_receipt.amount_farm,
          billing_record_id: settlement.customer_receipt.id,
          completed_at: completedAt,
        },
      });

      const nextRunAt =
        automation.trigger_type === 'schedule'
          ? computeNextRunAt(automation.cron_expression, completedAt)
          : null;

      const updatedAuto = await this.prisma.mk_automations.update({
        where: { id: automation.id },
        data: {
          last_run_at: completedAt,
          next_run_at: nextRunAt,
          failure_count: 0,
          pause_reason: null,
          updated_at: completedAt,
        },
      });

      return {
        automation: this.sanitizeAutomation(updatedAuto),
        run: this.sanitizeRun(settledRun),
      };
    } catch (err) {
      // Release reserved funds cleanly on failure so no funds are stuck or double-charged
      if (reservationId) {
        try {
          await this.billing.releaseReservation(reservationId, 'failed');
        } catch (releaseErr) {
          this.logger.error(
            `Failed to release automation reservation ${reservationId}: ${(releaseErr as Error).message}`,
          );
        }
      }

      const errMsg =
        err instanceof Error
          ? err.message.slice(0, 500)
          : 'Automation execution failed';

      const failedRun = await this.prisma.mk_automation_runs.update({
        where: { id: runRecord.id },
        data: {
          status: 'failed',
          error_message: errMsg,
          customer_charge_farm: 0,
          completed_at: new Date(),
        },
      });

      const updatedAuto = await this.recordFailureAndCheckCircuitBreaker(
        automation,
        errMsg,
      );

      return {
        automation: this.sanitizeAutomation(updatedAuto),
        run: this.sanitizeRun(failedRun),
      };
    }
  }

  private async recordFailureAndCheckCircuitBreaker(
    automation: {
      id: string;
      user_id: string;
      name: string;
      failure_count: number;
      status: string;
    },
    reason: string,
  ) {
    const nextFailures = automation.failure_count + 1;
    const tripBreaker = nextFailures >= MAX_CONSECUTIVE_FAILURES;
    const now = new Date();

    const updated = await this.prisma.mk_automations.update({
      where: { id: automation.id },
      data: {
        failure_count: nextFailures,
        status: tripBreaker ? 'paused' : automation.status,
        pause_reason: tripBreaker
          ? `Paused after ${MAX_CONSECUTIVE_FAILURES} consecutive failures`
          : undefined,
        updated_at: now,
      },
    });

    if (tripBreaker) {
      await this.prisma.mk_system_alerts.create({
        data: {
          severity: 'warning',
          category: 'automation',
          title: `Automation paused by circuit breaker: ${automation.name}`,
          message: `Automation ${automation.id} reached ${nextFailures} consecutive failures and was auto-paused. Last error: ${reason}`,
          metadata_json: {
            automation_id: automation.id,
            user_id: automation.user_id,
            failure_count: nextFailures,
          },
        },
      });
    }

    return updated;
  }

  /**
   * Cron tick every minute — skipped automatically inside Jest test workers so
   * no open handles leak during unit tests.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async handleScheduledTick(): Promise<void> {
    if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) {
      return;
    }
    if (this.tickRunning) return;
    this.tickRunning = true;
    try {
      await this.processDueAutomations();
    } catch (err) {
      this.logger.warn(
        `Scheduled automation tick error: ${(err as Error).message}`,
      );
    } finally {
      this.tickRunning = false;
    }
  }

  /**
   * Process all active scheduled automations whose next_run_at <= now.
   * Uses a deterministic idempotency key per (automation, scheduled slot).
   */
  async processDueAutomations(
    now = new Date(),
    limit = 20,
  ): Promise<{
    processed: number;
    skipped_low_balance: number;
    failed: number;
  }> {
    const due = await this.prisma.mk_automations.findMany({
      where: {
        status: 'active',
        trigger_type: 'schedule',
        next_run_at: { lte: now },
      },
      orderBy: { next_run_at: 'asc' },
      take: Math.min(Math.max(limit, 1), 50),
    });

    let processed = 0;
    let skippedLowBalance = 0;
    let failed = 0;

    for (const automation of due) {
      const slot = automation.next_run_at
        ? automation.next_run_at.toISOString()
        : now.toISOString();
      const result = await this.executeAutomationRun(automation, {
        triggerSource: 'schedule',
        idempotencyKey: `sched-${automation.id}-${slot}`,
      });
      processed += 1;
      if (result.run.status === 'skipped_insufficient_funds') {
        skippedLowBalance += 1;
      } else if (result.run.status === 'failed') {
        failed += 1;
      }
    }

    return {
      processed,
      skipped_low_balance: skippedLowBalance,
      failed,
    };
  }

  /**
   * Trigger active event-based automations for a user matching eventType.
   */
  async triggerEventAutomations(
    userId: string,
    eventType: string,
    payload?: Record<string, unknown>,
  ): Promise<{ triggered: number; runs: CustomerAutomationRunView[] }> {
    const cleanEvent = eventType.trim();
    if (!cleanEvent) return { triggered: 0, runs: [] };

    const matching = await this.prisma.mk_automations.findMany({
      where: {
        user_id: userId,
        status: 'active',
        trigger_type: 'event',
        event_type: cleanEvent,
      },
      take: 10,
    });

    const runs: CustomerAutomationRunView[] = [];
    for (const automation of matching) {
      const res = await this.executeAutomationRun(automation, {
        triggerSource: 'event',
        triggerPayload: payload,
      });
      runs.push(res.run);
    }

    return { triggered: runs.length, runs };
  }
}
