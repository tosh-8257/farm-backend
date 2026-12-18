import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FieldEncryption } from '../common/encryption/field-encryption';
import {
  APP_BUILDER_PLATFORM_NOTICE,
  MkulimaAppBuilderService,
  normalizeProjectPath,
} from './mkulima-app-builder.service';
import {
  MkulimaIntegrationService,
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
    const connectionsMap = new Map<string, any>();
    const tokensMap = new Map<string, any>();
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
  });
});
