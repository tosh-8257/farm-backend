import * as crypto from 'crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import {
  FieldEncryption,
  fieldEncryption,
} from '../common/encryption/field-encryption';

export const GLOBAL_SENSITIVE_ACTIONS = new Set<string>([
  'send_message',
  'purchase',
  'delete_data',
  'publish_deploy',
  'share_external',
]);

export interface OAuthProviderSpec {
  authorizeUrl: string;
  tokenUrl: string;
  clientIdEnv: string;
  clientSecretEnv: string;
  defaultApiBaseUrl?: string;
}

/**
 * OAuth 2.0 provider specs for every built-in `oauth2` Connect Apps integration.
 * Google apps share MKULIMA_OAUTH_GOOGLE_*, Microsoft 365 apps share
 * MKULIMA_OAUTH_MICROSOFT_*, Meta apps (Facebook, Instagram, WhatsApp Business)
 * share MKULIMA_OAUTH_META_*, and Jira/Confluence share MKULIMA_OAUTH_ATLASSIAN_*.
 * Providers without a defaultApiBaseUrl are account/store/site-specific and need
 * a per-connection HTTPS base URL (see INTEGRATION_ENDPOINT_SPECS).
 */
export const OAUTH_PROVIDER_SPECS: Record<string, OAuthProviderSpec> = {
  'google-drive': {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://www.googleapis.com/drive/v3',
  },
  gmail: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://gmail.googleapis.com/gmail/v1',
  },
  'google-calendar': {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://www.googleapis.com/calendar/v3',
  },
  github: {
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    clientIdEnv: 'MKULIMA_OAUTH_GITHUB_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_GITHUB_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.github.com',
  },
  shopify: {
    authorizeUrl: 'https://admin.shopify.com/oauth/authorize',
    tokenUrl: 'https://admin.shopify.com/oauth/access_token',
    clientIdEnv: 'MKULIMA_OAUTH_SHOPIFY_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_SHOPIFY_CLIENT_SECRET',
  },
  notion: {
    authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_NOTION_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_NOTION_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.notion.com/v1',
  },
  slack: {
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    clientIdEnv: 'MKULIMA_OAUTH_SLACK_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_SLACK_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://slack.com/api',
  },
  'google-sheets': {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://sheets.googleapis.com/v4',
  },
  'google-docs': {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://docs.googleapis.com/v1',
  },
  youtube: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_GOOGLE_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://www.googleapis.com/youtube/v3',
  },
  outlook: {
    authorizeUrl:
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    clientIdEnv: 'MKULIMA_OAUTH_MICROSOFT_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_MICROSOFT_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://graph.microsoft.com/v1.0',
  },
  'microsoft-teams': {
    authorizeUrl:
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    clientIdEnv: 'MKULIMA_OAUTH_MICROSOFT_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_MICROSOFT_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://graph.microsoft.com/v1.0',
  },
  onedrive: {
    authorizeUrl:
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    clientIdEnv: 'MKULIMA_OAUTH_MICROSOFT_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_MICROSOFT_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://graph.microsoft.com/v1.0',
  },
  facebook: {
    authorizeUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
    clientIdEnv: 'MKULIMA_OAUTH_META_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_META_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://graph.facebook.com/v21.0',
  },
  instagram: {
    authorizeUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
    clientIdEnv: 'MKULIMA_OAUTH_META_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_META_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://graph.facebook.com/v21.0',
  },
  'whatsapp-business': {
    authorizeUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
    clientIdEnv: 'MKULIMA_OAUTH_META_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_META_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://graph.facebook.com/v21.0',
  },
  discord: {
    authorizeUrl: 'https://discord.com/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    clientIdEnv: 'MKULIMA_OAUTH_DISCORD_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_DISCORD_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://discord.com/api/v10',
  },
  zoom: {
    authorizeUrl: 'https://zoom.us/oauth/authorize',
    tokenUrl: 'https://zoom.us/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_ZOOM_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_ZOOM_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.zoom.us/v2',
  },
  mailchimp: {
    authorizeUrl: 'https://login.mailchimp.com/oauth2/authorize',
    tokenUrl: 'https://login.mailchimp.com/oauth2/token',
    clientIdEnv: 'MKULIMA_OAUTH_MAILCHIMP_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_MAILCHIMP_CLIENT_SECRET',
  },
  'x-twitter': {
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    clientIdEnv: 'MKULIMA_OAUTH_X_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_X_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.x.com/2',
  },
  linkedin: {
    authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    clientIdEnv: 'MKULIMA_OAUTH_LINKEDIN_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_LINKEDIN_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.linkedin.com/v2',
  },
  tiktok: {
    authorizeUrl: 'https://www.tiktok.com/v2/auth/authorize/',
    tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
    clientIdEnv: 'MKULIMA_OAUTH_TIKTOK_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_TIKTOK_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://open.tiktokapis.com/v2',
  },
  airtable: {
    authorizeUrl: 'https://airtable.com/oauth2/v1/authorize',
    tokenUrl: 'https://airtable.com/oauth2/v1/token',
    clientIdEnv: 'MKULIMA_OAUTH_AIRTABLE_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_AIRTABLE_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.airtable.com/v0',
  },
  asana: {
    authorizeUrl: 'https://app.asana.com/-/oauth_authorize',
    tokenUrl: 'https://app.asana.com/-/oauth_token',
    clientIdEnv: 'MKULIMA_OAUTH_ASANA_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_ASANA_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://app.asana.com/api/1.0',
  },
  monday: {
    authorizeUrl: 'https://auth.monday.com/oauth2/authorize',
    tokenUrl: 'https://auth.monday.com/oauth2/token',
    clientIdEnv: 'MKULIMA_OAUTH_MONDAY_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_MONDAY_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.monday.com/v2',
  },
  linear: {
    authorizeUrl: 'https://linear.app/oauth/authorize',
    tokenUrl: 'https://api.linear.app/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_LINEAR_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_LINEAR_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.linear.app',
  },
  jira: {
    authorizeUrl: 'https://auth.atlassian.com/authorize',
    tokenUrl: 'https://auth.atlassian.com/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_ATLASSIAN_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_ATLASSIAN_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.atlassian.com',
  },
  confluence: {
    authorizeUrl: 'https://auth.atlassian.com/authorize',
    tokenUrl: 'https://auth.atlassian.com/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_ATLASSIAN_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_ATLASSIAN_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.atlassian.com',
  },
  calendly: {
    authorizeUrl: 'https://auth.calendly.com/oauth/authorize',
    tokenUrl: 'https://auth.calendly.com/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_CALENDLY_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_CALENDLY_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.calendly.com',
  },
  dropbox: {
    authorizeUrl: 'https://www.dropbox.com/oauth2/authorize',
    tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
    clientIdEnv: 'MKULIMA_OAUTH_DROPBOX_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_DROPBOX_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.dropboxapi.com/2',
  },
  box: {
    authorizeUrl: 'https://account.box.com/api/oauth2/authorize',
    tokenUrl: 'https://api.box.com/oauth2/token',
    clientIdEnv: 'MKULIMA_OAUTH_BOX_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_BOX_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.box.com/2.0',
  },
  stripe: {
    authorizeUrl: 'https://connect.stripe.com/oauth/authorize',
    tokenUrl: 'https://connect.stripe.com/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_STRIPE_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_STRIPE_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.stripe.com/v1',
  },
  quickbooks: {
    authorizeUrl: 'https://appcenter.intuit.com/connect/oauth2',
    tokenUrl: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
    clientIdEnv: 'MKULIMA_OAUTH_QUICKBOOKS_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_QUICKBOOKS_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://quickbooks.api.intuit.com/v3',
  },
  xero: {
    authorizeUrl: 'https://login.xero.com/identity/connect/authorize',
    tokenUrl: 'https://identity.xero.com/connect/token',
    clientIdEnv: 'MKULIMA_OAUTH_XERO_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_XERO_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.xero.com/api.xro/2.0',
  },
  hubspot: {
    authorizeUrl: 'https://app.hubspot.com/oauth/authorize',
    tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
    clientIdEnv: 'MKULIMA_OAUTH_HUBSPOT_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_HUBSPOT_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.hubapi.com',
  },
  salesforce: {
    authorizeUrl: 'https://login.salesforce.com/services/oauth2/authorize',
    tokenUrl: 'https://login.salesforce.com/services/oauth2/token',
    clientIdEnv: 'MKULIMA_OAUTH_SALESFORCE_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_SALESFORCE_CLIENT_SECRET',
  },
  figma: {
    authorizeUrl: 'https://www.figma.com/oauth',
    tokenUrl: 'https://api.figma.com/v1/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_FIGMA_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_FIGMA_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.figma.com/v1',
  },
  canva: {
    authorizeUrl: 'https://www.canva.com/api/oauth/authorize',
    tokenUrl: 'https://api.canva.com/rest/v1/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_CANVA_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_CANVA_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://api.canva.com/rest/v1',
  },
  gitlab: {
    authorizeUrl: 'https://gitlab.com/oauth/authorize',
    tokenUrl: 'https://gitlab.com/oauth/token',
    clientIdEnv: 'MKULIMA_OAUTH_GITLAB_CLIENT_ID',
    clientSecretEnv: 'MKULIMA_OAUTH_GITLAB_CLIENT_SECRET',
    defaultApiBaseUrl: 'https://gitlab.com/api/v4',
  },
};

