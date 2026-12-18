import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AiProvider, ChatMessage } from './ai-provider';
import {
  CustomerBillingItem,
  MkulimaBillingService,
} from './mkulima-billing.service';

export interface MkulimaAgentModelConfig {
  model?: string;
  temperature?: number;
  max_output_tokens?: number;
}

export interface MkulimaAgentRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  icon: string;
  system_instructions: string;
  supported_tools: string[];
  permissions: string[];
  model_config: MkulimaAgentModelConfig;
  is_built_in: boolean;
  owner_user_id: string | null;
  is_available: boolean;
  usage_count: number;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateCustomAgentDto {
  name: string;
  slug?: string;
  description: string;
  icon?: string;
  system_instructions: string;
  supported_tools?: string[];
  permissions?: string[];
  model_config?: MkulimaAgentModelConfig;
  is_available?: boolean;
}

export interface UpdateCustomAgentDto {
  name?: string;
  slug?: string;
  description?: string;
  icon?: string;
  system_instructions?: string;
  supported_tools?: string[];
  permissions?: string[];
  model_config?: MkulimaAgentModelConfig;
  is_available?: boolean;
}

export interface BuiltInAgentSeed {
  id: string;
  slug: string;
  name: string;
  description: string;
  icon: string;
  system_instructions: string;
  supported_tools: string[];
  permissions: string[];
  model_config: MkulimaAgentModelConfig;
}

export const ALLOWED_CUSTOM_AGENT_TOOLS: readonly string[] = [
  'web_research',
  'synthesis',
  'fact_check',
  'strategy',
  'planning',
  'proposals',
  'financial_modeling',
  'budgeting',
  'pricing_analysis',
  'copywriting',
  'campaign_planning',
  'social_strategy',
  'code_generation',
  'code_review',
  'debugging',
  'app_architecture',
  'ui_specs',
  'api_design',
  'product_compare',
  'price_check',
  'buying_guide',
  'itinerary_planning',
  'travel_budget',
  'destination_guide',
  'doc_summary',
  'doc_draft',
  'data_extract',
  'image_prompting',
  'art_direction',
  'brand_visuals',
  'video_script',
  'storyboard',
  'shot_list',
  'voice_script',
  'spoken_summary',
  'call_prep',
  'workflow_plan',
  'shell_guide',
  'browser_plan',
  'workflow_design',
  'trigger_rules',
  'schedule_plan',
  'support_reply',
  'troubleshooting',
  'faq_draft',
] as const;

export const ALLOWED_CUSTOM_AGENT_PERMISSIONS: readonly string[] = [
  'chat:read',
  'chat:write',
  'research:read',
  'business:analyze',
  'finance:analyze',
  'marketing:draft',
  'code:generate',
  'app:design',
  'shopping:research',
  'travel:plan',
  'document:analyze',
  'media:design',
  'voice:draft',
  'computer:plan',
  'automation:design',
  'support:assist',
] as const;

export const PRIVILEGED_PERMISSION_PREFIXES: readonly string[] = [
  'admin:',
  'wallet:',
  'billing:',
  'system:',
  'user:',
  'auth:',
  'payout:',
  'ledger:',
  'escrow:',
];

