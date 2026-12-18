import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { MkulimaSearchService, SearchMode } from './mkulima-search.service';
import { MkulimaMediaService } from './mkulima-media.service';
import {
  DocumentAnalysisMode,
  MKULIMA_MAX_FILE_BYTES,
  MkulimaDocumentService,
} from './mkulima-document.service';
import { CodingAction, MkulimaCodingService } from './mkulima-coding.service';
import {
  MkulimaVoiceService,
  VoiceTranscriptTurn,
} from './mkulima-voice.service';

/** Local structural types — never import from 'express' (omitted in Render prod installs). */
interface AuthedRequest {
  user: { id?: string; sub?: string; userId?: string };
}

interface UploadedFileLike {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

const uid = (req: AuthedRequest): string =>
  req.user?.id || req.user?.sub || req.user?.userId || '';

@ApiTags('Mkulima AI — Phase 3 Media, Docs, Coding & Voice')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller({ path: 'mkulima', version: ['1', VERSION_NEUTRAL] })
export class MkulimaPhase3Controller {
  constructor(
    private readonly search: MkulimaSearchService,
    private readonly media: MkulimaMediaService,
    private readonly docs: MkulimaDocumentService,
    private readonly coding: MkulimaCodingService,
    private readonly voice: MkulimaVoiceService,
  ) {}

  // ── 1. Web Search & X Search ───────────────────────────────────────────────

  @Post('search')
  @ApiOperation({
    summary: 'Live Web Search and/or X Search via xAI (prepaid)',
  })
  runSearch(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      query: string;
      mode?: SearchMode;
      conversation_id?: string;
      idempotency_key?: string;
    },
  ) {
    return this.search.search(uid(req), body);
  }

  // ── 2. Image & Video Generation ────────────────────────────────────────────

  @Post('media/image')
  @ApiOperation({
    summary: 'Generate or edit an image via Image Agent (prepaid)',
  })
  generateImage(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      prompt: string;
      conversation_id?: string;
      reference_file_id?: string;
      aspect_ratio?: string;
      idempotency_key?: string;
    },
  ) {
    return this.media.generateImage(uid(req), body);
  }

  @Post('media/video')
  @ApiOperation({
    summary: 'Start a video generation job via Video Agent (prepaid)',
  })
  generateVideo(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      prompt: string;
      conversation_id?: string;
      reference_file_id?: string;
      duration_seconds?: number;
      idempotency_key?: string;
    },
  ) {
    return this.media.generateVideo(uid(req), body);
  }

  @Get('media/generations')
  @ApiOperation({ summary: 'List user image and video generation jobs' })
  listGenerations(
    @Req() req: AuthedRequest,
    @Query('media_type') mediaType?: string,
  ) {
    return this.media.listGenerations(uid(req), mediaType);
  }

  @Get('media/generations/:id')
  @ApiOperation({
    summary: 'Get generation job status (polls video provider safely)',
  })
  getGeneration(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.media.getGeneration(uid(req), id);
  }

  // ── 3. Document Intelligence & Workspace Files ─────────────────────────────

  @Post('files/upload')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MKULIMA_MAX_FILE_BYTES } }),
  )
  @ApiOperation({
    summary: 'Upload a document or image to user-isolated workspace',
  })
  uploadFile(
    @Req() req: AuthedRequest,
    @UploadedFile() file?: UploadedFileLike,
    @Body()
    body?: {
      filename?: string;
      mime_type?: string;
      content_base64?: string;
      conversation_id?: string;
    },
  ) {
    if (file?.buffer) {
      return this.docs.uploadFile(uid(req), {
        filename: file.originalname,
        mimeType: file.mimetype,
        buffer: file.buffer,
        conversationId: body?.conversation_id ?? null,
      });
    }
    if (body?.content_base64 && body?.filename) {
      const buf = Buffer.from(body.content_base64, 'base64');
      return this.docs.uploadFile(uid(req), {
        filename: body.filename,
        mimeType: body.mime_type || 'application/octet-stream',
        buffer: buf,
        conversationId: body.conversation_id ?? null,
      });
    }
    throw new BadRequestException(
      'Provide a multipart "file" upload or JSON { filename, mime_type, content_base64 }',
    );
  }

  @Get('files')
  @ApiOperation({ summary: 'List user workspace files' })
  listFiles(
    @Req() req: AuthedRequest,
    @Query('conversation_id') conversationId?: string,
  ) {
    return this.docs.listFiles(uid(req), conversationId);
  }

  @Get('files/:id')
  @ApiOperation({ summary: 'Get one user workspace file' })
  getFile(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.docs.getFile(uid(req), id);
  }

  @Delete('files/:id')
  @ApiOperation({ summary: 'Delete one user workspace file' })
  deleteFile(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.docs.deleteFile(uid(req), id);
  }

  @Post('files/analyze')
  @ApiOperation({ summary: 'Analyze one or more uploaded documents (prepaid)' })
  analyzeFiles(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      file_ids: string[];
      mode?: DocumentAnalysisMode;
      prompt?: string;
      conversation_id?: string;
      idempotency_key?: string;
    },
  ) {
    return this.docs.analyzeFiles(uid(req), body);
  }

  // ── 4. Coding Agent ────────────────────────────────────────────────────────

  @Post('coding/assist')
  @ApiOperation({
    summary: 'Coding Agent generation, review, debugging & design (prepaid)',
  })
  codingAssist(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      action?: CodingAction;
      prompt: string;
      code?: string;
      language?: string;
      conversation_id?: string;
      idempotency_key?: string;
    },
  ) {
    return this.coding.assist(uid(req), body);
  }

  @Post('coding/execute')
  @ApiOperation({
    summary:
      'Execute code in external isolated sandbox (never on prod backend)',
  })
  codingExecute(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      language: string;
      code: string;
      stdin?: string;
      timeout_ms?: number;
    },
  ) {
    return this.coding.executeInSandbox(uid(req), body);
  }

  // ── 5. Call Mkulima Real-Time Voice ────────────────────────────────────────

  @Post('voice/session')
  @ApiOperation({
    summary: 'Start a prepaid Call Mkulima real-time voice session',
  })
  startVoiceSession(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      conversation_id?: string;
      voice?: string;
      idempotency_key?: string;
    },
  ) {
    return this.voice.startSession(uid(req), body ?? {});
  }

  @Post('voice/session/:id/heartbeat')
  @ApiOperation({
    summary: 'Monitor active voice usage, extend reservation, or auto-pause',
  })
  voiceHeartbeat(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body: {
      duration_seconds: number;
      transcript_chunk?: VoiceTranscriptTurn[];
    },
  ) {
    return this.voice.heartbeat(uid(req), id, body);
  }

  @Get('voice/session/:id')
  @ApiOperation({ summary: 'Get Call Mkulima voice session state' })
  getVoiceSession(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.voice.getSession(uid(req), id);
  }

  @Post('voice/session/:id/end')
  @ApiOperation({
    summary: 'End Call Mkulima voice session, settle usage, persist transcript',
  })
  endVoiceSession(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body: {
      duration_seconds?: number;
      transcript?: VoiceTranscriptTurn[];
    },
  ) {
    return this.voice.endSession(uid(req), id, body ?? {});
  }
}