export interface IntegrationEndpointSpec {
  /** Well-known public HTTPS API base used when the user does not supply one. */
  defaultApiBaseUrl?: string;
  /** Account/store/site-specific endpoint: the user must supply an HTTPS base URL. */
  requiresBaseUrl?: boolean;
  /** Short hint shown to users when a base URL is needed. */
  baseUrlHint?: string;
}

/**
 * Endpoint metadata for built-in integrations whose API base is not already
 * described by OAUTH_PROVIDER_SPECS (mainly API-key providers), plus the
 * account-specific providers that require the user to supply a base URL.
 */
export const INTEGRATION_ENDPOINT_SPECS: Record<
  string,
  IntegrationEndpointSpec
> = {
  // API-key providers with well-known public API bases
  telegram: { defaultApiBaseUrl: 'https://api.telegram.org' },
  twilio: { defaultApiBaseUrl: 'https://api.twilio.com/2010-04-01' },
  sendgrid: { defaultApiBaseUrl: 'https://api.sendgrid.com/v3' },
  trello: { defaultApiBaseUrl: 'https://api.trello.com/1' },
  paystack: { defaultApiBaseUrl: 'https://api.paystack.co' },
  render: { defaultApiBaseUrl: 'https://api.render.com/v1' },
  cloudflare: { defaultApiBaseUrl: 'https://api.cloudflare.com/client/v4' },
  firebase: { defaultApiBaseUrl: 'https://firebase.googleapis.com/v1beta1' },
  vercel: { defaultApiBaseUrl: 'https://api.vercel.com' },
  supabase: { defaultApiBaseUrl: 'https://api.supabase.com/v1' },
  // Account / store / site-specific endpoints
  shopify: {
    requiresBaseUrl: true,
    baseUrlHint: 'https://your-store.myshopify.com/admin/api',
  },
  woocommerce: {
    requiresBaseUrl: true,
    baseUrlHint: 'https://your-store.example/wp-json/wc/v3',
  },
  mailchimp: {
    requiresBaseUrl: true,
    baseUrlHint: 'https://usX.api.mailchimp.com/3.0',
  },
  salesforce: {
    requiresBaseUrl: true,
    baseUrlHint: 'https://your-domain.my.salesforce.com/services/data/v60.0',
  },
  'zapier-webhooks': {
    requiresBaseUrl: true,
    baseUrlHint: 'https://hooks.zapier.com/hooks/catch/...',
  },
  'custom-api': {
    requiresBaseUrl: true,
    baseUrlHint: 'https://api.example.com',
  },
  'mcp-server': {
    requiresBaseUrl: true,
    baseUrlHint: 'https://mcp.example.com/mcp',
  },
};