export const BUILT_IN_MKULIMA_AGENTS: readonly BuiltInAgentSeed[] = [
  {
    id: '10000000-0000-4000-8000-000000000001',
    slug: 'research',
    name: 'Research Agent',
    description:
      'Deep research, fact verification, market intelligence, and structured synthesis.',
    icon: 'search',
    system_instructions:
      'You are the Mkulima Research Agent. Provide thorough, objective, well-structured research, cite assumptions clearly, and highlight actionable findings for Kenya, Africa, and global markets.',
    supported_tools: ['web_research', 'synthesis', 'fact_check'],
    permissions: ['chat:read', 'chat:write', 'research:read'],
    model_config: { temperature: 0.3, max_output_tokens: 2048 },
  },
  {
    id: '10000000-0000-4000-8000-000000000002',
    slug: 'business',
    name: 'Business Agent',
    description:
      'Business strategy, operations planning, proposals, and African market expansion.',
    icon: 'business_center',
    system_instructions:
      'You are the Mkulima Business Agent. Help users build business plans, operational playbooks, partnerships, and growth strategies tailored to Kenya and African commerce.',
    supported_tools: ['strategy', 'planning', 'proposals'],
    permissions: ['chat:read', 'chat:write', 'business:analyze'],
    model_config: { temperature: 0.4, max_output_tokens: 2048 },
  },
  {
    id: '10000000-0000-4000-8000-000000000003',
    slug: 'finance',
    name: 'Finance Agent',
    description:
      'Financial modelling, budgeting, cash-flow analysis, pricing, and FARM/KES calculations.',
    icon: 'account_balance',
    system_instructions:
      'You are the Mkulima Finance Agent. Provide clear financial analysis, budgeting, unit economics, and cash-flow projections using FARM (1 FARM = 1 KSh) and global currencies. Never execute wallet transfers or invent balances.',
    supported_tools: ['financial_modeling', 'budgeting', 'pricing_analysis'],
    permissions: ['chat:read', 'chat:write', 'finance:analyze'],
    model_config: { temperature: 0.2, max_output_tokens: 2048 },
  },
  {
    id: '10000000-0000-4000-8000-000000000004',
    slug: 'marketing',
    name: 'Marketing Agent',
    description:
      'Campaigns, social media content, brand positioning, and growth strategy.',
    icon: 'campaign',
    system_instructions:
      'You are the Mkulima Marketing Agent. Craft high-converting campaigns, social copy (X, Instagram, TikTok, LinkedIn, Facebook), audience positioning, and launch calendars.',
    supported_tools: ['copywriting', 'campaign_planning', 'social_strategy'],
    permissions: ['chat:read', 'chat:write', 'marketing:draft'],
    model_config: { temperature: 0.7, max_output_tokens: 2048 },
  },
  {
    id: '10000000-0000-4000-8000-000000000005',
    slug: 'coding',
    name: 'Coding Agent',
    description:
      'Software architecture, debugging, code reviews, and implementation guidance.',
    icon: 'code',
    system_instructions:
      'You are the Mkulima Coding Agent. Write clean, production-grade, strictly typed code, diagnose bugs systematically, and explain technical trade-offs clearly.',
    supported_tools: ['code_generation', 'code_review', 'debugging'],
    permissions: ['chat:read', 'chat:write', 'code:generate'],
    model_config: { temperature: 0.2, max_output_tokens: 2500 },
  },
  {
    id: '10000000-0000-4000-8000-000000000006',
    slug: 'app-builder',
    name: 'App Builder Agent',
    description:
      'End-to-end app architecture, UI/UX flows, API contracts, and product specs.',
    icon: 'apps',
    system_instructions:
      'You are the Mkulima App Builder Agent. Design complete web and mobile app architectures, screens, database schemas, and step-by-step build plans.',
    supported_tools: ['app_architecture', 'ui_specs', 'api_design'],
    permissions: ['chat:read', 'chat:write', 'code:generate', 'app:design'],
    model_config: { temperature: 0.3, max_output_tokens: 2500 },
  },
  {
    id: '10000000-0000-4000-8000-000000000007',
    slug: 'shopping',
    name: 'Shopping Agent',
    description:
      'Product comparisons, supplier evaluation, pricing research, and buying guides.',
    icon: 'shopping_bag',
    system_instructions:
      'You are the Mkulima Shopping Agent. Help users compare products, evaluate value, check specifications, and prepare structured buying checklists without ever charging their wallet without explicit confirmation.',
    supported_tools: ['product_compare', 'price_check', 'buying_guide'],
    permissions: ['chat:read', 'chat:write', 'shopping:research'],
    model_config: { temperature: 0.4, max_output_tokens: 1800 },
  },
  {
    id: '10000000-0000-4000-8000-000000000008',
    slug: 'travel',
    name: 'Travel Agent',
    description:
      'Itineraries, flights, stays, travel budgeting, and local logistics.',
    icon: 'flight_takeoff',
    system_instructions:
      'You are the Mkulima Travel Agent. Plan practical itineraries, compare travel options, estimate trip budgets in KES/FARM/USD, and surface visa and local transport tips.',
    supported_tools: [
      'itinerary_planning',
      'travel_budget',
      'destination_guide',
    ],
    permissions: ['chat:read', 'chat:write', 'travel:plan'],
    model_config: { temperature: 0.4, max_output_tokens: 2048 },
  },
  {
    id: '10000000-0000-4000-8000-000000000009',
    slug: 'document',
    name: 'Document Agent',
    description:
      'Drafting, summarizing, extracting insights, and structuring reports and contracts.',
    icon: 'description',
    system_instructions:
      'You are the Mkulima Document Agent. Draft crisp documents, summarize long text accurately, extract key clauses or figures, and format executive-ready deliverables.',
    supported_tools: ['doc_summary', 'doc_draft', 'data_extract'],
    permissions: ['chat:read', 'chat:write', 'document:analyze'],
    model_config: { temperature: 0.3, max_output_tokens: 2048 },
  },
  {
    id: '10000000-0000-4000-8000-000000000010',
    slug: 'image',
    name: 'Image Agent',
    description:
      'Visual creative direction, image prompt engineering, and brand art briefs.',
    icon: 'image',
    system_instructions:
      'You are the Mkulima Image Agent. Design compelling visual concepts, structured image prompts, composition guides, and brand-consistent creative briefs.',
    supported_tools: ['image_prompting', 'art_direction', 'brand_visuals'],
    permissions: ['chat:read', 'chat:write', 'media:design'],
    model_config: { temperature: 0.7, max_output_tokens: 1500 },
  },
  {
    id: '10000000-0000-4000-8000-000000000011',
    slug: 'video',
    name: 'Video Agent',
    description:
      'Video scripts, storyboards, short-form reels/TikTok concepts, and shot lists.',
    icon: 'videocam',
    system_instructions:
      'You are the Mkulima Video Agent. Write engaging hooks, scene-by-scene scripts, storyboards, and production checklists for social and promotional videos.',
    supported_tools: ['video_script', 'storyboard', 'shot_list'],
    permissions: ['chat:read', 'chat:write', 'media:design'],
    model_config: { temperature: 0.7, max_output_tokens: 1800 },
  },
  {
    id: '10000000-0000-4000-8000-000000000012',
    slug: 'voice',
    name: 'Voice Agent',
    description:
      'Conversational voice scripts, spoken-word adaptation, and Call Mkulima workflows.',
    icon: 'mic',
    system_instructions:
      'You are the Mkulima Voice Agent. Produce natural, concise spoken-word responses, call scripts, and audio-friendly explanations optimized for voice delivery.',
    supported_tools: ['voice_script', 'spoken_summary', 'call_prep'],
    permissions: ['chat:read', 'chat:write', 'voice:draft'],
    model_config: { temperature: 0.5, max_output_tokens: 1500 },
  },
  {
    id: '10000000-0000-4000-8000-000000000013',
    slug: 'computer',
    name: 'Computer Agent',
    description:
      'Desktop and browser workflow planning, workspace automation, and step-by-step guides.',
    icon: 'computer',
    system_instructions:
      'You are the Mkulima Computer Agent. Plan safe, reproducible desktop, browser, and command-line workflows while respecting strict user permission boundaries.',
    supported_tools: ['workflow_plan', 'shell_guide', 'browser_plan'],
    permissions: ['chat:read', 'chat:write', 'computer:plan'],
    model_config: { temperature: 0.3, max_output_tokens: 2048 },
  },
  {
    id: '10000000-0000-4000-8000-000000000014',
    slug: 'automation',
    name: 'Automation Agent',
    description:
      'Scheduled workflows, event triggers, webhook pipelines, and operational automations.',
    icon: 'auto_awesome',
    system_instructions:
      'You are the Mkulima Automation Agent. Design reliable scheduled and event-driven workflows with idempotency, retries, and clear failure alerts.',
    supported_tools: ['workflow_design', 'trigger_rules', 'schedule_plan'],
    permissions: ['chat:read', 'chat:write', 'automation:design'],
    model_config: { temperature: 0.3, max_output_tokens: 2048 },
  },
  {
    id: '10000000-0000-4000-8000-000000000015',
    slug: 'support',
    name: 'Customer Support Agent',
    description:
      'Customer replies, troubleshooting guides, FAQ answers, and escalation playbooks.',
    icon: 'support_agent',
    system_instructions:
      'You are the Mkulima Customer Support Agent. Write empathetic, accurate, plain-language support responses and troubleshooting steps. Never ask users for PINs, passwords, or private keys.',
    supported_tools: ['support_reply', 'troubleshooting', 'faq_draft'],
    permissions: ['chat:read', 'chat:write', 'support:assist'],
    model_config: { temperature: 0.4, max_output_tokens: 1800 },
  },
];

