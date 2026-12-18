import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PDFDocument } from 'pdf-lib';
import { PrismaService } from '../database/prisma.service';
import { AiProvider, ChatMessage, ProviderUsage } from './ai-provider';
import {
  CustomerBillingItem,
  MkulimaBillingService,
} from './mkulima-billing.service';

export const MKULIMA_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

const UUID_STORAGE_KEY_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALLOWED_EXTENSIONS = new Set([
  '.pdf',
  '.docx',
  '.xlsx',
  '.csv',
  '.txt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'application/csv',
  'text/plain',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export type DocumentAnalysisMode =
  | 'summarize'
  | 'qa'
  | 'extract'
  | 'compare'
  | 'spreadsheet'
  | 'report';

export interface MkFileRow {
  id: string;
  user_id: string;
  conversation_id: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_key: string;
  sha256: string;
  extracted_text: string | null;
  scan_status: string;
  metadata: unknown;
  created_at: Date;
}

/** Lightweight pure-JS ZIP entry extractor for DOCX/XLSX XML files. */
function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= buf.length) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) break;
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    if (dataStart > buf.length) break;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    if (compSize > 0 && dataStart + compSize <= buf.length) {
      const raw = buf.subarray(dataStart, dataStart + compSize);
      try {
        if (method === 0) {
          entries.set(name, raw);
        } else if (method === 8) {
          entries.set(name, zlib.inflateRawSync(raw));
        }
      } catch {
        // Skip unreadable entry
      }
      offset = dataStart + compSize;
    } else {
      break;
    }
  }
  return entries;
}