/** Default public HTTPS API base for a built-in integration, if well-known. */
export function getDefaultApiBaseUrl(slug: string): string | undefined {
  return (
    OAUTH_PROVIDER_SPECS[slug]?.defaultApiBaseUrl ??
    INTEGRATION_ENDPOINT_SPECS[slug]?.defaultApiBaseUrl
  );
}

/** Whether connecting this integration requires the user to supply a base URL. */
export function integrationRequiresBaseUrl(slug: string): boolean {
  return INTEGRATION_ENDPOINT_SPECS[slug]?.requiresBaseUrl === true;
}

function isPrivateOrReservedIpv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

/**
 * Validates that an external Custom API or MCP URL is HTTPS and does not target
 * loopback, link-local, metadata, or private RFC1918/RFC4193 hosts (SSRF protection).
 */
export function validateExternalHttpsUrl(rawUrl: string): URL {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed || trimmed.length > 512) {
    throw new BadRequestException('External URL must be 1–512 characters');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BadRequestException('Invalid URL format');
  }

  if (parsed.protocol !== 'https:') {
    throw new BadRequestException('Only HTTPS external URLs are permitted');
  }
  if (parsed.username || parsed.password) {
    throw new BadRequestException(
      'URLs with embedded credentials are not allowed',
    );
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:') ||
    host.startsWith('::ffff:127.') ||
    host.startsWith('::ffff:10.') ||
    host.startsWith('::ffff:169.254.') ||
    host.startsWith('::ffff:192.168.') ||
    isPrivateOrReservedIpv4(host)
  ) {
    throw new BadRequestException(
      'Private, loopback, link-local, or internal hostnames are blocked',
    );
  }

  return parsed;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((x): x is string => typeof x === 'string');
}

