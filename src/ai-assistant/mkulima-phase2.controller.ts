import {
  Body,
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
import {
  MkulimaAgentsService,
  type CreateCustomAgentDto,
  type UpdateCustomAgentDto,
} from './mkulima-agents.service';
import { MkulimaTasksService } from './mkulima-tasks.service';

/**
 * Minimal request/response shapes declared locally (NOT imported from 'express')
 * so Render production builds (--omit=dev) succeed without @types/express.
 */
interface AuthedRequest {
  user: { id?: string; sub?: string; userId?: string };
  on(event: 'close', listener: () => void): unknown;
}

interface SseResponse {
  setHeader(name: string, value: string): unknown;
  flushHeaders?: () => void;
  write(chunk: string): unknown;
  end(): unknown;
  writableEnded: boolean;
}

const uid = (req: AuthedRequest): string =>
  req.user?.id || req.user?.sub || req.user?.userId || '';

@ApiTags('Mkulima AI - Agents & Tasks')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'mkulima', version: [VERSION_NEUTRAL, '1'] })
export class MkulimaPhase2Controller {
  constructor(
    private readonly agents: MkulimaAgentsService,
    private readonly tasks: MkulimaTasksService,
  ) {}

  // ---------- Agents (15 Built-In + Custom) ----------

  @Get('agents')
  @ApiOperation({
    summary:
      'List all 15 built-in Mkulima agents plus the signed-in user custom agents.',
  })
  async listAgents(
    @Req() req: AuthedRequest,
    @Query('search') search?: string,
  ) {
    const items = await this.agents.listAgents(uid(req), search);
    return {
      success: true,
      data: items,
      catalog: this.agents.getAllowedCatalog(),
    };
  }

  @Get('agents/:id')
  @ApiOperation({ summary: 'Get one built-in or user-owned custom agent.' })
  async getAgent(@Req() req: AuthedRequest, @Param('id') id: string) {
    return {
      success: true,
      data: await this.agents.getAgentForUser(uid(req), id),
    };
  }

  @Post('agents')
  @ApiOperation({
    summary:
      'Create a custom agent with backend-enforced tool and permission allowlists.',
  })
  async createAgent(
    @Req() req: AuthedRequest,
    @Body() body: CreateCustomAgentDto,
  ) {
    return {
      success: true,
      data: await this.agents.createCustomAgent(uid(req), body),
    };
  }

  @Patch('agents/:id')
  @ApiOperation({ summary: 'Update a user-owned custom agent.' })
  async updateAgent(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: UpdateCustomAgentDto,
  ) {
    return {
      success: true,
      data: await this.agents.updateCustomAgent(uid(req), id, body ?? {}),
    };
  }

  @Delete('agents/:id')
  @ApiOperation({ summary: 'Delete a user-owned custom agent.' })
  async deleteAgent(@Req() req: AuthedRequest, @Param('id') id: string) {
    return {
      success: true,
      data: await this.agents.deleteCustomAgent(uid(req), id),
    };
  }

  @Post('agents/:id/test')
  @ApiOperation({
    summary:
      'Test a built-in or custom agent through the mandatory prepaid FARM Wallet gate.',
  })
  async testAgent(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body: { prompt: string; idempotency_key?: string; model?: string },
  ) {
    return {
      success: true,
      data: await this.agents.testAgent(uid(req), id, body),
    };
  }

  // ---------- Tasks & Continuous Chat ----------

  @Get('tasks')
  @ApiOperation({
    summary:
      'List Mkulima tasks for the signed-in user (filterable by conversation_id and status).',
  })
  async listTasks(
    @Req() req: AuthedRequest,
    @Query('conversation_id') conversationId?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    return {
      success: true,
      data: await this.tasks.listTasks(uid(req), {
        conversationId,
        status,
        limit: Number(limit) || 50,
      }),
    };
  }

  @Get('tasks/:id')
  @ApiOperation({ summary: 'Get one ownership-checked Mkulima task.' })
  async getTask(@Req() req: AuthedRequest, @Param('id') id: string) {
    return {
      success: true,
      data: await this.tasks.getTask(uid(req), id),
    };
  }

  @Get('tasks/:id/events')
  @ApiOperation({
    summary:
      'SSE stream of live progress, status, and result events for a task.',
  })
  async streamTaskEvents(
    @Req() req: AuthedRequest,
    @Res() res: SseResponse,
    @Param('id') id: string,
  ) {
    const { task, unsubscribe } = await this.tasks.subscribeTaskEvents(
      uid(req),
      id,
      (evt) => {
        if (!res.writableEnded) {
          res.write(
            'event: ' + evt.type + '\ndata: ' + JSON.stringify(evt) + '\n\n',
          );
          if (
            evt.status === 'completed' ||
            evt.status === 'failed' ||
            evt.status === 'canceled'
          ) {
            unsubscribe();
            res.end();
          }
        }
      },
    );

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    res.write('event: snapshot\ndata: ' + JSON.stringify(task) + '\n\n');

    if (
      task.status === 'completed' ||
      task.status === 'failed' ||
      task.status === 'canceled'
    ) {
      unsubscribe();
      res.end();
      return undefined;
    }

    req.on('close', () => {
      unsubscribe();
      if (!res.writableEnded) res.end();
    });
    return undefined;
  }

  @Post('tasks/:id/cancel')
  @ApiOperation({
    summary:
      'Cancel a running/queued task and release any unused FARM Wallet reservation.',
  })
  async cancelTask(@Req() req: AuthedRequest, @Param('id') id: string) {
    return {
      success: true,
      data: await this.tasks.cancelTask(uid(req), id),
    };
  }

  @Post('tasks/:id/continue')
  @ApiOperation({
    summary:
      'Continue or safely retry a failed/canceled/completed task with a fresh idempotency key (never double-charges).',
  })
  async continueTask(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body?: { prompt?: string; background?: boolean; model?: string },
  ) {
    return {
      success: true,
      data: await this.tasks.continueTask(uid(req), id, body),
    };
  }
}