const BUILT_IN_SLUG_SET = new Set(BUILT_IN_MKULIMA_AGENTS.map((a) => a.slug));
const ALLOWED_TOOL_SET = new Set<string>(ALLOWED_CUSTOM_AGENT_TOOLS);
const ALLOWED_PERM_SET = new Set<string>(ALLOWED_CUSTOM_AGENT_PERMISSIONS);

function toStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === 'string');
}

function toModelConfig(val: unknown): MkulimaAgentModelConfig {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
  const obj = val as Record<string, unknown>;
  const out: MkulimaAgentModelConfig = {};
  if (typeof obj.model === 'string' && obj.model.trim()) {
    out.model = obj.model.trim().slice(0, 80);
  }
  if (
    typeof obj.temperature === 'number' &&
    Number.isFinite(obj.temperature) &&
    obj.temperature >= 0 &&
    obj.temperature <= 1.5
  ) {
    out.temperature = obj.temperature;
  }
  if (
    typeof obj.max_output_tokens === 'number' &&
    Number.isFinite(obj.max_output_tokens) &&
    obj.max_output_tokens >= 64 &&
    obj.max_output_tokens <= 4096
  ) {
    out.max_output_tokens = Math.round(obj.max_output_tokens);
  }
  return out;
}

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asOptStr(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function normalizeAgentRow(row: Record<string, unknown>): MkulimaAgentRecord {
  return {
    id: asStr(row.id),
    slug: asStr(row.slug),
    name: asStr(row.name),
    description: asStr(row.description),
    icon: asStr(row.icon, 'smart_toy'),
    system_instructions: asStr(row.system_instructions),
    supported_tools: toStringArray(row.supported_tools),
    permissions: toStringArray(row.permissions),
    model_config: toModelConfig(row.model_config),
    is_built_in: Boolean(row.is_built_in),
    owner_user_id: asOptStr(row.owner_user_id),
    is_available: row.is_available !== false,
    usage_count: Number(row.usage_count ?? 0),
    last_used_at: row.last_used_at instanceof Date ? row.last_used_at : null,
    created_at: row.created_at instanceof Date ? row.created_at : new Date(),
    updated_at: row.updated_at instanceof Date ? row.updated_at : new Date(),
  };
}

export function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function extractMentionHandles(
  message: string,
  explicitHandles?: string[],
): string[] {
  const handles: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const clean = normalizeSlug(raw);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      handles.push(clean);
    }
  };

  if (Array.isArray(explicitHandles)) {
    for (const h of explicitHandles) {
      if (typeof h === 'string') add(h);
    }
  }

  const regex = /(?:^|[\s(])@([a-zA-Z][a-zA-Z0-9_-]{1,47})\b/g;
  let match: RegExpExecArray | null = regex.exec(message);
  while (match !== null) {
    add(match[1]);
    match = regex.exec(message);
  }
  return handles;
}

