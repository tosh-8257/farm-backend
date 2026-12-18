import {
  Body,
  Optional,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '../common/enums';
import { MkulimaChatService } from './mkulima-chat.service';
import { MkulimaBillingService } from './mkulima-billing.service';
import type { SpendingLimitsDto } from './mkulima-billing.service';
import { AiProvider } from './ai-provider';
import { extractMentionHandles } from './mkulima-agents.service';
import { MkulimaTasksService } from './mkulima-tasks.service';

/**
 * Minimal request shape used here. Declared locally (not imported from
 * 'express') because @types/express is a devDependency and Render's
 * production install omits it.
 */
interface AuthedRequest {
  user: { id?: string; sub?: string; userId?: string };
  headers: { accept?: string | string[] };
  on(event: 'close', listener: () => void): unknown;
}

/** Minimal response shape (SSE streaming + JSON). */
interface StreamResponse {
  status(code: number): StreamResponse;
  json(body: unknown): unknown;
  setHeader(name: string, value: string): unknown;
  flushHeaders?: () => void;
  write(chunk: string): unknown;
  end(): unknown;
  writableEnded: boolean;
}

const uid = (req: AuthedRequest): string =>
  req.user?.id || req.user?.sub || req.user?.userId || '';

/**
 * Mkulima AI Phase 1 Unified API (/api/mkulima/* and /api/v1/mkulima/*).
 * Note: Privileged wallet settlement endpoints are NEVER exposed to clients.
 */
@ApiTags('Mkulima AI')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'mkulima', version: [VERSION_NEUTRAL, '1'] })
export class MkulimaPhase1Controller {
  constructor(
    private readonly chatSvc: MkulimaChatService,
    private readonly billing: MkulimaBillingService,
    private readonly provider: AiProvider,
    @Optional() private readonly tasksSvc?: MkulimaTasksService,
  ) {}

  // ---------- Unified Chat (SSE Streaming & JSON) ----------