function stripXmlTags(xml: string): string {
  return xml
    .replace(/<w:p[^>]*>/g, '\n')
    .replace(/<row[^>]*>/g, '\n')
    .replace(/<\/t>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

@Injectable()
export class MkulimaDocumentService {
  private readonly logger = new Logger(MkulimaDocumentService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly provider: AiProvider,
    private readonly billing: MkulimaBillingService,
  ) {}

  private storageRoot(): string {
    return this.config.get<string>('MKULIMA_FILES_DIR') || '/tmp/mkulima-files';
  }

  private prismaAny() {
    return this.prisma as unknown as {
      mk_files: {
        create: (a: unknown) => Promise<MkFileRow>;
        findMany: (a: unknown) => Promise<MkFileRow[]>;
        findFirst: (a: unknown) => Promise<MkFileRow | null>;
        delete: (a: unknown) => Promise<MkFileRow>;
      };
    };
  }

  private sanitizeFilename(raw: string): string {
    const base = path.basename(raw || 'upload.txt');
    const clean = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200);
    return clean || 'upload.txt';
  }

  /**
   * Basic magic-byte and malware sanity check:
   * Rejects executable binaries (PE/ELF/Mach-O), shebang scripts, and mismatched
   * binary headers for PDF/DOCX/XLSX/images.
   */
  private scanAndValidateBuffer(
    buf: Buffer,
    ext: string,
    mimeType: string,
  ): void {
    if (!buf.length) {
      throw new BadRequestException('Uploaded file is empty');
    }
    if (buf.length > MKULIMA_MAX_FILE_BYTES) {
      throw new BadRequestException(
        `File exceeds maximum allowed size of ${MKULIMA_MAX_FILE_BYTES / (1024 * 1024)} MB`,
      );
    }
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw new BadRequestException(
        `Unsupported file extension "${ext}". Allowed: PDF, DOCX, XLSX, CSV, TXT, PNG, JPEG, WEBP.`,
      );
    }
    if (mimeType && !ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())) {
      throw new BadRequestException(`Unsupported MIME type "${mimeType}"`);
    }

    // Reject executable binaries & shell scripts
    const b0 = buf[0];
    const b1 = buf[1];
    const b2 = buf[2];
    const b3 = buf[3];
    const isPE = b0 === 0x4d && b1 === 0x5a; // MZ
    const isELF = b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46;
    const isMachO =
      (b0 === 0xfe && b1 === 0xed && b2 === 0xfa) ||
      (b0 === 0xcf && b1 === 0xfa && b2 === 0xed && b3 === 0xfe);
    const isShebang = b0 === 0x23 && b1 === 0x21; // #!
    if (isPE || isELF || isMachO || isShebang) {
      throw new BadRequestException(
        'File rejected by security scan: executable content is not allowed.',
      );
    }

    if (
      ext === '.pdf' &&
      !buf.subarray(0, 5).toString('ascii').startsWith('%PDF')
    ) {
      throw new BadRequestException('Invalid PDF file header');
    }
    if ((ext === '.docx' || ext === '.xlsx') && !(b0 === 0x50 && b1 === 0x4b)) {
      throw new BadRequestException(
        `Invalid ${ext.toUpperCase()} archive header`,
      );
    }
    if (
      ext === '.png' &&
      !(b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47)
    ) {
      throw new BadRequestException('Invalid PNG image header');
    }
    if ((ext === '.jpg' || ext === '.jpeg') && !(b0 === 0xff && b1 === 0xd8)) {
      throw new BadRequestException('Invalid JPEG image header');
    }
    if (
      ext === '.webp' &&
      !(
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP'
      )
    ) {
      throw new BadRequestException('Invalid WEBP image header');
    }
  }

  private async extractTextAndMetadata(
    buf: Buffer,
    ext: string,
  ): Promise<{
    extractedText: string | null;
    metadata: Record<string, unknown>;
  }> {
    const metadata: Record<string, unknown> = { extension: ext };

    if (ext === '.txt' || ext === '.csv') {
      const text = buf.toString('utf8').slice(0, 120000);
      if (ext === '.csv') {
        const rows = text.split(/\r?\n/).filter((r) => r.trim().length > 0);
        metadata.row_count = rows.length;
        metadata.columns = rows[0] ? rows[0].split(',').length : 0;
      }
      return { extractedText: text, metadata };
    }

    if (ext === '.pdf') {
      try {
        const pdf = await PDFDocument.load(buf, { ignoreEncryption: true });
        metadata.page_count = pdf.getPageCount();
      } catch {
        metadata.page_count = null;
      }
      // Lightweight text extraction from PDF literal text strings
      const latin = buf.toString('latin1');
      const chunks: string[] = [];
      const re = /\(([^()\\]{2,400})\)\s*Tj/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(latin)) !== null && chunks.length < 2000) {
        chunks.push(match[1]);
      }
      const extracted = chunks.join(' ').replace(/\s+/g, ' ').trim();
      return {
        extractedText: extracted ? extracted.slice(0, 120000) : null,
        metadata,
      };
    }

    if (ext === '.docx') {
      const entries = readZipEntries(buf);
      const docXml = entries.get('word/document.xml');
      const extracted = docXml
        ? stripXmlTags(docXml.toString('utf8')).slice(0, 120000)
        : null;
      return { extractedText: extracted, metadata };
    }

    if (ext === '.xlsx') {
      const entries = readZipEntries(buf);
      const sharedXml = entries.get('xl/sharedStrings.xml');
      const sharedStrings: string[] = [];
      if (sharedXml) {
        const strXml = sharedXml.toString('utf8');
        const siRe = /<si[^>]*>([\s\S]*?)<\/si>/g;
        let m: RegExpExecArray | null;
        while ((m = siRe.exec(strXml)) !== null) {
          sharedStrings.push(stripXmlTags(m[1]));
        }
      }
      const sheets: string[] = [];
      for (const [name, content] of entries.entries()) {
        if (/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) {
          sheets.push(stripXmlTags(content.toString('utf8')));
        }
      }
      metadata.sheet_count = sheets.length;
      const combined = [
        sharedStrings.length
          ? `Shared Strings: ${sharedStrings.join(' | ')}`
          : '',
        ...sheets,
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 120000);
      return { extractedText: combined || null, metadata };
    }

    // Images
    return { extractedText: null, metadata };
  }

  async uploadFile(
    userId: string,
    input: {
      filename: string;
      mimeType: string;
      buffer: Buffer;
      conversationId?: string | null;
    },
  ): Promise<MkFileRow> {
    const safeName = this.sanitizeFilename(input.filename);
    const ext = path.extname(safeName).toLowerCase();
    const mimeType = (input.mimeType || 'application/octet-stream')
      .trim()
      .toLowerCase();

    this.scanAndValidateBuffer(input.buffer, ext, mimeType);

    const sha256 = createHash('sha256').update(input.buffer).digest('hex');
    // Server-generated UUID key only: no user-controlled path segments.
    const storageKey = randomUUID();
    const fullPath = path.join(this.storageRoot(), storageKey);

    const { extractedText, metadata } = await this.extractTextAndMetadata(
      input.buffer,
      ext,
    );

    try {
      await fs.mkdir(this.storageRoot(), { recursive: true });
      await fs.writeFile(fullPath, input.buffer);
    } catch (err) {
      this.logger.warn(
        `Local workspace file write skipped/failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return this.prismaAny().mk_files.create({
      data: {
        user_id: userId,
        conversation_id: input.conversationId ?? null,
        filename: safeName,
        mime_type: mimeType,
        size_bytes: input.buffer.length,
        storage_key: storageKey,
        sha256,
        extracted_text: extractedText,
        scan_status: 'clean',
        metadata,
      },
    });
  }

  listFiles(userId: string, conversationId?: string) {
    return this.prismaAny().mk_files.findMany({
      where: {
        user_id: userId,
        ...(conversationId ? { conversation_id: conversationId } : {}),
      },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
  }

  async getFile(userId: string, id: string): Promise<MkFileRow> {
    const row = await this.prismaAny().mk_files.findFirst({
      where: { id, user_id: userId },
    });
    if (!row) throw new NotFoundException('File not found');
    return row;
  }

  async deleteFile(
    userId: string,
    id: string,
  ): Promise<{ deleted: true; id: string }> {
    const row = await this.getFile(userId, id);
    await this.prismaAny().mk_files.delete({ where: { id: row.id } });
    // Only delete an entry that actually exists in the storage directory and
    // exactly matches the stored key, so no caller-influenced path is joined.
    const entries = await fs.readdir(this.storageRoot()).catch(() => []);
    const storedEntry = entries.find(
      (name) => name === row.storage_key && UUID_STORAGE_KEY_RE.test(name),
    );
    if (storedEntry !== undefined) {
      const fullPath = path.join(this.storageRoot(), storedEntry);
      await fs.unlink(fullPath).catch(() => undefined);
    }
    return { deleted: true, id: row.id };
  }

  /**
   * Prepaid Document Intelligence: summarize, Q&A, extract, compare multiple
   * files, analyze spreadsheets, or generate structured reports.
   * Strictly enforces user-to-user file isolation on every `file_id`.
   */
  async analyzeFiles(
    userId: string,
    input: {
      file_ids: string[];
      mode?: DocumentAnalysisMode;
      prompt?: string;
      conversation_id?: string;
      idempotency_key?: string;
    },
  ): Promise<{
    mode: DocumentAnalysisMode;
    file_ids: string[];
    analysis: string;
    billing: CustomerBillingItem | null;
  }> {
    const fileIds = Array.isArray(input.file_ids)
      ? input.file_ids.map((s) => String(s).trim()).filter(Boolean)
      : [];
    if (!fileIds.length || fileIds.length > 10) {
      throw new BadRequestException('Provide between 1 and 10 file_ids');
    }

    const files = await Promise.all(
      fileIds.map((fid) => this.getFile(userId, fid)),
    );

    const mode: DocumentAnalysisMode =
      input.mode &&
      [
        'summarize',
        'qa',
        'extract',
        'compare',
        'spreadsheet',
        'report',
      ].includes(input.mode)
        ? input.mode
        : 'summarize';

    const docContext = files
      .map(
        (f, i) =>
          `--- Document ${i + 1}: ${f.filename} (${f.mime_type}, ${f.size_bytes} bytes) ---\n${(f.extracted_text || '[No extractable text; binary/image document]').slice(0, 18000)}`,
      )
      .join('\n\n');

    const userInstruction =
      (input.prompt ?? '').trim() ||
      (mode === 'compare'
        ? 'Compare these documents and highlight key differences, overlaps, and takeaways.'
        : mode === 'spreadsheet'
          ? 'Analyze this spreadsheet: summarize key metrics, totals, trends, and anomalies.'
          : mode === 'extract'
            ? 'Extract all key structured entities, dates, amounts, and action items.'
            : mode === 'report'
              ? 'Generate a clear, executive-ready report based on these documents.'
              : 'Provide a clear, structured summary of the document(s).');

    const model = this.provider.model();
    const reservation = await this.billing.reserveForOperation({
      userId,
      idempotencyKey: input.idempotency_key,
      model,
      provider: 'xai',
      conversationId: input.conversation_id ?? null,
      promptChars: docContext.length + userInstruction.length + 300,
    });

    if (reservation.duplicate && reservation.existing_receipt) {
      return {
        mode,
        file_ids: fileIds,
        analysis: '',
        billing: reservation.existing_receipt,
      };
    }

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'You are Mkulima Document Intelligence Agent. Analyze only the provided user documents accurately without fabricating missing figures.',
      },
      {
        role: 'user',
        content: `Mode: ${mode}\nInstruction: ${userInstruction}\n\n${docContext}`,
      },
    ];

    try {
      const resp = await this.provider.complete(messages, [], { model });
      const usages: ProviderUsage[] = resp.usage
        ? [resp.usage]
        : [
            {
              model,
              prompt_tokens: Math.ceil(
                (docContext.length + userInstruction.length) / 4,
              ),
              cached_tokens: 0,
              output_tokens: Math.ceil((resp.content ?? '').length / 4),
              cost_usd: null,
            },
          ];

      const settled = await this.billing.settleReservation({
        reservationId: reservation.reservation.id,
        userId,
        usages,
        conversationId: input.conversation_id ?? null,
      });

      return {
        mode,
        file_ids: fileIds,
        analysis: resp.content ?? '',
        billing: settled.customer_receipt,
      };
    } catch (err) {
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      if (err instanceof HttpException) throw err;
      throw new HttpException(
        'Document analysis failed. Your wallet reservation was released.',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }
}