function sanitizeSummary(raw: string, secrets: string[]): string {
  let out = raw.slice(0, 600);
  for (const s of secrets) {
    if (s && s.length >= 6) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

@Injectable()
export class MkulimaIntegrationService {
  private readonly logger = new Logger(MkulimaIntegrationService.name);
  private fallbackEncryption: FieldEncryption | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Optional()
    @Inject('FIELD_ENCRYPTION')
    private readonly injectedEncryption?: FieldEncryption,
  ) {}

  private getEncryption(): FieldEncryption {
    if (this.injectedEncryption) return this.injectedEncryption;
    if (fieldEncryption) return fieldEncryption;
    if (!this.fallbackEncryption) {
      const key =
        this.config.get<string>('FIELD_ENCRYPTION_KEY') ||
        process.env.FIELD_ENCRYPTION_KEY ||
        crypto.randomBytes(32).toString('hex');
      this.fallbackEncryption = new FieldEncryption(key);
    }
    return this.fallbackEncryption;
  }

  private getOAuthStateSecret(): string {
    return (
      this.config.get<string>('JWT_SECRET') ||
      this.config.get<string>('FIELD_ENCRYPTION_KEY') ||
      process.env.JWT_SECRET ||
      'mkulima-oauth-state-fallback'
    );
  }

  private signOAuthState(payload: {
    userId: string;
    connectionId: string;
    slug: string;
    exp: number;
  }): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
      'base64url',
    );
    const sig = crypto
      .createHmac('sha256', this.getOAuthStateSecret())
      .update(encoded)
      .digest('base64url');
    return `${encoded}.${sig}`;
  }

  private verifyOAuthState(state: string): {
    userId: string;
    connectionId: string;
    slug: string;
    exp: number;
  } {
    const parts = String(state ?? '').split('.');
    if (parts.length !== 2) {
      throw new BadRequestException('Invalid OAuth state parameter');
    }
    const [encoded, sig] = parts;
    const expected = crypto
      .createHmac('sha256', this.getOAuthStateSecret())
      .update(encoded)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new BadRequestException('Invalid OAuth state signature');
    }
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as { userId: string; connectionId: string; slug: string; exp: number };
    if (!parsed.exp || Date.now() > parsed.exp) {
      throw new BadRequestException('OAuth state has expired');
    }
    return parsed;
  }

  private isOAuthConfigured(slug: string): boolean {
    const spec = OAUTH_PROVIDER_SPECS[slug];
    if (!spec) return false;
    const clientId = (this.config.get<string>(spec.clientIdEnv) || '').trim();
    const clientSecret = (
      this.config.get<string>(spec.clientSecretEnv) || ''
    ).trim();
    return Boolean(clientId && clientSecret);
  }

  private async findIntegrationByIdOrSlug(idOrSlug: string) {
    const key = String(idOrSlug ?? '').trim();
    if (!key) {
      throw new BadRequestException('Integration id or slug is required');
    }
    const integration = isUuid(key)
      ? await this.prisma.mk_integrations.findUnique({ where: { id: key } })
      : await this.prisma.mk_integrations.findUnique({ where: { slug: key } });
    if (!integration || !integration.is_enabled) {
      throw new NotFoundException('Integration not found');
    }
    return integration;
  }

  private async requireOwnedConnection(userId: string, connectionId: string) {
    const conn = await this.prisma.mk_user_connections.findFirst({
      where: { id: connectionId, user_id: userId },
    });
    if (!conn) {
      throw new NotFoundException('Connection not found');
    }
    return conn;
  }

  async listIntegrations() {
    const rows = await this.prisma.mk_integrations.findMany({
      where: { is_enabled: true },
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
    });

    return {
      integrations: rows.map((row) => {
        const spec = OAUTH_PROVIDER_SPECS[row.slug];
        return {
          id: row.id,
          slug: row.slug,
          name: row.name,
          category: row.category,
          auth_type: row.auth_type,
          description: row.description,
          icon: row.icon,
          scopes: asStringArray(row.scopes_json),
          sensitive_actions: asStringArray(row.sensitive_actions_json),
          oauth_configured:
            row.auth_type === 'oauth2'
              ? this.isOAuthConfigured(row.slug)
              : false,
          required_oauth_env: spec
            ? [spec.clientIdEnv, spec.clientSecretEnv]
            : [],
          default_api_base_url: getDefaultApiBaseUrl(row.slug) ?? null,
          requires_base_url: integrationRequiresBaseUrl(row.slug),
          base_url_hint:
            INTEGRATION_ENDPOINT_SPECS[row.slug]?.baseUrlHint ?? null,
          supports_api_key: true,
        };
      }),
    };
  }

  async connectIntegration(
    userId: string,
    integrationIdOrSlug: string,
    input: {
      display_name?: string;
      base_url?: string;
      api_key?: string;
      access_token?: string;
      refresh_token?: string;
      redirect_uri?: string;
      metadata?: Record<string, unknown>;
    },
  ) {
    const integration =
      await this.findIntegrationByIdOrSlug(integrationIdOrSlug);
    const displayName = (input.display_name || integration.name)
      .trim()
      .slice(0, 160);
    const sensitiveActions = asStringArray(integration.sensitive_actions_json);
    const enc = this.getEncryption();

    // Custom REST API or MCP Server connection (strict HTTPS + SSRF validation)
    if (
      integration.auth_type === 'custom_api' ||
      integration.auth_type === 'mcp'
    ) {
      if (!input.base_url) {
        throw new BadRequestException(
          `base_url is required for ${integration.name}`,
        );
      }
      const validatedUrl = validateExternalHttpsUrl(input.base_url);
      const rawKey = (input.api_key || input.access_token || '').trim();
      if (!rawKey) {
        throw new BadRequestException(
          `api_key or access_token is required for ${integration.name}`,
        );
      }

      const connection = await this.prisma.mk_user_connections.create({
        data: {
          user_id: userId,
          integration_id: integration.id,
          display_name: displayName,
          status: 'connected',
          base_url: validatedUrl.toString().replace(/\/+$/, ''),
          metadata_json: (input.metadata ?? {}) as Prisma.InputJsonValue,
        },
      });

      await this.prisma.mk_oauth_tokens.create({
        data: {
          connection_id: connection.id,
          encrypted_api_key: enc.encrypt(rawKey),
          token_type: 'Bearer',
          scopes_json: integration.scopes_json as Prisma.InputJsonValue,
        },
      });

      const defaultActions =
        integration.auth_type === 'mcp'
          ? ['tools:list', 'tools:call', ...sensitiveActions]
          : ['read', 'write', ...sensitiveActions];

      for (const actionKey of Array.from(new Set(defaultActions))) {
        const isSensitive =
          GLOBAL_SENSITIVE_ACTIONS.has(actionKey) ||
          sensitiveActions.includes(actionKey);
        await this.prisma.mk_tool_permissions.create({
          data: {
            connection_id: connection.id,
            action_key: actionKey,
            allowed: true,
            requires_confirmation: isSensitive,
          },
        });
      }

      return {
        connection: {
          id: connection.id,
          integration_id: integration.id,
          integration_slug: integration.slug,
          integration_name: integration.name,
          display_name: connection.display_name,
          status: connection.status,
          base_url: connection.base_url,
          has_credentials: true,
          created_at: connection.created_at,
        },
      };
    }

    // OAuth 2.0 or direct API-key/token fallback for any built-in integration
    const rawDirectToken = (input.access_token || input.api_key || '').trim();
    if (integration.auth_type === 'api_key' && !rawDirectToken) {
      throw new BadRequestException(
        `api_key or access_token is required for ${integration.name}`,
      );
    }
    if (rawDirectToken) {
      const baseUrl = this.resolveConnectionBaseUrl(
        integration.slug,
        integration.name,
        input.base_url,
      );

      const connection = await this.prisma.mk_user_connections.create({
        data: {
          user_id: userId,
          integration_id: integration.id,
          display_name: displayName,
          status: 'connected',
          base_url: baseUrl,
          metadata_json: (input.metadata ?? {}) as Prisma.InputJsonValue,
        },
      });

      await this.prisma.mk_oauth_tokens.create({
        data: {
          connection_id: connection.id,
          encrypted_access_token: input.access_token
            ? enc.encrypt(input.access_token.trim())
            : null,
          encrypted_refresh_token: input.refresh_token
            ? enc.encrypt(input.refresh_token.trim())
            : null,
          encrypted_api_key: input.api_key
            ? enc.encrypt(input.api_key.trim())
            : null,
          token_type: 'Bearer',
          scopes_json: integration.scopes_json as Prisma.InputJsonValue,
        },
      });

      const defaultActions = ['read', ...sensitiveActions];
      for (const actionKey of Array.from(new Set(defaultActions))) {
        const isSensitive =
          GLOBAL_SENSITIVE_ACTIONS.has(actionKey) ||
          sensitiveActions.includes(actionKey);
        await this.prisma.mk_tool_permissions.create({
          data: {
            connection_id: connection.id,
            action_key: actionKey,
            allowed: true,
            requires_confirmation: isSensitive,
          },
        });
      }

      return {
        connection: {
          id: connection.id,
          integration_id: integration.id,
          integration_slug: integration.slug,
          integration_name: integration.name,
          display_name: connection.display_name,
          status: connection.status,
          base_url: connection.base_url,
          has_credentials: true,
          created_at: connection.created_at,
        },
      };
    }

    // Standard OAuth 2.0 flow
    const spec = OAUTH_PROVIDER_SPECS[integration.slug];
    if (!spec || !this.isOAuthConfigured(integration.slug)) {
      throw new BadRequestException({
        code: 'OAUTH_NOT_CONFIGURED',
        message: `OAuth 2.0 is not yet configured for ${integration.name}. Set ${spec?.clientIdEnv ?? 'OAUTH_CLIENT_ID'} and ${spec?.clientSecretEnv ?? 'OAUTH_CLIENT_SECRET'} in Render, or connect using an API key/token.`,
        required_env: spec ? [spec.clientIdEnv, spec.clientSecretEnv] : [],
      });
    }

    const clientId = (this.config.get<string>(spec.clientIdEnv) || '').trim();
    const oauthBaseUrl = this.resolveConnectionBaseUrl(
      integration.slug,
      integration.name,
      input.base_url,
    );
    const redirectUri =
      input.redirect_uri?.trim() ||
      this.config.get<string>('MKULIMA_OAUTH_REDIRECT_URI') ||
      'https://farmapp-e2145.web.app/mkulima/oauth/callback';

    const connection = await this.prisma.mk_user_connections.create({
      data: {
        user_id: userId,
        integration_id: integration.id,
        display_name: displayName,
        status: 'pending_oauth',
        base_url: oauthBaseUrl,
        metadata_json: (input.metadata ?? {}) as Prisma.InputJsonValue,
      },
    });

    const state = this.signOAuthState({
      userId,
      connectionId: connection.id,
      slug: integration.slug,
      exp: Date.now() + 15 * 60 * 1000,
    });

    const scopes = asStringArray(integration.scopes_json);
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      state,
    });

    return {
      connection: {
        id: connection.id,
        integration_id: integration.id,
        integration_slug: integration.slug,
        integration_name: integration.name,
        display_name: connection.display_name,
        status: connection.status,
        has_credentials: false,
      },
      oauth_url: `${spec.authorizeUrl}?${params.toString()}`,
      oauth_configured: true,
    };
  }

  async handleOAuthCallback(
    userId: string,
    integrationIdOrSlug: string,
    input: { code: string; state: string; redirect_uri?: string },
  ) {
    const integration =
      await this.findIntegrationByIdOrSlug(integrationIdOrSlug);
    const verified = this.verifyOAuthState(input.state);
    if (verified.userId !== userId || verified.slug !== integration.slug) {
      throw new ForbiddenException(
        'OAuth state does not match authenticated user',
      );
    }

    const connection = await this.requireOwnedConnection(
      userId,
      verified.connectionId,
    );
    const spec = OAUTH_PROVIDER_SPECS[integration.slug];
    if (!spec || !this.isOAuthConfigured(integration.slug)) {
      throw new BadRequestException('OAuth provider is not configured');
    }

    const clientId = (this.config.get<string>(spec.clientIdEnv) || '').trim();
    const clientSecret = (
      this.config.get<string>(spec.clientSecretEnv) || ''
    ).trim();
    const redirectUri =
      input.redirect_uri?.trim() ||
      this.config.get<string>('MKULIMA_OAUTH_REDIRECT_URI') ||
      'https://farmapp-e2145.web.app/mkulima/oauth/callback';

    const tokenResp = await fetch(spec.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: input.code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
      }).toString(),
    });

    if (!tokenResp.ok) {
      throw new BadRequestException(
        `OAuth token exchange failed with status ${tokenResp.status}`,
      );
    }

    const tokenData = (await tokenResp.json()) as {
      access_token?: string;
      refresh_token?: string;
      token_type?: string;
      expires_in?: number;
    };

    if (!tokenData.access_token) {
      throw new BadRequestException(
        'OAuth provider did not return an access_token',
      );
    }

    const enc = this.getEncryption();
    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + tokenData.expires_in * 1000)
      : null;

    await this.prisma.mk_oauth_tokens.upsert({
      where: { connection_id: connection.id },
      update: {
        encrypted_access_token: enc.encrypt(tokenData.access_token),
        encrypted_refresh_token: tokenData.refresh_token
          ? enc.encrypt(tokenData.refresh_token)
          : null,
        token_type: tokenData.token_type || 'Bearer',
        expires_at: expiresAt,
      },
      create: {
        connection_id: connection.id,
        encrypted_access_token: enc.encrypt(tokenData.access_token),
        encrypted_refresh_token: tokenData.refresh_token
          ? enc.encrypt(tokenData.refresh_token)
          : null,
        token_type: tokenData.token_type || 'Bearer',
        scopes_json: integration.scopes_json as Prisma.InputJsonValue,
        expires_at: expiresAt,
      },
    });

    const updated = await this.prisma.mk_user_connections.update({
      where: { id: connection.id },
      data: { status: 'connected' },
    });

    const sensitiveActions = asStringArray(integration.sensitive_actions_json);
    for (const actionKey of Array.from(
      new Set(['read', ...sensitiveActions]),
    )) {
      const isSensitive =
        GLOBAL_SENSITIVE_ACTIONS.has(actionKey) ||
        sensitiveActions.includes(actionKey);
      await this.prisma.mk_tool_permissions.upsert({
        where: {
          connection_id_action_key: {
            connection_id: connection.id,
            action_key: actionKey,
          },
        },
        update: {},
        create: {
          connection_id: connection.id,
          action_key: actionKey,
          allowed: true,
          requires_confirmation: isSensitive,
        },
      });
    }

    return {
      connection: {
        id: updated.id,
        integration_slug: integration.slug,
        integration_name: integration.name,
        display_name: updated.display_name,
        status: updated.status,
        has_credentials: true,
      },
    };
  }

  /**
   * Resolves the HTTPS API base for a connection: a user-supplied URL (validated
   * against SSRF) wins, otherwise the provider's well-known default. Providers
   * with account/store-specific endpoints must receive a base URL.
   */
  private resolveConnectionBaseUrl(
    slug: string,
    name: string,
    supplied?: string,
  ): string | null {
    const trimmed = (supplied ?? '').trim();
    if (trimmed) {
      return validateExternalHttpsUrl(trimmed).toString().replace(/\/+$/, '');
    }
    const fallback = getDefaultApiBaseUrl(slug);
    if (fallback) return fallback;
    if (integrationRequiresBaseUrl(slug)) {
      const hint = INTEGRATION_ENDPOINT_SPECS[slug]?.baseUrlHint;
      throw new BadRequestException(
        `base_url is required for ${name}${hint ? ` (e.g. ${hint})` : ''}`,
      );
    }
    return null;
  }

  async listConnections(userId: string) {
    const connections = await this.prisma.mk_user_connections.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
    });
    if (connections.length === 0) {
      return { connections: [] };
    }

    const integrationIds = Array.from(
      new Set(connections.map((c) => c.integration_id)),
    );
    const connIds = connections.map((c) => c.id);

    const [integrations, permissions, tokens] = await Promise.all([
      this.prisma.mk_integrations.findMany({
        where: { id: { in: integrationIds } },
      }),
      this.prisma.mk_tool_permissions.findMany({
        where: { connection_id: { in: connIds } },
        orderBy: { action_key: 'asc' },
      }),
      this.prisma.mk_oauth_tokens.findMany({
        where: { connection_id: { in: connIds } },
        select: {
          connection_id: true,
          token_type: true,
          expires_at: true,
        },
      }),
    ]);

    const intById = new Map(integrations.map((i) => [i.id, i]));
    const tokenByConn = new Map(tokens.map((t) => [t.connection_id, t]));
    const permsByConn = new Map<string, typeof permissions>();
    for (const p of permissions) {
      const list = permsByConn.get(p.connection_id) ?? [];
      list.push(p);
      permsByConn.set(p.connection_id, list);
    }

    return {
      connections: connections.map((c) => {
        const integ = intById.get(c.integration_id);
        const tok = tokenByConn.get(c.id);
        return {
          id: c.id,
          integration_id: c.integration_id,
          integration_slug: integ?.slug ?? 'unknown',
          integration_name: integ?.name ?? c.display_name,
          category: integ?.category ?? 'other',
          auth_type: integ?.auth_type ?? 'api_key',
          icon: integ?.icon ?? 'extension',
          display_name: c.display_name,
          status: c.status,
          base_url: c.base_url,
          has_credentials: Boolean(tok),
          token_expires_at: tok?.expires_at ?? null,
          permissions: (permsByConn.get(c.id) ?? []).map((p) => ({
            action_key: p.action_key,
            allowed: p.allowed,
            requires_confirmation: p.requires_confirmation,
          })),
          created_at: c.created_at,
          updated_at: c.updated_at,
        };
      }),
    };
  }

  async updatePermissions(
    userId: string,
    connectionId: string,
    input: {
      permissions: Array<{
        action_key: string;
        allowed: boolean;
        requires_confirmation?: boolean;
      }>;
    },
  ) {
    const conn = await this.requireOwnedConnection(userId, connectionId);
    if (!Array.isArray(input?.permissions) || input.permissions.length === 0) {
      throw new BadRequestException('permissions array is required');
    }

    const updated: Array<{
      action_key: string;
      allowed: boolean;
      requires_confirmation: boolean;
    }> = [];
    for (const item of input.permissions) {
      const actionKey = String(item.action_key ?? '')
        .trim()
        .slice(0, 100);
      if (!actionKey) continue;
      // Sensitive actions ALWAYS require explicit confirmation — never allow disabling that guard.
      const requiresConfirmation = GLOBAL_SENSITIVE_ACTIONS.has(actionKey)
        ? true
        : Boolean(item.requires_confirmation);

      const row = await this.prisma.mk_tool_permissions.upsert({
        where: {
          connection_id_action_key: {
            connection_id: conn.id,
            action_key: actionKey,
          },
        },
        update: {
          allowed: Boolean(item.allowed),
          requires_confirmation: requiresConfirmation,
        },
        create: {
          connection_id: conn.id,
          action_key: actionKey,
          allowed: Boolean(item.allowed),
          requires_confirmation: requiresConfirmation,
        },
      });
      updated.push({
        action_key: row.action_key,
        allowed: row.allowed,
        requires_confirmation: row.requires_confirmation,
      });
    }

    return { connection_id: conn.id, permissions: updated };
  }

  async disconnectConnection(userId: string, connectionId: string) {
    const conn = await this.requireOwnedConnection(userId, connectionId);
    await this.prisma.mk_oauth_tokens.deleteMany({
      where: { connection_id: conn.id },
    });
    const updated = await this.prisma.mk_user_connections.update({
      where: { id: conn.id },
      data: { status: 'revoked' },
    });
    return {
      id: updated.id,
      status: updated.status,
      credentials_wiped: true,
    };
  }

  async invokeConnection(
    userId: string,
    connectionId: string,
    input: {
      action_key: string;
      method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      path?: string;
      tool_name?: string;
      payload?: Record<string, unknown>;
      confirmed?: boolean;
    },
  ) {
    const conn = await this.requireOwnedConnection(userId, connectionId);
    const actionKey = String(input.action_key ?? '')
      .trim()
      .slice(0, 100);
    if (!actionKey) {
      throw new BadRequestException('action_key is required');
    }

    if (conn.status !== 'connected') {
      await this.prisma.mk_tool_logs.create({
        data: {
          user_id: userId,
          connection_id: conn.id,
          action_key: actionKey,
          status: 'denied',
          request_summary: `Connection status is ${conn.status}`,
          error_message: 'Connection is not active',
        },
      });
      throw new ForbiddenException(
        'Connection is not active or has been revoked',
      );
    }

    const [integration, perm, tokenRow] = await Promise.all([
      this.prisma.mk_integrations.findUnique({
        where: { id: conn.integration_id },
      }),
      this.prisma.mk_tool_permissions.findUnique({
        where: {
          connection_id_action_key: {
            connection_id: conn.id,
            action_key: actionKey,
          },
        },
      }),
      this.prisma.mk_oauth_tokens.findUnique({
        where: { connection_id: conn.id },
      }),
    ]);

    if (perm && !perm.allowed) {
      await this.prisma.mk_tool_logs.create({
        data: {
          user_id: userId,
          connection_id: conn.id,
          action_key: actionKey,
          status: 'denied',
          request_summary: `Action "${actionKey}" disabled in permissions`,
          error_message: 'Permission denied by user connection settings',
        },
      });
      throw new ForbiddenException(
        `Action "${actionKey}" is disabled for this connection`,
      );
    }

    const integrationSensitive = asStringArray(
      integration?.sensitive_actions_json,
    );
    const needsConfirmation =
      GLOBAL_SENSITIVE_ACTIONS.has(actionKey) ||
      integrationSensitive.includes(actionKey) ||
      Boolean(perm?.requires_confirmation);

    if (needsConfirmation && input.confirmed !== true) {
      await this.prisma.mk_tool_logs.create({
        data: {
          user_id: userId,
          connection_id: conn.id,
          action_key: actionKey,
          status: 'confirmation_required',
          request_summary: `Blocked sensitive action "${actionKey}" pending explicit user confirmation`,
        },
      });
      throw new ForbiddenException({
        code: 'CONFIRMATION_REQUIRED',
        requires_confirmation: true,
        action_key: actionKey,
        message: `Action "${actionKey}" is a sensitive external action and requires explicit confirmation (confirmed: true).`,
      });
    }

    if (!tokenRow) {
      throw new ForbiddenException('No credentials stored for this connection');
    }

    const enc = this.getEncryption();
    const rawSecret = tokenRow.encrypted_access_token
      ? enc.decrypt(tokenRow.encrypted_access_token)
      : tokenRow.encrypted_api_key
        ? enc.decrypt(tokenRow.encrypted_api_key)
        : '';

    if (!rawSecret) {
      throw new ForbiddenException('Stored credential is empty');
    }

    if (!conn.base_url) {
      throw new BadRequestException(
        'Connection has no configured HTTPS endpoint base_url',
      );
    }

    // Re-validate base_url + relative path right before outbound request (SSRF guard)
    const base = validateExternalHttpsUrl(conn.base_url);
    const authType = integration?.auth_type || 'custom_api';

    let targetUrl: URL;
    let fetchMethod: string;
    let fetchBody: string | undefined;

    if (authType === 'mcp') {
      targetUrl = base;
      fetchMethod = 'POST';
      const rpcMethod =
        actionKey === 'tools:list' ? 'tools/list' : 'tools/call';
      fetchBody = JSON.stringify({
        jsonrpc: '2.0',
        id: crypto.randomUUID(),
        method: rpcMethod,
        params:
          rpcMethod === 'tools/call'
            ? {
                name: input.tool_name || actionKey,
                arguments: input.payload ?? {},
              }
            : {},
      });
    } else {
      const relPath = (input.path || '').trim();
      if (
        relPath.includes('..') ||
        relPath.startsWith('//') ||
        /^https?:/i.test(relPath)
      ) {
        throw new BadRequestException('Invalid relative API path');
      }
      const joined = relPath
        ? `${base.toString().replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`
        : base.toString();
      targetUrl = validateExternalHttpsUrl(joined);
      if (targetUrl.origin !== base.origin) {
        throw new BadRequestException(
          'Path cannot redirect to a different origin',
        );
      }
      fetchMethod = (input.method || 'GET').toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(fetchMethod)) {
        throw new BadRequestException('Unsupported HTTP method');
      }
      if (fetchMethod !== 'GET' && input.payload) {
        fetchBody = JSON.stringify(input.payload);
      }
    }

    try {
      const resp = await fetch(targetUrl.toString(), {
        method: fetchMethod,
        headers: {
          Authorization: `${tokenRow.token_type || 'Bearer'} ${rawSecret}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: fetchBody,
        redirect: 'error',
      });

      const rawText = await resp.text();
      const safePreview = sanitizeSummary(rawText, [rawSecret]);

      await this.prisma.mk_tool_logs.create({
        data: {
          user_id: userId,
          connection_id: conn.id,
          action_key: actionKey,
          status: resp.ok ? 'succeeded' : 'failed',
          request_summary: `${fetchMethod} ${targetUrl.origin}${targetUrl.pathname}`,
          response_summary: `HTTP ${resp.status}: ${safePreview.slice(0, 300)}`,
          error_message: resp.ok ? null : `Upstream HTTP ${resp.status}`,
        },
      });

      let parsedBody: unknown = safePreview;
      try {
        parsedBody = JSON.parse(safePreview);
      } catch {
        // leave as sanitized text
      }

      return {
        connection_id: conn.id,
        action_key: actionKey,
        status: resp.ok ? 'succeeded' : 'failed',
        http_status: resp.status,
        data: parsedBody,
      };
    } catch (err) {
      const errMsg = sanitizeSummary(
        err instanceof Error ? err.message : 'External request failed',
        [rawSecret],
      );
      await this.prisma.mk_tool_logs.create({
        data: {
          user_id: userId,
          connection_id: conn.id,
          action_key: actionKey,
          status: 'failed',
          request_summary: `${fetchMethod} ${targetUrl.origin}${targetUrl.pathname}`,
          error_message: errMsg,
        },
      });
      throw new BadRequestException(
        `External integration call failed: ${errMsg}`,
      );
    }
  }

  async listToolLogs(userId: string, connectionId?: string) {
    if (connectionId) {
      await this.requireOwnedConnection(userId, connectionId);
    }
    const logs = await this.prisma.mk_tool_logs.findMany({
      where: {
        user_id: userId,
        ...(connectionId ? { connection_id: connectionId } : {}),
      },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    return { logs };
  }
}
