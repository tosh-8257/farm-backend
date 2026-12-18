import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AiProvider, ChatMessage, ProviderUsage } from './ai-provider';
import {
  CustomerBillingItem,
  MkulimaBillingService,
} from './mkulima-billing.service';

export const APP_BUILDER_PROJECT_TYPES = [
  'website',
  'pwa',
  'dashboard',
  'ecommerce',
  'booking',
  'form',
  'business_tool',
  'internal_system',
  'api_app',
] as const;

export type AppBuilderProjectType = (typeof APP_BUILDER_PROJECT_TYPES)[number];

export const APP_BUILDER_PLATFORM_NOTICE =
  'Web preview only — not a published native mobile app. Native iOS/Android publishing requires a separate build and app-store submission workflow.';

export interface ProjectFileInput {
  file_path: string;
  content: string;
  language?: string;
}

export interface ProjectFileSnapshot {
  file_path: string;
  language: string;
  content: string;
}

export interface ProjectTestCheck {
  name: string;
  file_path?: string;
  status: 'pass' | 'warn' | 'fail';
  message: string;
}

const MAX_FILES_PER_PROJECT = 60;
const MAX_FILE_BYTES = 250_000;

/**
 * Normalizes and validates a relative project file path stored in PostgreSQL.
 * Blocks path traversal, absolute paths, null bytes, and unsupported characters.
 */
export function normalizeProjectPath(raw: string): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');

  if (!cleaned || cleaned.length > 255) {
    throw new BadRequestException('File path must be 1–255 characters');
  }
  if (cleaned.startsWith('/') || cleaned.includes('\0')) {
    throw new BadRequestException(
      'Absolute or null-byte file paths are not allowed',
    );
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new BadRequestException(`Invalid path segment in "${cleaned}"`);
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(seg)) {
      throw new BadRequestException(
        `File path "${cleaned}" contains unsupported characters`,
      );
    }
  }
  return segments.join('/');
}

export function inferLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'javascript';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.svg')) return 'svg';
  return 'text';
}

