import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FieldEncryption } from '../common/encryption/field-encryption';
import { PrismaService } from '../database/prisma.service';
import {
  APP_BUILDER_PLATFORM_NOTICE,
  MkulimaAppBuilderService,
  normalizeProjectPath,
} from './mkulima-app-builder.service';
import {
  MkulimaIntegrationService,
  OAUTH_PROVIDER_SPECS,
  getDefaultApiBaseUrl,
  integrationRequiresBaseUrl,
  validateExternalHttpsUrl,
} from './mkulima-integration.service';
import { CUSTOMER_BILLING_DESCRIPTION } from './mkulima-billing.service';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

function createConfig(overrides: Record<string, string> = {}): ConfigService {
  return {
    get: jest.fn((key: string) => overrides[key]),
  } as unknown as ConfigService;
}

describe('Mkulima Phase 4 — App Builder & Connect Apps', () => {
  // ───────────────────────────────────────────────────────────────────────────
  // 1. App Builder tests
  // ───────────────────────────────────────────────────────────────────────────
  describe('MkulimaAppBuilderService', () => {
    const projects = new Map<string, any>();
    const files = new Map<string, any>();
    const revisions = new Map<string, any>();
    let idSeq = 1;
    const nextUuid = () =>
      `00000000-0000-4000-8000-${String(idSeq++).padStart(12, '0')}`;

    const mockPrisma = {
      mk_projects: {
        create: jest.fn(async ({ data }: any) => {
          const row = {
            id: nextUuid(),
            created_at: new Date(),
            updated_at: new Date(),
            preview_url: null,
            deploy_url: null,
            ...data,
          };
          projects.set(row.id, row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const existing = projects.get(where.id);
          const updated = { ...existing, ...data, updated_at: new Date() };
          projects.set(where.id, updated);
          return updated;
        }),
        findFirst: jest.fn(async ({ where }: any) => {
          for (const p of projects.values()) {
            if (p.id === where.id && p.user_id === where.user_id) return p;
          }
          return null;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          Array.from(projects.values()).filter(
            (p) => p.user_id === where.user_id,
          ),
        ),
        delete: jest.fn(async ({ where }: any) => {
          const row = projects.get(where.id);
          projects.delete(where.id);
          return row;
        }),
      },
      mk_project_files: {
        create: jest.fn(async ({ data }: any) => {
          const key = `${data.project_id}::${data.file_path}`;
          const row = { id: nextUuid(), updated_at: new Date(), ...data };
          files.set(key, row);
          return row;
        }),
        upsert: jest.fn(async ({ where, update, create }: any) => {
          const key = `${where.project_id_file_path.project_id}::${where.project_id_file_path.file_path}`;
          const existing = files.get(key);
          const row = existing
            ? { ...existing, ...update, updated_at: new Date() }
            : { id: nextUuid(), updated_at: new Date(), ...create };
          files.set(key, row);
          return row;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          Array.from(files.values())
            .filter((f) => f.project_id === where.project_id)
            .sort((a, b) => a.file_path.localeCompare(b.file_path)),
        ),
        deleteMany: jest.fn(async ({ where }: any) => {
          for (const [k, v] of files.entries()) {
            if (v.project_id === where.project_id) files.delete(k);
          }
          return { count: 1 };
        }),
      },
      mk_project_revisions: {
        create: jest.fn(async ({ data }: any) => {
          const key = `${data.project_id}::${data.version}`;
          const row = { id: nextUuid(), created_at: new Date(), ...data };
          revisions.set(key, row);
          return row;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          Array.from(revisions.values())
            .filter((r) => r.project_id === where.project_id)
            .sort((a, b) => b.version - a.version),
        ),
        findUnique: jest.fn(async ({ where }: any) => {
          const key = `${where.project_id_version.project_id}::${where.project_id_version.version}`;
          return revisions.get(key) ?? null;
        }),
        deleteMany: jest.fn(async ({ where }: any) => {
          for (const [k, v] of revisions.entries()) {
            if (v.project_id === where.project_id) revisions.delete(k);
          }
          return { count: 1 };
        }),
      },
    } as any;

    const mockProvider = {
      model: jest.fn(() => 'grok-3-mini'),
      complete: jest.fn(async () => ({
        content: JSON.stringify({
          summary: 'Added gold hero CTA banner',
          files: [
            {
              file_path: 'index.html',
              language: 'html',
              content:
                '<!DOCTYPE html><html><body><h1>Updated Hero</h1></body></html>',
            },
          ],
        }),
        usage: {
          model: 'grok-3-mini',
          prompt_tokens: 120,
          completion_tokens: 80,
          total_tokens: 200,
        },
      })),
    } as any;

    const mockBilling = {
      reserveForOperation: jest.fn(async () => ({
        duplicate: false,
        reservation: { id: 'res-p4-1' },
      })),
      settleReservation: jest.fn(async () => ({
        customer_receipt: {
          id: 'bill-p4-1',
          receipt_number: 'MK-P4-001',
          description: CUSTOMER_BILLING_DESCRIPTION,
          display_label: `${CUSTOMER_BILLING_DESCRIPTION} — KSh 1.20`,
          amount_farm: 1.2,
          currency: 'FARM',
          status: 'settled',
          refund_status: 'none',
          refunded_amount_farm: 0,
          conversation_id: null,
          created_at: new Date(),
        },
      })),
      releaseReservation: jest.fn(async () => undefined),
    } as any;

    beforeEach(() => {
      projects.clear();
      files.clear();
      revisions.clear();
      jest.clearAllMocks();
    });

    it('rejects path traversal and absolute paths in normalizeProjectPath', () => {
      expect(normalizeProjectPath('src/app.js')).toBe('src/app.js');
      expect(() => normalizeProjectPath('../secret.txt')).toThrow(
        BadRequestException,
      );
      expect(() => normalizeProjectPath('/etc/passwd')).toThrow(
        BadRequestException,
      );
      expect(() => normalizeProjectPath('a/../../b')).toThrow(
        BadRequestException,
      );
    });

    it('creates project, enforces ownership, runs prepaid AI iteration, history & rollback', async () => {
      const svc = new MkulimaAppBuilderService(
        mockPrisma,
        mockProvider,
        mockBilling,
        createConfig(),
      );

      const created = await svc.createProject(USER_A, {
        name: 'Nairobi Booking Portal',
        project_type: 'booking',
        description: 'Salon appointment booking app',
      });
      expect(created.project.name).toBe('Nairobi Booking Portal');
      expect(created.is_native_mobile_app).toBe(false);
      expect(created.platform_notice).toBe(APP_BUILDER_PLATFORM_NOTICE);

      // Ownership isolation
      await expect(svc.getProject(USER_B, created.project.id)).rejects.toThrow(
        NotFoundException,
      );
      await expect(
        svc.deleteProject(USER_B, created.project.id),
      ).rejects.toThrow(NotFoundException);

      // Prepaid-gated AI iteration
      const iterated = await svc.iterateProject(USER_A, created.project.id, {
        prompt: 'Add a gold hero CTA banner',
        idempotency_key: 'iter-1',
      });
      expect(mockBilling.reserveForOperation).toHaveBeenCalledTimes(1);
      expect(mockBilling.settleReservation).toHaveBeenCalledTimes(1);
      expect(iterated.billing?.description).toBe('Mkulima Usage Fees');
      expect(iterated.project.current_version).toBe(2);

      // Preview includes explicit web-preview notice (never claims native mobile app)
      const preview = await svc.getPreview(USER_A, created.project.id);
      expect(preview.is_native_mobile_app).toBe(false);
      expect(preview.platform_notice).toContain(
        'not a published native mobile app',
      );
      expect(preview.html).toContain('Updated Hero');

      // History & rollback to v1
      const hist = await svc.getHistory(USER_A, created.project.id);
      expect(hist.revisions.map((r) => r.version)).toEqual([2, 1]);

      const rolled = await svc.rollbackProject(USER_A, created.project.id, 1);
      expect(rolled.rolled_back_to).toBe(1);
      expect(rolled.new_version).toBe(3);

      // Structural test checks pass on valid scaffold
      const testRes = await svc.testProject(USER_A, created.project.id);
      expect(testRes.passed).toBe(true);

      // Deploy requires explicit confirmation
      await expect(
        svc.deployProject(USER_A, created.project.id, { confirmed: false }),
      ).rejects.toThrow(BadRequestException);

      // With confirmed: true and no deploy target env var, returns honest unconfigured response
      const deployRes = await svc.deployProject(USER_A, created.project.id, {
        confirmed: true,
      });
      expect(deployRes.deployed).toBe(false);
      expect(deployRes.configured).toBe(false);
      expect(deployRes.is_native_mobile_app).toBe(false);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Connect Apps & Security tests
  // ───────────────────────────────────────────────────────────────────────────
  describe('MkulimaIntegrationService', () => {
    const encryption = new FieldEncryption('a'.repeat(64));
    const seededSlugs = [
      ['google-drive', 'Google Drive', 'storage', 'oauth2', ['delete_data']],
      [
        'gmail',
        'Gmail',
        'communication',
        'oauth2',
        ['send_message', 'delete_data'],
      ],
      [
        'google-calendar',
        'Google Calendar',
        'productivity',
        'oauth2',
        ['delete_data'],
      ],
      [
        'github',
        'GitHub',
        'developer',
        'oauth2',
        ['publish_deploy', 'delete_data'],
      ],
      ['shopify', 'Shopify', 'commerce', 'oauth2', ['purchase', 'delete_data']],
      ['notion', 'Notion', 'productivity', 'oauth2', ['delete_data']],
      [
        'slack',
        'Slack',
        'communication',
        'oauth2',
        ['send_message', 'delete_data'],
      ],
      [
        'custom-api',
        'Custom REST API',
        'developer',
        'custom_api',
        ['send_message', 'purchase', 'delete_data', 'publish_deploy'],
      ],
      [
        'mcp-server',
        'MCP Server',
        'developer',
        'mcp',
        ['send_message', 'purchase', 'delete_data', 'publish_deploy'],
      ],
    ] as const;

    const integrationsMap = new Map<string, any>();
    const connectionsMap = new Map<
      string,
      { id: string; base_url: string | null; [key: string]: unknown }
    >();
    const tokensMap = new Map<
      string,
      { encrypted_api_key: string | null; [key: string]: unknown }
    >();
    const permsMap = new Map<string, any>();
    const logsList: any[] = [];
    let seq = 1;
    const uuid = () =>
      `10000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;

    const mockPrisma = {
      mk_integrations: {
        findMany: jest.fn(async () => Array.from(integrationsMap.values())),
        findUnique: jest.fn(async ({ where }: any) => {
          for (const row of integrationsMap.values()) {
            if (where.id && row.id === where.id) return row;
            if (where.slug && row.slug === where.slug) return row;
          }
          return null;
        }),
      },
      mk_user_connections: {
        create: jest.fn(async ({ data }: any) => {
          const row = {
            id: uuid(),
            created_at: new Date(),
            updated_at: new Date(),
            ...data,
          };
          connectionsMap.set(row.id, row);
          return row;
        }),
        findFirst: jest.fn(async ({ where }: any) => {
          for (const c of connectionsMap.values()) {
            if (c.id === where.id && c.user_id === where.user_id) return c;
          }
          return null;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          Array.from(connectionsMap.values()).filter(
            (c) => c.user_id === where.user_id,
          ),
        ),
        update: jest.fn(async ({ where, data }: any) => {
          const existing = connectionsMap.get(where.id);
          const updated = { ...existing, ...data, updated_at: new Date() };
          connectionsMap.set(where.id, updated);
          return updated;
        }),
      },
      mk_oauth_tokens: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: uuid(), updated_at: new Date(), ...data };
          tokensMap.set(data.connection_id, row);
          return row;
        }),
        findUnique: jest.fn(
          async ({ where }: any) => tokensMap.get(where.connection_id) ?? null,
        ),
        findMany: jest.fn(async ({ where }: any) =>
          Array.from(tokensMap.values()).filter((t) =>
            where.connection_id.in.includes(t.connection_id),
          ),
        ),
        deleteMany: jest.fn(async ({ where }: any) => {
          tokensMap.delete(where.connection_id);
          return { count: 1 };
        }),
      },
      mk_tool_permissions: {
        create: jest.fn(async ({ data }: any) => {
          const key = `${data.connection_id}::${data.action_key}`;
          const row = { id: uuid(), updated_at: new Date(), ...data };
          permsMap.set(key, row);
          return row;
        }),
        upsert: jest.fn(async ({ where, update, create }: any) => {
          const key = `${where.connection_id_action_key.connection_id}::${where.connection_id_action_key.action_key}`;
          const existing = permsMap.get(key);
          const row = existing
            ? { ...existing, ...update, updated_at: new Date() }
            : { id: uuid(), updated_at: new Date(), ...create };
          permsMap.set(key, row);
          return row;
        }),
        findUnique: jest.fn(async ({ where }: any) => {
          const key = `${where.connection_id_action_key.connection_id}::${where.connection_id_action_key.action_key}`;
          return permsMap.get(key) ?? null;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          Array.from(permsMap.values()).filter((p) =>
            where.connection_id.in.includes(p.connection_id),
          ),
        ),
      },
      mk_tool_logs: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: uuid(), created_at: new Date(), ...data };
          logsList.push(row);
          return row;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          logsList.filter(
            (l) =>
              l.user_id === where.user_id &&
              (!where.connection_id || l.connection_id === where.connection_id),
          ),
        ),
      },
    } as any;

    beforeEach(() => {
      integrationsMap.clear();
      connectionsMap.clear();
      tokensMap.clear();
      permsMap.clear();
      logsList.length = 0;
      for (const [slug, name, category, authType, sensitive] of seededSlugs) {
        const id = uuid();
        integrationsMap.set(id, {
          id,
          slug,
          name,
          category,
          auth_type: authType,
          description: `${name} integration`,
          icon: 'extension',
          scopes_json: ['read'],
          sensitive_actions_json: [...sensitive],
          is_enabled: true,
        });
      }
      jest.clearAllMocks();
    });

    it('blocks non-HTTPS and SSRF private/loopback/metadata URLs', () => {
      expect(
        validateExternalHttpsUrl('https://api.example.com/v1').hostname,
      ).toBe('api.example.com');
      for (const bad of [
        'http://api.example.com',
        'https://localhost:3000',
        'https://127.0.0.1/admin',
        'https://169.254.169.254/latest/meta-data/',
        'https://10.0.0.5/internal',
        'https://192.168.1.10/api',
        'https://172.16.0.9/api',
        'https://[::1]/api',
      ]) {
        expect(() => validateExternalHttpsUrl(bad)).toThrow(
          BadRequestException,
        );
      }
    });

    it('lists all 9 seeded integrations with OAuth configuration flags', async () => {
      const svc = new MkulimaIntegrationService(
        mockPrisma,
        createConfig({
          MKULIMA_OAUTH_GITHUB_CLIENT_ID: 'gh-id',
          MKULIMA_OAUTH_GITHUB_CLIENT_SECRET: 'gh-secret',
        }),
        encryption,
      );

      const catalog = await svc.listIntegrations();
      expect(catalog.integrations).toHaveLength(9);
      const gh = catalog.integrations.find((i) => i.slug === 'github');
      const gmail = catalog.integrations.find((i) => i.slug === 'gmail');
      expect(gh?.oauth_configured).toBe(true);
      expect(gmail?.oauth_configured).toBe(false);
    });

    it('encrypts credentials at rest, never returns them, blocks sensitive actions without confirmation, and wipes tokens on disconnect', async () => {
      const svc = new MkulimaIntegrationService(
        mockPrisma,
        createConfig(),
        encryption,
      );
      const secretKey = 'sk_live_super_secret_token_12345';

      const connected = await svc.connectIntegration(USER_A, 'custom-api', {
        display_name: 'My Store API',
        base_url: 'https://api.mystore.example/v1',
        api_key: secretKey,
      });

      // API response MUST NOT expose plaintext or ciphertext credentials
      const serialized = JSON.stringify(connected);
      expect(serialized).not.toContain(secretKey);
      expect(serialized).not.toContain('encrypted_api_key');

      // Stored DB row MUST be AES-256-GCM ciphertext != plaintext
      const storedToken = tokensMap.get(connected.connection.id);
      expect(storedToken.encrypted_api_key).toBeTruthy();
      expect(storedToken.encrypted_api_key).not.toBe(secretKey);
      expect(encryption.decrypt(storedToken.encrypted_api_key)).toBe(secretKey);

      // listConnections never exposes credentials
      const listed = await svc.listConnections(USER_A);
      expect(JSON.stringify(listed)).not.toContain(secretKey);
      expect(listed.connections[0].has_credentials).toBe(true);

      // Permission update cannot disable requires_confirmation on sensitive actions
      const perms = await svc.updatePermissions(
        USER_A,
        connected.connection.id,
        {
          permissions: [
            {
              action_key: 'delete_data',
              allowed: true,
              requires_confirmation: false,
            },
          ],
        },
      );
      expect(perms.permissions[0].requires_confirmation).toBe(true);

      // Sensitive action hard-blocked without confirmed: true and logged in mk_tool_logs
      await expect(
        svc.invokeConnection(USER_A, connected.connection.id, {
          action_key: 'delete_data',
          method: 'DELETE',
          path: '/items/1',
          confirmed: false,
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(logsList).toHaveLength(1);
      expect(logsList[0].status).toBe('confirmation_required');
      expect(logsList[0].action_key).toBe('delete_data');

      // Disconnect wipes encrypted tokens and marks revoked
      const disc = await svc.disconnectConnection(
        USER_A,
        connected.connection.id,
      );
      expect(disc.status).toBe('revoked');
      expect(disc.credentials_wiped).toBe(true);
      expect(tokensMap.get(connected.connection.id)).toBeUndefined();
    });
    describe('Expanded Connect Apps catalog (MKU-34)', () => {
      interface SeedRow {
        slug: string;
        name: string;
        category: string;
        authType: string;
        icon: string;
      }

      const readSeedRows = (): SeedRow[] => {
        const fs = jest.requireActual<typeof import('fs')>('fs');
        const path = jest.requireActual<typeof import('path')>('path');
        const dir = path.join(__dirname, '..', '..', 'prisma', 'migrations');
        const files = [
          '20261218090000_mkulima_phase4_app_builder_integrations',
          '20261218140000_mkulima_expanded_integrations_catalog',
        ];
        const rows: SeedRow[] = [];
        for (const f of files) {
          const sql = fs.readFileSync(
            path.join(dir, f, 'migration.sql'),
            'utf8',
          );
          const insert = sql.slice(
            sql.indexOf('INSERT INTO "mk_integrations"'),
          );
          const re =
            /^\s*\('([^']+)', '([^']+)', '([^']+)', '([^']+)', '([^']*)', '([^']+)'/gm;
          let m: RegExpExecArray | null;
          while ((m = re.exec(insert)) !== null) {
            rows.push({
              slug: m[1],
              name: m[2],
              category: m[3],
              authType: m[4],
              icon: m[6],
            });
          }
        }
        return rows;
      };

      const seedExpandedCatalog = () => {
        integrationsMap.clear();
        for (const row of readSeedRows()) {
          const id = uuid();
          integrationsMap.set(id, {
            id,
            slug: row.slug,
            name: row.name,
            category: row.category,
            auth_type: row.authType,
            description: `${row.name} integration`,
            icon: row.icon,
            scopes_json: ['read'],
            sensitive_actions_json: [],
            is_enabled: true,
          });
        }
      };

      it('seeds 53 unique built-in integrations across 8 categories and keeps the original 9', () => {
        const rows = readSeedRows();
        const slugs = rows.map((r) => r.slug);
        expect(new Set(slugs).size).toBe(slugs.length);
        expect(rows).toHaveLength(53);
        for (const original of [
          'google-drive',
          'gmail',
          'google-calendar',
          'github',
          'shopify',
          'notion',
          'slack',
          'custom-api',
          'mcp-server',
        ]) {
          expect(slugs).toContain(original);
        }
        const byCategory: Record<string, number> = {};
        for (const r of rows) {
          byCategory[r.category] = (byCategory[r.category] ?? 0) + 1;
        }
        expect(byCategory).toEqual({
          communication: 11,
          social: 6,
          productivity: 12,
          storage: 4,
          commerce: 6,
          crm: 2,
          design: 2,
          developer: 10,
        });
      });

      it('defines a real OAuth 2.0 spec for every oauth2 integration and none for api_key ones', () => {
        const rows = readSeedRows();
        const oauthRows = rows.filter((r) => r.authType === 'oauth2');
        expect(oauthRows).toHaveLength(39);
        for (const r of oauthRows) {
          const spec = OAUTH_PROVIDER_SPECS[r.slug];
          expect(spec).toBeDefined();
          expect(spec.authorizeUrl).toMatch(/^https:\/\//);
          expect(spec.tokenUrl).toMatch(/^https:\/\//);
          expect(spec.clientIdEnv).toMatch(
            /^MKULIMA_OAUTH_[A-Z0-9]+_CLIENT_ID$/,
          );
          expect(spec.clientSecretEnv).toBe(
            spec.clientIdEnv.replace(/_CLIENT_ID$/, '_CLIENT_SECRET'),
          );
        }
        for (const r of rows.filter((r) => r.authType !== 'oauth2')) {
          expect(OAUTH_PROVIDER_SPECS[r.slug]).toBeUndefined();
        }
        expect(Object.keys(OAUTH_PROVIDER_SPECS).sort()).toEqual(
          oauthRows.map((r) => r.slug).sort(),
        );
      });

      it('shares OAuth client env vars across Google, Microsoft, Meta, and Atlassian apps', () => {
        const envOf = (slug: string) => OAUTH_PROVIDER_SPECS[slug]?.clientIdEnv;
        for (const s of [
          'google-drive',
          'gmail',
          'google-calendar',
          'google-sheets',
          'google-docs',
          'youtube',
        ]) {
          expect(envOf(s)).toBe('MKULIMA_OAUTH_GOOGLE_CLIENT_ID');
        }
        for (const s of ['outlook', 'microsoft-teams', 'onedrive']) {
          expect(envOf(s)).toBe('MKULIMA_OAUTH_MICROSOFT_CLIENT_ID');
        }
        for (const s of ['facebook', 'instagram', 'whatsapp-business']) {
          expect(envOf(s)).toBe('MKULIMA_OAUTH_META_CLIENT_ID');
        }
        for (const s of ['jira', 'confluence']) {
          expect(envOf(s)).toBe('MKULIMA_OAUTH_ATLASSIAN_CLIENT_ID');
        }
        expect(envOf('x-twitter')).toBe('MKULIMA_OAUTH_X_CLIENT_ID');
      });

      it('resolves well-known default API base URLs and flags account-specific providers', () => {
        const expected: Record<string, string> = {
          stripe: 'https://api.stripe.com/v1',
          paystack: 'https://api.paystack.co',
          telegram: 'https://api.telegram.org',
          render: 'https://api.render.com/v1',
          cloudflare: 'https://api.cloudflare.com/client/v4',
          twilio: 'https://api.twilio.com/2010-04-01',
          sendgrid: 'https://api.sendgrid.com/v3',
          vercel: 'https://api.vercel.com',
          trello: 'https://api.trello.com/1',
          supabase: 'https://api.supabase.com/v1',
          'google-sheets': 'https://sheets.googleapis.com/v4',
          outlook: 'https://graph.microsoft.com/v1.0',
          facebook: 'https://graph.facebook.com/v21.0',
        };
        for (const [slug, base] of Object.entries(expected)) {
          expect(getDefaultApiBaseUrl(slug)).toBe(base);
          expect(integrationRequiresBaseUrl(slug)).toBe(false);
        }
        for (const slug of [
          'shopify',
          'woocommerce',
          'mailchimp',
          'salesforce',
          'zapier-webhooks',
          'custom-api',
          'mcp-server',
        ]) {
          expect(integrationRequiresBaseUrl(slug)).toBe(true);
          expect(getDefaultApiBaseUrl(slug)).toBeUndefined();
        }
        // Every built-in provider is either defaulted or explicitly asks for a URL
        for (const r of readSeedRows()) {
          expect(
            Boolean(getDefaultApiBaseUrl(r.slug)) ||
              integrationRequiresBaseUrl(r.slug),
          ).toBe(true);
        }
      });

      it('lists the expanded catalog with endpoint metadata and OAuth availability', async () => {
        seedExpandedCatalog();
        const svc = new MkulimaIntegrationService(
          mockPrisma as PrismaService,
          createConfig({
            MKULIMA_OAUTH_MICROSOFT_CLIENT_ID: 'ms-id',
            MKULIMA_OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-secret',
          }),
          encryption,
        );
        const catalog = await svc.listIntegrations();
        expect(catalog.integrations).toHaveLength(53);
        const outlook = catalog.integrations.find((i) => i.slug === 'outlook');
        expect(outlook?.oauth_configured).toBe(true);
        expect(outlook?.default_api_base_url).toBe(
          'https://graph.microsoft.com/v1.0',
        );
        const teams = catalog.integrations.find(
          (i) => i.slug === 'microsoft-teams',
        );
        expect(teams?.oauth_configured).toBe(true);
        const stripe = catalog.integrations.find((i) => i.slug === 'stripe');
        expect(stripe?.oauth_configured).toBe(false);
        expect(stripe?.supports_api_key).toBe(true);
        const woo = catalog.integrations.find((i) => i.slug === 'woocommerce');
        expect(woo?.auth_type).toBe('api_key');
        expect(woo?.requires_base_url).toBe(true);
        expect(woo?.base_url_hint).toContain('wp-json/wc/v3');
        const render = catalog.integrations.find((i) => i.slug === 'render');
        expect(render?.default_api_base_url).toBe('https://api.render.com/v1');
        expect(render?.requires_base_url).toBe(false);
      });

      it('connects API-key providers without a base URL using the well-known default and encrypts the key', async () => {
        seedExpandedCatalog();
        const svc = new MkulimaIntegrationService(
          mockPrisma as PrismaService,
          createConfig(),
          encryption,
        );
        const cases: Array<[string, string]> = [
          ['stripe', 'https://api.stripe.com/v1'],
          ['paystack', 'https://api.paystack.co'],
          ['telegram', 'https://api.telegram.org'],
          ['render', 'https://api.render.com/v1'],
          ['cloudflare', 'https://api.cloudflare.com/client/v4'],
          ['twilio', 'https://api.twilio.com/2010-04-01'],
          ['sendgrid', 'https://api.sendgrid.com/v3'],
        ];
        for (const [slug, base] of cases) {
          const res = await svc.connectIntegration(USER_A, slug, {
            api_key: `secret_${slug}_key_123456`,
          });
          expect(res.connection.status).toBe('connected');
          expect(res.connection.base_url).toBe(base);
          expect(JSON.stringify(res)).not.toContain(
            `secret_${slug}_key_123456`,
          );
          const stored = tokensMap.get(res.connection.id);
          expect(encryption.decrypt(stored.encrypted_api_key)).toBe(
            `secret_${slug}_key_123456`,
          );
        }

        // OAuth providers also accept a personal access token and get their default base
        const gh = await svc.connectIntegration(USER_A, 'gitlab', {
          access_token: 'glpat_personal_token_123',
        });
        expect(gh.connection.base_url).toBe('https://gitlab.com/api/v4');
      });

      it('lets users override the base URL and requires one for store/account-specific providers', async () => {
        seedExpandedCatalog();
        const svc = new MkulimaIntegrationService(
          mockPrisma as PrismaService,
          createConfig(),
          encryption,
        );
        const custom = await svc.connectIntegration(USER_A, 'gitlab', {
          api_key: 'glpat_self_hosted_token',
          base_url: 'https://gitlab.example.org/api/v4/',
        });
        expect(custom.connection.base_url).toBe(
          'https://gitlab.example.org/api/v4',
        );

        await expect(
          svc.connectIntegration(USER_A, 'woocommerce', {
            api_key: 'ck_consumer_key:cs_secret',
          }),
        ).rejects.toThrow(BadRequestException);
        const woo = await svc.connectIntegration(USER_A, 'woocommerce', {
          api_key: 'ck_consumer_key:cs_secret',
          base_url: 'https://shop.example.co.ke/wp-json/wc/v3',
        });
        expect(woo.connection.base_url).toBe(
          'https://shop.example.co.ke/wp-json/wc/v3',
        );
        await expect(
          svc.connectIntegration(USER_A, 'zapier-webhooks', {
            api_key: 'hook_secret_value',
            base_url: 'https://192.168.0.5/hook',
          }),
        ).rejects.toThrow(BadRequestException);

        // API-key providers must include a credential
        await expect(
          svc.connectIntegration(USER_A, 'render', {}),
        ).rejects.toThrow(BadRequestException);
      });

      it('starts OAuth for a newly added provider when its client credentials are configured', async () => {
        seedExpandedCatalog();
        const svc = new MkulimaIntegrationService(
          mockPrisma as PrismaService,
          createConfig({
            MKULIMA_OAUTH_MICROSOFT_CLIENT_ID: 'ms-client',
            MKULIMA_OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-secret',
          }),
          encryption,
        );
        const res = await svc.connectIntegration(USER_A, 'onedrive', {});
        expect(res.connection.status).toBe('pending_oauth');
        expect(res.oauth_url).toContain(
          'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?',
        );
        expect(res.oauth_url).toContain('client_id=ms-client');
        const stored = Array.from(connectionsMap.values()).find(
          (c) => c.id === res.connection.id,
        );
        expect(stored.base_url).toBe('https://graph.microsoft.com/v1.0');

        // Unconfigured OAuth provider returns a clear API-key fallback error
        await expect(
          svc.connectIntegration(USER_A, 'dropbox', {}),
        ).rejects.toThrow(BadRequestException);
      });
    });
  });
});