  @Post('chat')
  @ApiOperation({
    summary:
      'Chat with Mkulima AI (Grok). Supports SSE streaming (stream: true) or JSON. Enforces prepaid FARM Wallet gate.',
  })
  async chat(
    @Req() req: AuthedRequest,
    @Res() res: StreamResponse,
    @Body()
    body: {
      message: string;
      conversation_id?: string;
      idempotency_key?: string;
      stream?: boolean;
      model?: string;
      language?: string;
      mentioned_agent_ids?: string[];
      mentioned_handles?: string[];
      background?: boolean;
      auto_select_agent?: boolean;
      target_task_id?: string;
    },
  ) {
    const userId = uid(req);
    const wantsStream =
      body?.stream === true ||
      (req.headers.accept ?? '').includes('text/event-stream');

    const hasMentions =
      (Array.isArray(body?.mentioned_agent_ids) &&
        body.mentioned_agent_ids.length > 0) ||
      (Array.isArray(body?.mentioned_handles) &&
        body.mentioned_handles.length > 0) ||
      extractMentionHandles(body?.message ?? '').length > 0;

    let hasActiveTasks = false;
    if (this.tasksSvc && body?.conversation_id) {
      hasActiveTasks =
        (await this.tasksSvc.getActiveTasksCount(
          userId,
          body.conversation_id,
        )) > 0;
    }

    const usePhase2Orchestrator =
      Boolean(this.tasksSvc) &&
      (hasMentions ||
        body?.background === true ||
        body?.auto_select_agent === true ||
        Boolean(body?.target_task_id) ||
        hasActiveTasks);

    if (usePhase2Orchestrator && this.tasksSvc) {
      const result = await this.tasksSvc.orchestrateChat(userId, body);
      return res.status(200).json({ success: true, data: result });
    }

    if (!wantsStream) {
      const result = await this.chatSvc.chat(userId, body);
      return res.status(200).json({ success: true, data: result });
    }

    // Reserve funds BEFORE sending SSE headers so 402/400/404 return clean JSON
    const prepared = await this.chatSvc.prepareStreamChat(userId, body);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (event: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    if (prepared.duplicate) {
      writeEvent('done', {
        duplicate: true,
        billing: prepared.existingReceipt,
      });
      return res.end();
    }

    const abortCtrl = new AbortController();
    req.on('close', () => abortCtrl.abort());

    try {
      await prepared.execute(
        {
          onMeta: (meta) => writeEvent('meta', meta),
          onDelta: (delta) => writeEvent('delta', { content: delta }),
          onDone: (result) => writeEvent('done', result),
        },
        abortCtrl.signal,
      );
    } catch (err) {
      writeEvent('error', {
        message:
          err instanceof Error
            ? err.message
            : 'Mkulima could not complete that request.',
      });
    } finally {
      if (!res.writableEnded) res.end();
    }
    return undefined;
  }

  // ---------- Conversations ----------

  @Get('conversations')
  @ApiOperation({
    summary: 'List Mkulima conversations for the signed-in user.',
  })
  async listConversations(@Req() req: AuthedRequest) {
    return {
      success: true,
      data: await this.chatSvc.listConversations(uid(req)),
    };
  }

  @Get('conversations/:id')
  @ApiOperation({ summary: 'Get one Mkulima conversation and its messages.' })
  async getConversation(@Req() req: AuthedRequest, @Param('id') id: string) {
    return {
      success: true,
      data: await this.chatSvc.getConversation(uid(req), id),
    };
  }

  @Patch('conversations/:id')
  @ApiOperation({ summary: 'Rename a Mkulima conversation.' })
  async renameConversation(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { title: string },
  ) {
    return {
      success: true,
      data: await this.chatSvc.renameConversation(uid(req), id, body?.title),
    };
  }

  @Delete('conversations/:id')
  @ApiOperation({ summary: 'Delete a Mkulima conversation.' })
  async deleteConversation(@Req() req: AuthedRequest, @Param('id') id: string) {
    return {
      success: true,
      data: await this.chatSvc.deleteConversation(uid(req), id),
    };
  }

  // ---------- Customer-Facing Billing (STRICTLY "Mkulima Usage Fees" ONLY) ----------

  @Get('billing/usage')
  @ApiOperation({
    summary:
      'Get current FARM Wallet balance, Mkulima Usage Fees totals, and spending limits.',
  })
  async billingUsage(@Req() req: AuthedRequest) {
    return {
      success: true,
      data: await this.billing.getCustomerUsage(uid(req)),
    };
  }

  @Get('billing/history')
  @ApiOperation({
    summary:
      'Get customer-facing Mkulima billing history ("Mkulima Usage Fees" only).',
  })
  async billingHistory(
    @Req() req: AuthedRequest,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return {
      success: true,
      data: await this.billing.getCustomerHistory(
        uid(req),
        Number(limit) || 50,
        Number(offset) || 0,
      ),
    };
  }

  @Get('billing/receipt/:id')
  @ApiOperation({
    summary: 'Get one customer-facing Mkulima Usage Fees receipt.',
  })
  async billingReceipt(@Req() req: AuthedRequest, @Param('id') id: string) {
    return {
      success: true,
      data: await this.billing.getCustomerReceipt(uid(req), id),
    };
  }

  @Post('billing/estimate')
  @ApiOperation({
    summary: 'Estimate maximum Mkulima Usage Fees for a prompt before sending.',
  })
  async billingEstimate(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      model?: string;
      prompt_chars?: number;
      max_output_tokens?: number;
    },
  ) {
    return {
      success: true,
      data: await this.billing.estimateOperation(uid(req), {
        model: this.provider.model(body?.model),
        promptChars: body?.prompt_chars,
        maxOutputTokens: body?.max_output_tokens,
      }),
    };
  }

  @Get('billing/limits')
  @ApiOperation({ summary: 'Get Mkulima spending limits.' })
  async getLimits(@Req() req: AuthedRequest) {
    return {
      success: true,
      data: await this.billing.getSpendingLimits(uid(req)),
    };
  }

  @Patch('billing/limits')
  @ApiOperation({
    summary:
      'Update Mkulima per-operation, daily, and monthly spending limits.',
  })
  async updateLimits(
    @Req() req: AuthedRequest,
    @Body() body: SpendingLimitsDto,
  ) {
    return {
      success: true,
      data: await this.billing.updateSpendingLimits(uid(req), body ?? {}),
    };
  }

  // ---------- Admin-Only Internal Finance & Refunds ----------

  @Get('admin/finance')
  @UseGuards(JwtGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({
    summary:
      'Internal Mkulima finance records (provider cost, 20% service fee, reconciliation) — ADMIN ONLY.',
  })
  async adminFinance(
    @Query('days') days?: string,
    @Query('limit') limit?: string,
  ) {
    const d = Math.min(Math.max(Number(days) || 30, 1), 365);
    const l = Math.min(Math.max(Number(limit) || 100, 1), 500);
    return {
      success: true,
      data: await this.billing.getAdminFinance(d, l),
    };
  }

  @Post('admin/finance/:id/refund')
  @UseGuards(JwtGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({
    summary:
      'Refund a settled Mkulima billing record and update internal finance records — ADMIN ONLY.',
  })
  async adminRefund(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { reason?: string },
  ) {
    return {
      success: true,
      data: await this.billing.refundBillingRecord(
        id,
        uid(req),
        body?.reason ?? 'Admin refund',
      ),
    };
  }
}