function slugifyName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${base || 'project'}-${suffix}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildStarterFiles(
  name: string,
  projectType: AppBuilderProjectType,
  description?: string,
): ProjectFileSnapshot[] {
  const safeName = escapeHtml(name);
  const safeDesc = escapeHtml(
    description ||
      `A ${projectType.replace(/_/g, ' ')} built with Mkulima App Builder.`,
  );

  const files: ProjectFileSnapshot[] = [
    {
      file_path: 'index.html',
      language: 'html',
      content: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeName}</title>
  <link rel="stylesheet" href="styles.css" />
</head>
<body>
  <main class="shell">
    <header class="hero">
      <span class="badge">${escapeHtml(projectType.replace(/_/g, ' ').toUpperCase())}</span>
      <h1>${safeName}</h1>
      <p>${safeDesc}</p>
    </header>
    <section id="app-root" class="card">
      <h2>Ready to iterate</h2>
      <p>Use the Mkulima App Builder prompt bar or file editor to customize this workspace.</p>
      <button id="action-btn" type="button">Run Demo Action</button>
      <p id="status-line" class="muted"></p>
    </section>
  </main>
  <script src="app.js"></script>
</body>
</html>`,
    },
    {
      file_path: 'styles.css',
      language: 'css',
      content: `:root {
  --bg: #0c0d10;
  --surface: #16181f;
  --gold: #d4af37;
  --text: #f5f5f7;
  --muted: #9ca3af;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, sans-serif;
  background: var(--bg);
  color: var(--text);
  padding: 24px;
}
.shell { max-width: 880px; margin: 0 auto; }
.hero { margin-bottom: 24px; }
.badge {
  display: inline-block;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid rgba(212, 175, 55, 0.4);
  color: var(--gold);
  font-size: 12px;
  letter-spacing: 0.08em;
}
.card {
  background: var(--surface);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 20px;
  padding: 24px;
}
button {
  background: var(--gold);
  color: #0c0d10;
  border: none;
  border-radius: 12px;
  padding: 10px 18px;
  font-weight: 600;
  cursor: pointer;
}
.muted { color: var(--muted); font-size: 14px; }`,
    },
    {
      file_path: 'app.js',
      language: 'javascript',
      content: `document.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('action-btn');
  const status = document.getElementById('status-line');
  let clicks = 0;
  if (btn && status) {
    btn.addEventListener('click', () => {
      clicks += 1;
      status.textContent = 'Interactive action triggered (' + clicks + ')';
    });
  }
});`,
    },
  ];

  if (projectType === 'pwa') {
    files.push({
      file_path: 'manifest.json',
      language: 'json',
      content: JSON.stringify(
        {
          name,
          short_name: name.slice(0, 24),
          start_url: '/',
          display: 'standalone',
          background_color: '#0c0d10',
          theme_color: '#d4af37',
        },
        null,
        2,
      ),
    });
  }

  if (projectType === 'api_app') {
    files.push({
      file_path: 'api-spec.json',
      language: 'json',
      content: JSON.stringify(
        {
          name,
          version: '1.0.0',
          endpoints: [
            { method: 'GET', path: '/api/items', description: 'List items' },
            { method: 'POST', path: '/api/items', description: 'Create item' },
          ],
        },
        null,
        2,
      ),
    });
  }

  return files;
}

@Injectable()
export class MkulimaAppBuilderService {
  private readonly logger = new Logger(MkulimaAppBuilderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: AiProvider,
    private readonly billing: MkulimaBillingService,
    private readonly config: ConfigService,
  ) {}

  private validateProjectType(raw?: string): AppBuilderProjectType {
    const val = (raw ?? 'website').trim().toLowerCase();
    if ((APP_BUILDER_PROJECT_TYPES as readonly string[]).includes(val)) {
      return val as AppBuilderProjectType;
    }
    throw new BadRequestException(
      `Unsupported project_type "${raw}". Allowed: ${APP_BUILDER_PROJECT_TYPES.join(', ')}`,
    );
  }

  private async requireOwnedProject(userId: string, projectId: string) {
    const project = await this.prisma.mk_projects.findFirst({
      where: { id: projectId, user_id: userId },
    });
    if (!project) {
      throw new NotFoundException('Project not found');
    }
    return project;
  }

  private parseAiFilesResponse(
    rawReply: string,
    fallbackFiles: ProjectFileSnapshot[],
  ): { summary: string; files: ProjectFileSnapshot[] } {
    const trimmed = rawReply.trim();
    const fenced = trimmed.match(/```json\s*([\s\S]*?)```/i);
    const jsonCandidate = fenced ? fenced[1].trim() : trimmed;

    try {
      const parsed = JSON.parse(jsonCandidate) as {
        summary?: string;
        files?: Array<{
          file_path?: string;
          content?: string;
          language?: string;
        }>;
      };
      if (parsed && Array.isArray(parsed.files) && parsed.files.length > 0) {
        const sanitized: ProjectFileSnapshot[] = [];
        for (const f of parsed.files.slice(0, MAX_FILES_PER_PROJECT)) {
          if (
            typeof f.file_path !== 'string' ||
            typeof f.content !== 'string'
          ) {
            continue;
          }
          const normalized = normalizeProjectPath(f.file_path);
          if (Buffer.byteLength(f.content, 'utf8') > MAX_FILE_BYTES) {
            continue;
          }
          sanitized.push({
            file_path: normalized,
            language: f.language || inferLanguage(normalized),
            content: f.content,
          });
        }
        if (sanitized.length > 0) {
          return {
            summary:
              typeof parsed.summary === 'string' && parsed.summary.trim()
                ? parsed.summary.trim().slice(0, 480)
                : 'AI-generated project update',
            files: sanitized,
          };
        }
      }
    } catch {
      // Fallback: if model returned raw HTML, update index.html safely.
      if (trimmed.includes('<html') || trimmed.includes('<!DOCTYPE')) {
        const merged = fallbackFiles.filter(
          (f) => f.file_path !== 'index.html',
        );
        merged.unshift({
          file_path: 'index.html',
          language: 'html',
          content: trimmed.slice(0, MAX_FILE_BYTES),
        });
        return {
          summary: 'Updated index.html from AI output',
          files: merged,
        };
      }
    }

    return {
      summary:
        'Retained existing files (AI response had no structured file diffs)',
      files: fallbackFiles,
    };
  }

  private async runGrokForProjectFiles(
    userId: string,
    systemPrompt: string,
    userPrompt: string,
    existingFiles: ProjectFileSnapshot[],
    idempotencyKey?: string,
  ): Promise<{
    summary: string;
    files: ProjectFileSnapshot[];
    billing: CustomerBillingItem | null;
    reservationId: string | null;
    billingRecordId: string | null;
  }> {
    const model = this.provider.model();
    const reservation = await this.billing.reserveForOperation({
      userId,
      idempotencyKey,
      model,
      provider: 'xai',
      promptChars: systemPrompt.length + userPrompt.length + 400,
    });

    if (reservation.duplicate && reservation.existing_receipt) {
      return {
        summary: 'Idempotent replay — existing project revision preserved',
        files: existingFiles,
        billing: reservation.existing_receipt,
        reservationId: reservation.reservation.id,
        billingRecordId: reservation.existing_receipt.id,
      };
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];

    try {
      const resp = await this.provider.complete(messages, [], { model });
      const usages: ProviderUsage[] = resp.usage
        ? [resp.usage]
        : [
            {
              model,
              prompt_tokens: Math.ceil(
                (systemPrompt.length + userPrompt.length) / 4,
              ),
              cached_tokens: 0,
              output_tokens: Math.ceil((resp.content?.length ?? 0) / 4),
              cost_usd: null,
            },
          ];

      const settled = await this.billing.settleReservation({
        reservationId: reservation.reservation.id,
        userId,
        usages,
      });

      const parsed = this.parseAiFilesResponse(
        resp.content || '',
        existingFiles,
      );

      return {
        summary: parsed.summary,
        files: parsed.files,
        billing: settled.customer_receipt,
        reservationId: reservation.reservation.id,
        billingRecordId: settled.customer_receipt?.id ?? null,
      };
    } catch (err) {
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      throw err;
    }
  }

  async createProject(
    userId: string,
    input: {
      name: string;
      project_type?: string;
      description?: string;
      prompt?: string;
      idempotency_key?: string;
    },
  ) {
    const name = (input.name ?? '').trim();
    if (!name || name.length > 160) {
      throw new BadRequestException('Project name must be 1–160 characters');
    }
    const projectType = this.validateProjectType(input.project_type);
    const description = input.description?.trim().slice(0, 1000) || null;
    const prompt = input.prompt?.trim() || '';

    let files = buildStarterFiles(name, projectType, description ?? undefined);
    let summary = `Initial ${projectType} scaffold`;
    let billing: CustomerBillingItem | null = null;
    let reservationId: string | null = null;
    let billingRecordId: string | null = null;

    if (prompt) {
      if (prompt.length > 12000) {
        throw new BadRequestException('Prompt must be 1–12000 characters');
      }
      const aiResult = await this.runGrokForProjectFiles(
        userId,
        'You are the Mkulima App Builder Agent. Return ONLY valid JSON with shape {"summary":"...","files":[{"file_path":"index.html","language":"html","content":"..."},...]}. Use clean responsive HTML/CSS/JS suitable for sandboxed web preview. Never claim a web preview is a published native mobile app.',
        `Project Name: ${name}\nProject Type: ${projectType}\nDescription: ${description ?? ''}\nRequirements:\n${prompt}`,
        files,
        input.idempotency_key,
      );
      files = aiResult.files;
      summary = aiResult.summary;
      billing = aiResult.billing;
      reservationId = aiResult.reservationId;
      billingRecordId = aiResult.billingRecordId;
    }

    const slug = slugifyName(name);
    const project = await this.prisma.mk_projects.create({
      data: {
        user_id: userId,
        name,
        slug,
        project_type: projectType,
        description,
        status: 'preview_ready',
        platform_notice: APP_BUILDER_PLATFORM_NOTICE,
        current_version: 1,
      },
    });

    const previewUrl = `/api/mkulima/projects/${project.id}/preview`;
    const updatedProject = await this.prisma.mk_projects.update({
      where: { id: project.id },
      data: { preview_url: previewUrl },
    });

    for (const f of files) {
      await this.prisma.mk_project_files.create({
        data: {
          project_id: project.id,
          file_path: f.file_path,
          language: f.language,
          content: f.content,
          version: 1,
        },
      });
    }

    await this.prisma.mk_project_revisions.create({
      data: {
        project_id: project.id,
        version: 1,
        prompt: prompt || null,
        summary,
        files_snapshot_json: files as unknown as Prisma.InputJsonValue,
        reservation_id: reservationId,
        billing_record_id: billingRecordId,
      },
    });

    return {
      project: updatedProject,
      files,
      billing,
      is_native_mobile_app: false,
      platform_notice: APP_BUILDER_PLATFORM_NOTICE,
    };
  }

  async listProjects(userId: string) {
    const projects = await this.prisma.mk_projects.findMany({
      where: { user_id: userId },
      orderBy: { updated_at: 'desc' },
    });
    return {
      projects,
      platform_notice: APP_BUILDER_PLATFORM_NOTICE,
    };
  }

  async getProject(userId: string, projectId: string) {
    const project = await this.requireOwnedProject(userId, projectId);
    const files = await this.prisma.mk_project_files.findMany({
      where: { project_id: project.id },
      orderBy: { file_path: 'asc' },
    });
    return {
      project,
      files,
      is_native_mobile_app: false,
      platform_notice: project.platform_notice || APP_BUILDER_PLATFORM_NOTICE,
    };
  }

  async deleteProject(userId: string, projectId: string) {
    const project = await this.requireOwnedProject(userId, projectId);
    await this.prisma.mk_project_files.deleteMany({
      where: { project_id: project.id },
    });
    await this.prisma.mk_project_revisions.deleteMany({
      where: { project_id: project.id },
    });
    await this.prisma.mk_projects.delete({ where: { id: project.id } });
    return { deleted: true, id: project.id };
  }

  async upsertFiles(
    userId: string,
    projectId: string,
    input: { files: ProjectFileInput[]; summary?: string },
  ) {
    const project = await this.requireOwnedProject(userId, projectId);
    if (!Array.isArray(input.files) || input.files.length === 0) {
      throw new BadRequestException('At least one file is required');
    }
    if (input.files.length > MAX_FILES_PER_PROJECT) {
      throw new BadRequestException(
        `Maximum ${MAX_FILES_PER_PROJECT} files per update`,
      );
    }

    const nextVersion = project.current_version + 1;
    for (const file of input.files) {
      const normalizedPath = normalizeProjectPath(file.file_path);
      const content = String(file.content ?? '');
      if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
        throw new BadRequestException(
          `File "${normalizedPath}" exceeds ${MAX_FILE_BYTES} bytes limit`,
        );
      }
      const language = file.language || inferLanguage(normalizedPath);
      await this.prisma.mk_project_files.upsert({
        where: {
          project_id_file_path: {
            project_id: project.id,
            file_path: normalizedPath,
          },
        },
        update: { content, language, version: nextVersion },
        create: {
          project_id: project.id,
          file_path: normalizedPath,
          language,
          content,
          version: nextVersion,
        },
      });
    }

    const allFiles = await this.prisma.mk_project_files.findMany({
      where: { project_id: project.id },
      orderBy: { file_path: 'asc' },
    });

    const snapshot: ProjectFileSnapshot[] = allFiles.map((f) => ({
      file_path: f.file_path,
      language: f.language,
      content: f.content,
    }));

    const updatedProject = await this.prisma.mk_projects.update({
      where: { id: project.id },
      data: {
        current_version: nextVersion,
        status: project.status === 'draft' ? 'preview_ready' : project.status,
      },
    });

    await this.prisma.mk_project_revisions.create({
      data: {
        project_id: project.id,
        version: nextVersion,
        prompt: null,
        summary: (input.summary || 'Manual file update').slice(0, 480),
        files_snapshot_json: snapshot as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      project: updatedProject,
      files: allFiles,
      version: nextVersion,
    };
  }

  async iterateProject(
    userId: string,
    projectId: string,
    input: { prompt: string; idempotency_key?: string },
  ) {
    const project = await this.requireOwnedProject(userId, projectId);
    const prompt = (input.prompt ?? '').trim();
    if (!prompt || prompt.length > 12000) {
      throw new BadRequestException(
        'Iteration prompt must be 1–12000 characters',
      );
    }

    const currentRows = await this.prisma.mk_project_files.findMany({
      where: { project_id: project.id },
      orderBy: { file_path: 'asc' },
    });
    const existingFiles: ProjectFileSnapshot[] = currentRows.map((f) => ({
      file_path: f.file_path,
      language: f.language,
      content: f.content,
    }));

    const fileContext = existingFiles
      .map(
        (f) =>
          `--- FILE: ${f.file_path} (${f.language}) ---\n${f.content.slice(0, 6000)}`,
      )
      .join('\n\n');

    const aiResult = await this.runGrokForProjectFiles(
      userId,
      'You are the Mkulima App Builder Agent. Apply the user requested changes to the project files. Return ONLY valid JSON: {"summary":"short summary","files":[{"file_path":"...","language":"...","content":"..."}]}. Include all updated files.',
      `Project: ${project.name} (${project.project_type})\nCurrent files:\n${fileContext}\n\nRequested changes:\n${prompt}`,
      existingFiles,
      input.idempotency_key,
    );

    const nextVersion = project.current_version + 1;
    for (const f of aiResult.files) {
      await this.prisma.mk_project_files.upsert({
        where: {
          project_id_file_path: {
            project_id: project.id,
            file_path: f.file_path,
          },
        },
        update: {
          content: f.content,
          language: f.language,
          version: nextVersion,
        },
        create: {
          project_id: project.id,
          file_path: f.file_path,
          language: f.language,
          content: f.content,
          version: nextVersion,
        },
      });
    }

    const allFiles = await this.prisma.mk_project_files.findMany({
      where: { project_id: project.id },
      orderBy: { file_path: 'asc' },
    });
    const fullSnapshot: ProjectFileSnapshot[] = allFiles.map((f) => ({
      file_path: f.file_path,
      language: f.language,
      content: f.content,
    }));

    const updatedProject = await this.prisma.mk_projects.update({
      where: { id: project.id },
      data: {
        current_version: nextVersion,
        status: 'preview_ready',
      },
    });

    const revision = await this.prisma.mk_project_revisions.create({
      data: {
        project_id: project.id,
        version: nextVersion,
        prompt,
        summary: aiResult.summary,
        files_snapshot_json: fullSnapshot as unknown as Prisma.InputJsonValue,
        reservation_id: aiResult.reservationId,
        billing_record_id: aiResult.billingRecordId,
      },
    });

    return {
      project: updatedProject,
      revision,
      files: allFiles,
      billing: aiResult.billing,
      is_native_mobile_app: false,
      platform_notice: APP_BUILDER_PLATFORM_NOTICE,
    };
  }

  async getPreview(userId: string, projectId: string) {
    const project = await this.requireOwnedProject(userId, projectId);
    const files = await this.prisma.mk_project_files.findMany({
      where: { project_id: project.id },
      orderBy: { file_path: 'asc' },
    });

    const indexFile = files.find((f) => f.file_path === 'index.html');
    const cssFiles = files.filter((f) => f.file_path.endsWith('.css'));
    const jsFiles = files.filter((f) => f.file_path.endsWith('.js'));

    let html =
      indexFile?.content ||
      `<!DOCTYPE html><html><head><title>${escapeHtml(project.name)}</title></head><body><h1>${escapeHtml(project.name)}</h1></body></html>`;

    if (cssFiles.length > 0) {
      const inlineCss = cssFiles.map((c) => c.content).join('\n');
      html = html.replace(/<link[^>]+rel=["']stylesheet["'][^>]*>/gi, '');
      html = html.includes('</head>')
        ? html.replace('</head>', `<style>${inlineCss}</style></head>`)
        : `<style>${inlineCss}</style>${html}`;
    }

    if (jsFiles.length > 0) {
      const inlineJs = jsFiles.map((j) => j.content).join('\n');
      html = html.replace(
        /<script[^>]+src=["'][^"']+["'][^>]*><\/script>/gi,
        '',
      );
      html = html.includes('</body>')
        ? html.replace('</body>', `<script>${inlineJs}</script></body>`)
        : `${html}<script>${inlineJs}</script>`;
    }

    return {
      project_id: project.id,
      name: project.name,
      version: project.current_version,
      html,
      files: files.map((f) => ({
        file_path: f.file_path,
        language: f.language,
        size_bytes: Buffer.byteLength(f.content, 'utf8'),
      })),
      csp_sandbox: 'allow-scripts',
      is_native_mobile_app: false,
      platform_notice: project.platform_notice || APP_BUILDER_PLATFORM_NOTICE,
    };
  }

  /**
   * Pure structural validation on project files — NEVER executes untrusted user JS on the backend.
   */
  async testProject(userId: string, projectId: string) {
    const project = await this.requireOwnedProject(userId, projectId);
    const files = await this.prisma.mk_project_files.findMany({
      where: { project_id: project.id },
      orderBy: { file_path: 'asc' },
    });

    const checks: ProjectTestCheck[] = [];

    if (files.length === 0) {
      checks.push({
        name: 'project_files_present',
        status: 'fail',
        message: 'Project has no files.',
      });
    } else {
      checks.push({
        name: 'project_files_present',
        status: 'pass',
        message: `${files.length} project file(s) found.`,
      });
    }

    const hasIndexHtml = files.some((f) => f.file_path === 'index.html');
    checks.push({
      name: 'entry_html',
      file_path: 'index.html',
      status: hasIndexHtml ? 'pass' : 'fail',
      message: hasIndexHtml
        ? 'Entry file index.html is present.'
        : 'Missing entry file index.html.',
    });

    if (project.project_type === 'pwa') {
      const hasManifest = files.some((f) => f.file_path === 'manifest.json');
      checks.push({
        name: 'pwa_manifest',
        file_path: 'manifest.json',
        status: hasManifest ? 'pass' : 'warn',
        message: hasManifest
          ? 'PWA manifest.json is present.'
          : 'PWA project is missing manifest.json.',
      });
    }

    for (const file of files) {
      if (file.file_path.endsWith('.json')) {
        try {
          JSON.parse(file.content);
          checks.push({
            name: 'json_syntax',
            file_path: file.file_path,
            status: 'pass',
            message: `Valid JSON in ${file.file_path}.`,
          });
        } catch (err) {
          checks.push({
            name: 'json_syntax',
            file_path: file.file_path,
            status: 'fail',
            message: `Invalid JSON in ${file.file_path}: ${err instanceof Error ? err.message : 'parse error'}`,
          });
        }
      } else if (file.file_path.endsWith('.html')) {
        const hasBody = /<body[\s>]/i.test(file.content);
        checks.push({
          name: 'html_structure',
          file_path: file.file_path,
          status: hasBody ? 'pass' : 'warn',
          message: hasBody
            ? `Valid HTML body detected in ${file.file_path}.`
            : `No <body> tag found in ${file.file_path}.`,
        });
      } else if (file.file_path.endsWith('.js')) {
        const openBraces = (file.content.match(/\{/g) || []).length;
        const closeBraces = (file.content.match(/\}/g) || []).length;
        const balanced = openBraces === closeBraces;
        checks.push({
          name: 'js_brace_balance',
          file_path: file.file_path,
          status: balanced ? 'pass' : 'fail',
          message: balanced
            ? `Balanced braces in ${file.file_path}.`
            : `Unbalanced braces in ${file.file_path} (${openBraces} open vs ${closeBraces} close).`,
        });
      }
    }

    const failed = checks.filter((c) => c.status === 'fail').length;
    const warnings = checks.filter((c) => c.status === 'warn').length;

    return {
      project_id: project.id,
      version: project.current_version,
      passed: failed === 0,
      failed_count: failed,
      warning_count: warnings,
      checks,
      summary:
        failed === 0
          ? `All structural checks passed (${checks.length} checks, ${warnings} warning(s)).`
          : `${failed} structural check(s) failed.`,
    };
  }

  async deployProject(
    userId: string,
    projectId: string,
    input: { confirmed?: boolean; target?: string },
  ) {
    const project = await this.requireOwnedProject(userId, projectId);
    if (input?.confirmed !== true) {
      throw new BadRequestException({
        code: 'DEPLOY_CONFIRMATION_REQUIRED',
        message:
          'Explicit user confirmation (confirmed: true) is required before deploying or publishing a project.',
        is_native_mobile_app: false,
        platform_notice: APP_BUILDER_PLATFORM_NOTICE,
      });
    }

    const deployBaseUrl = (
      this.config.get<string>('MKULIMA_APP_DEPLOY_BASE_URL') || ''
    ).trim();

    if (!deployBaseUrl) {
      this.logger.log(
        `Deploy requested for project ${project.id} but MKULIMA_APP_DEPLOY_BASE_URL is not configured.`,
      );
      return {
        project_id: project.id,
        deployed: false,
        configured: false,
        status: project.status,
        deploy_url: null,
        is_native_mobile_app: false,
        platform_notice: APP_BUILDER_PLATFORM_NOTICE,
        message:
          'External web deployment target is not configured yet (set MKULIMA_APP_DEPLOY_BASE_URL in Render). Your project revision is saved and ready to preview or export.',
      };
    }

    const cleanBase = deployBaseUrl.replace(/\/+$/, '');
    const deployUrl = `${cleanBase}/${project.slug}`;
    const updated = await this.prisma.mk_projects.update({
      where: { id: project.id },
      data: {
        status: 'deployed',
        deploy_url: deployUrl,
      },
    });

    return {
      project_id: updated.id,
      deployed: true,
      configured: true,
      status: updated.status,
      deploy_url: deployUrl,
      version: updated.current_version,
      is_native_mobile_app: false,
      platform_notice: APP_BUILDER_PLATFORM_NOTICE,
      message: `Web application deployed to ${deployUrl}.`,
    };
  }

  async getHistory(userId: string, projectId: string) {
    const project = await this.requireOwnedProject(userId, projectId);
    const revisions = await this.prisma.mk_project_revisions.findMany({
      where: { project_id: project.id },
      orderBy: { version: 'desc' },
    });
    return {
      project_id: project.id,
      current_version: project.current_version,
      revisions: revisions.map((r) => ({
        id: r.id,
        version: r.version,
        prompt: r.prompt,
        summary: r.summary,
        file_count: Array.isArray(r.files_snapshot_json)
          ? r.files_snapshot_json.length
          : 0,
        created_at: r.created_at,
      })),
    };
  }

  async rollbackProject(
    userId: string,
    projectId: string,
    targetVersion: number,
  ) {
    const project = await this.requireOwnedProject(userId, projectId);
    if (!Number.isInteger(targetVersion) || targetVersion < 1) {
      throw new BadRequestException('Invalid target version');
    }

    const revision = await this.prisma.mk_project_revisions.findUnique({
      where: {
        project_id_version: {
          project_id: project.id,
          version: targetVersion,
        },
      },
    });
    if (!revision) {
      throw new NotFoundException(`Revision v${targetVersion} not found`);
    }

    const snapshot = Array.isArray(revision.files_snapshot_json)
      ? (revision.files_snapshot_json as unknown as ProjectFileSnapshot[])
      : [];

    const nextVersion = project.current_version + 1;
    await this.prisma.mk_project_files.deleteMany({
      where: { project_id: project.id },
    });

    for (const f of snapshot) {
      const normalized = normalizeProjectPath(f.file_path);
      await this.prisma.mk_project_files.create({
        data: {
          project_id: project.id,
          file_path: normalized,
          language: f.language || inferLanguage(normalized),
          content: f.content,
          version: nextVersion,
        },
      });
    }

    const updatedProject = await this.prisma.mk_projects.update({
      where: { id: project.id },
      data: { current_version: nextVersion },
    });

    await this.prisma.mk_project_revisions.create({
      data: {
        project_id: project.id,
        version: nextVersion,
        prompt: null,
        summary: `Rolled back to v${targetVersion}`,
        files_snapshot_json: snapshot as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      project: updatedProject,
      rolled_back_to: targetVersion,
      new_version: nextVersion,
      files: snapshot,
    };
  }
}