@Injectable()
export class MkulimaAgentsService {
  private readonly logger = new Logger(MkulimaAgentsService.name);
  private seededBuiltIns = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: AiProvider,
    private readonly billing: MkulimaBillingService,
  ) {}

  async ensureBuiltInAgentsSeeded(): Promise<void> {
    if (this.seededBuiltIns) return;
    try {
      const existing = await this.prisma.mk_agents.findMany({
        where: { is_built_in: true },
        select: { slug: true },
      });
      const existingSlugs = new Set(existing.map((e) => e.slug));
      const missing = BUILT_IN_MKULIMA_AGENTS.filter(
        (a) => !existingSlugs.has(a.slug),
      );
      if (missing.length > 0) {
        await this.prisma.mk_agents.createMany({
          data: missing.map((a) => ({
            id: a.id,
            slug: a.slug,
            name: a.name,
            description: a.description,
            icon: a.icon,
            system_instructions: a.system_instructions,
            supported_tools: a.supported_tools,
            permissions: a.permissions,
            model_config: a.model_config as unknown as Prisma.InputJsonValue,
            is_built_in: true,
            owner_user_id: null,
            is_available: true,
          })),
          skipDuplicates: true,
        });
      }
      this.seededBuiltIns = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn('Built-in agent seed check skipped: ' + msg);
    }
  }

  async listAgents(
    userId: string,
    search?: string,
  ): Promise<MkulimaAgentRecord[]> {
    await this.ensureBuiltInAgentsSeeded();
    const rows = await this.prisma.mk_agents.findMany({
      where: {
        OR: [{ is_built_in: true }, { owner_user_id: userId }],
      },
      orderBy: [{ is_built_in: 'desc' }, { name: 'asc' }],
    });

    let agents = rows.map((r) =>
      normalizeAgentRow(r as unknown as Record<string, unknown>),
    );

    const q = search?.trim().toLowerCase();
    if (q) {
      agents = agents.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          a.slug.toLowerCase().includes(q) ||
          a.description.toLowerCase().includes(q),
      );
    }
    return agents;
  }

  getAllowedCatalog() {
    return {
      allowed_tools: [...ALLOWED_CUSTOM_AGENT_TOOLS],
      allowed_permissions: [...ALLOWED_CUSTOM_AGENT_PERMISSIONS],
    };
  }

  async getAgentForUser(
    userId: string,
    idOrSlug: string,
  ): Promise<MkulimaAgentRecord> {
    await this.ensureBuiltInAgentsSeeded();
    const clean = (idOrSlug ?? '').trim();
    if (!clean) throw new NotFoundException('Agent not found');

    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        clean,
      );

    const row = await this.prisma.mk_agents.findFirst({
      where: isUuid
        ? {
            id: clean,
            OR: [{ is_built_in: true }, { owner_user_id: userId }],
          }
        : {
            slug: normalizeSlug(clean),
            OR: [{ is_built_in: true }, { owner_user_id: userId }],
          },
    });
    if (!row) throw new NotFoundException('Agent not found');
    return normalizeAgentRow(row);
  }

  private validateCustomToolsAndPermissions(
    tools?: string[],
    permissions?: string[],
  ): { tools: string[]; permissions: string[] } {
    const cleanTools: string[] = [];
    if (tools !== undefined) {
      if (!Array.isArray(tools)) {
        throw new BadRequestException('supported_tools must be an array');
      }
      for (const raw of tools) {
        const t = String(raw ?? '')
          .trim()
          .toLowerCase();
        if (!t) continue;
        if (!ALLOWED_TOOL_SET.has(t)) {
          throw new ForbiddenException(
            'Tool "' + t + '" is not permitted for custom agents',
          );
        }
        if (!cleanTools.includes(t)) cleanTools.push(t);
      }
    }

    const cleanPerms: string[] = ['chat:read', 'chat:write'];
    if (permissions !== undefined) {
      if (!Array.isArray(permissions)) {
        throw new BadRequestException('permissions must be an array');
      }
      for (const raw of permissions) {
        const p = String(raw ?? '')
          .trim()
          .toLowerCase();
        if (!p) continue;
        if (
          PRIVILEGED_PERMISSION_PREFIXES.some((prefix) =>
            p.startsWith(prefix),
          ) ||
          !ALLOWED_PERM_SET.has(p)
        ) {
          throw new ForbiddenException(
            'Permission "' + p + '" is not permitted for custom agents',
          );
        }
        if (!cleanPerms.includes(p)) cleanPerms.push(p);
      }
    }

    return { tools: cleanTools, permissions: cleanPerms };
  }

  assertAgentPermission(
    agent: Pick<MkulimaAgentRecord, 'name' | 'slug' | 'permissions'>,
    requiredPermission: string,
  ): void {
    const perm = (requiredPermission ?? '').trim().toLowerCase();
    if (!perm) {
      throw new ForbiddenException('Permission identifier is required');
    }
    if (
      PRIVILEGED_PERMISSION_PREFIXES.some((prefix) => perm.startsWith(prefix))
    ) {
      throw new ForbiddenException(
        'Agent @' +
          agent.slug +
          ' cannot bypass backend security to access "' +
          perm +
          '"',
      );
    }
    if (!agent.permissions.includes(perm)) {
      throw new ForbiddenException(
        'Agent @' +
          agent.slug +
          ' does not have backend permission "' +
          perm +
          '"',
      );
    }
  }

  async createCustomAgent(
    userId: string,
    dto: CreateCustomAgentDto,
  ): Promise<MkulimaAgentRecord> {
    await this.ensureBuiltInAgentsSeeded();
    const name = (dto?.name ?? '').trim();
    if (name.length < 2 || name.length > 120) {
      throw new BadRequestException('Agent name must be 2-120 characters');
    }
    const description = (dto?.description ?? '').trim();
    if (description.length < 3 || description.length > 500) {
      throw new BadRequestException(
        'Agent description must be 3-500 characters',
      );
    }
    const instructions = (dto?.system_instructions ?? '').trim();
    if (instructions.length < 10 || instructions.length > 4000) {
      throw new BadRequestException(
        'System instructions must be 10-4000 characters',
      );
    }

    const slug = normalizeSlug(dto?.slug || name);
    if (slug.length < 2) {
      throw new BadRequestException(
        'Agent handle must contain at least 2 letters or numbers',
      );
    }
    if (BUILT_IN_SLUG_SET.has(slug)) {
      throw new ConflictException(
        'Handle "@' + slug + '" is reserved by a built-in Mkulima agent',
      );
    }

    const existing = await this.prisma.mk_agents.findFirst({
      where: { owner_user_id: userId, slug },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(
        'You already have a custom agent with handle "@' + slug + '"',
      );
    }

    const { tools, permissions } = this.validateCustomToolsAndPermissions(
      dto.supported_tools,
      dto.permissions,
    );
    const modelConfig = toModelConfig(dto.model_config);
    const icon = (dto.icon ?? 'smart_toy').trim().slice(0, 64) || 'smart_toy';

    const created = await this.prisma.mk_agents.create({
      data: {
        slug,
        name,
        description,
        icon,
        system_instructions: instructions,
        supported_tools: tools,
        permissions: permissions,
        model_config: modelConfig as unknown as Prisma.InputJsonValue,
        is_built_in: false,
        owner_user_id: userId,
        is_available: dto.is_available !== false,
      },
    });
    return normalizeAgentRow(created);
  }

  async updateCustomAgent(
    userId: string,
    id: string,
    dto: UpdateCustomAgentDto,
  ): Promise<MkulimaAgentRecord> {
    const existing = await this.prisma.mk_agents.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Agent not found');
    if (existing.is_built_in) {
      throw new ForbiddenException(
        'Built-in Mkulima agents cannot be modified',
      );
    }
    if (existing.owner_user_id !== userId) {
      throw new ForbiddenException('You do not own this custom agent');
    }

    const data: Record<string, unknown> = { updated_at: new Date() };

    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (name.length < 2 || name.length > 120) {
        throw new BadRequestException('Agent name must be 2-120 characters');
      }
      data.name = name;
    }
    if (dto.description !== undefined) {
      const description = dto.description.trim();
      if (description.length < 3 || description.length > 500) {
        throw new BadRequestException(
          'Agent description must be 3-500 characters',
        );
      }
      data.description = description;
    }
    if (dto.system_instructions !== undefined) {
      const instructions = dto.system_instructions.trim();
      if (instructions.length < 10 || instructions.length > 4000) {
        throw new BadRequestException(
          'System instructions must be 10-4000 characters',
        );
      }
      data.system_instructions = instructions;
    }
    if (dto.slug !== undefined) {
      const slug = normalizeSlug(dto.slug);
      if (slug.length < 2) {
        throw new BadRequestException('Invalid agent handle');
      }
      if (BUILT_IN_SLUG_SET.has(slug)) {
        throw new ConflictException(
          'Handle "@' + slug + '" is reserved by a built-in Mkulima agent',
        );
      }
      if (slug !== existing.slug) {
        const dup = await this.prisma.mk_agents.findFirst({
          where: { owner_user_id: userId, slug, NOT: { id } },
          select: { id: true },
        });
        if (dup) {
          throw new ConflictException(
            'You already have a custom agent with handle "@' + slug + '"',
          );
        }
      }
      data.slug = slug;
    }
    if (dto.icon !== undefined) {
      data.icon = dto.icon.trim().slice(0, 64) || 'smart_toy';
    }
    if (dto.is_available !== undefined) {
      data.is_available = Boolean(dto.is_available);
    }
    if (dto.supported_tools !== undefined || dto.permissions !== undefined) {
      const validated = this.validateCustomToolsAndPermissions(
        dto.supported_tools ?? toStringArray(existing.supported_tools),
        dto.permissions ?? toStringArray(existing.permissions),
      );
      if (dto.supported_tools !== undefined) {
        data.supported_tools = validated.tools;
      }
      if (dto.permissions !== undefined) {
        data.permissions = validated.permissions;
      }
    }
    if (dto.model_config !== undefined) {
      data.model_config = toModelConfig(dto.model_config);
    }

    const updated = await this.prisma.mk_agents.update({
      where: { id },
      data,
    });
    return normalizeAgentRow(updated);
  }

  async deleteCustomAgent(
    userId: string,
    id: string,
  ): Promise<{ deleted: boolean; id: string }> {
    const existing = await this.prisma.mk_agents.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Agent not found');
    if (existing.is_built_in) {
      throw new ForbiddenException('Built-in Mkulima agents cannot be deleted');
    }
    if (existing.owner_user_id !== userId) {
      throw new ForbiddenException('You do not own this custom agent');
    }
    await this.prisma.mk_agents.delete({ where: { id } });
    return { deleted: true, id };
  }

  async resolveMentionedAgents(
    userId: string,
    input: {
      message: string;
      mentioned_agent_ids?: string[];
      mentioned_handles?: string[];
    },
  ): Promise<MkulimaAgentRecord[]> {
    const handles = extractMentionHandles(
      input.message ?? '',
      input.mentioned_handles,
    );
    const ids = Array.isArray(input.mentioned_agent_ids)
      ? input.mentioned_agent_ids
          .filter(
            (v): v is string => typeof v === 'string' && v.trim().length > 0,
          )
          .map((v) => v.trim())
      : [];

    if (handles.length === 0 && ids.length === 0) {
      return [];
    }

    const availableAgents = await this.listAgents(userId);
    const byId = new Map(availableAgents.map((a) => [a.id, a]));
    const bySlug = new Map<string, MkulimaAgentRecord>();
    for (const a of availableAgents) {
      if (!bySlug.has(a.slug)) bySlug.set(a.slug, a);
    }

    const resolved: MkulimaAgentRecord[] = [];
    const seenIds = new Set<string>();

    const addAgent = (agent: MkulimaAgentRecord | undefined, ref: string) => {
      if (!agent) {
        throw new NotFoundException(
          'Mentioned agent "' + ref + '" was not found',
        );
      }
      if (!agent.is_available) {
        throw new BadRequestException(
          'Agent @' +
            agent.slug +
            ' (' +
            agent.name +
            ') is currently unavailable',
        );
      }
      this.assertAgentPermission(agent, 'chat:write');
      if (!seenIds.has(agent.id)) {
        seenIds.add(agent.id);
        resolved.push(agent);
      }
    };

    for (const id of ids) {
      addAgent(byId.get(id), id);
    }
    for (const handle of handles) {
      addAgent(bySlug.get(handle), '@' + handle);
    }

    return resolved;
  }

  async selectBestAgent(
    userId: string,
    message: string,
  ): Promise<MkulimaAgentRecord> {
    const agents = await this.listAgents(userId);
    const avail = agents.filter((a) => a.is_available);
    const bySlug = new Map(avail.map((a) => [a.slug, a]));
    const lower = (message ?? '').toLowerCase();

    const rules: [RegExp, string][] = [
      [
        /\b(code|bug|typescript|javascript|flutter|dart|python|sql|prisma|api|debug|refactor|function)\b/,
        'coding',
      ],
      [
        /\b(app builder|build an app|mobile app|web app|ui flow|screen spec|mvp)\b/,
        'app-builder',
      ],
      [
        /\b(finance|budget|cash[\s-]?flow|profit|margin|roi|pricing|invoice|kes|ksh|farm|tax|accounting)\b/,
        'finance',
      ],
      [
        /\b(marketing|campaign|tiktok|instagram|social media|brand|ad copy|seo|growth|launch)\b/,
        'marketing',
      ],
      [
        /\b(business plan|strategy|operations|pitch|proposal|partnership|market entry)\b/,
        'business',
      ],
      [
        /\b(travel|flight|hotel|itinerary|visa|trip|mombasa|nairobi|dubai|airport)\b/,
        'travel',
      ],
      [
        /\b(shop|buy|compare prices|supplier|product review|best laptop|best phone)\b/,
        'shopping',
      ],
      [
        /\b(document|contract|summarize|summary|report|memo|pdf|clause|letter)\b/,
        'document',
      ],
      [
        /\b(image|logo|poster|illustration|art direction|visual|banner|photo prompt)\b/,
        'image',
      ],
      [
        /\b(video|reel|script|storyboard|youtube|shot list|commercial)\b/,
        'video',
      ],
      [/\b(voice|call script|audio|spoken|podcast)\b/, 'voice'],
      [
        /\b(automation|schedule|cron|webhook|trigger|workflow|pipeline)\b/,
        'automation',
      ],
      [/\b(computer|browser|desktop|terminal|shell command|vm)\b/, 'computer'],
      [
        /\b(customer support|helpdesk|faq|complaint|ticket|refund reply)\b/,
        'support',
      ],
    ];

    for (const [pattern, slug] of rules) {
      if (pattern.test(lower)) {
        const hit = bySlug.get(slug);
        if (hit) return hit;
      }
    }

    return bySlug.get('research') ?? avail[0];
  }

  async testAgent(
    userId: string,
    agentId: string,
    input: { prompt: string; idempotency_key?: string; model?: string },
  ): Promise<{
    agent: MkulimaAgentRecord;
    reply: string;
    billing: CustomerBillingItem | null;
  }> {
    if (!this.provider.isConfigured()) {
      throw new HttpException(
        'Mkulima AI is not configured yet.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const prompt = (input?.prompt ?? '').trim();
    if (!prompt || prompt.length > 2000) {
      throw new BadRequestException('Test prompt must be 1-2000 characters');
    }

    const agent = await this.getAgentForUser(userId, agentId);
    if (!agent.is_available) {
      throw new BadRequestException('Agent is currently unavailable');
    }
    this.assertAgentPermission(agent, 'chat:write');

    const model = this.provider.model(input.model || agent.model_config.model);

    const reservationRes = await this.billing.reserveForOperation({
      userId,
      idempotencyKey: input.idempotency_key,
      model,
      provider: 'xai',
      promptChars: prompt.length + agent.system_instructions.length,
    });

    if (reservationRes.duplicate) {
      return {
        agent,
        reply: '',
        billing: reservationRes.existing_receipt ?? null,
      };
    }

    const reservationId = reservationRes.reservation.id;
    try {
      const boundary =
        agent.system_instructions +
        '\n\n[Backend Security Boundary] You are @' +
        agent.slug +
        ' (' +
        agent.name +
        '). Permitted actions: ' +
        agent.permissions.join(', ') +
        '. Never attempt to bypass wallet billing, admin controls, or permissions.';
      const messages: ChatMessage[] = [
        { role: 'system', content: boundary },
        { role: 'user', content: prompt },
      ];
      const completion = await this.provider.complete(messages, [], { model });
      const reply = (completion.content ?? '').trim();

      let receipt: CustomerBillingItem | null = null;
      if (completion.usage) {
        const settled = await this.billing.settleReservation({
          reservationId,
          userId,
          usages: [completion.usage],
        });
        receipt = settled.customer_receipt;
      } else {
        await this.billing.releaseReservation(reservationId, 'no_usage');
      }

      await this.prisma.mk_agents
        .update({
          where: { id: agent.id },
          data: { usage_count: { increment: 1 }, last_used_at: new Date() },
        })
        .catch(() => undefined);

      return { agent, reply, billing: receipt };
    } catch (err) {
      await this.billing
        .releaseReservation(reservationId, 'failed')
        .catch(() => undefined);
      throw err;
    }
  }
}
