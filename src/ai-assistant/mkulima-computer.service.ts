import { createHash, randomBytes } from 'crypto';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import {
  CUSTOMER_BILLING_DESCRIPTION,
  CustomerBillingItem,
  LOW_BALANCE_MESSAGE,
  MkulimaBillingService,
} from './mkulima-billing.service';
import { MkulimaVultrProvider } from './mkulima-vultr.provider';

export const VULTR_PROVIDER = 'vultr';
export const VULTR_RUNTIME_MODEL = 'vultr-computer-runtime';
export const VULTR_STORAGE_MODEL = 'vultr-computer-storage';

const DEFAULT_RUNTIME_USD_PER_MIN = 0.002;
const INITIAL_RESERVE_MINUTES = 15;
const EXTENSION_RESERVE_MINUTES = 15;
const WARNING_THRESHOLD_RATIO = 0.8;
const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000;
const MAX_FILE_PATH_LEN = 512;
const MAX_FILE_CONTENT_BYTES = 2 * 1024 * 1024; // 2 MB inline text sync cap

const farmToMinor = (farm: number): bigint =>
  BigInt(Math.max(0, Math.round(farm * 100)));
const minorToFarm = (minor: bigint | number | null | undefined): number =>
  Math.round(Number(minor ?? 0)) / 100;

export interface MkComputerRow {
  id: string;
  user_id: string;
  name: string;
  status: string;
  provider: string;
  provider_instance_id: string | null;
  provider_ip: string | null;
  region: string;
  plan: string;
  cpu_cores: number;
  ram_mb: number;
  storage_limit_gb: number;
  storage_used_mb: number;
  persistent_volume_id: string | null;
  control_mode: string;
  last_active_at: Date | null;
  suspended_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface MkComputerSessionRow {
  id: string;
  computer_id: string;
  user_id: string;
  status: string;
  control_mode: string;
  viewer_url: string | null;
  session_token_hash: string;
  reservation_id: string | null;
  allocated_limit_minor: bigint;
  settled_minor: bigint;
  started_at: Date;
  ended_at: Date | null;
  duration_seconds: number;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface MkComputerStorageRow {
  id: string;
  computer_id: string;
  user_id: string;
  volume_id: string | null;
  file_path: string;
  size_bytes: bigint;
  mime_type: string;
  sha256: string | null;
  content_text: string | null;
  preserved_on_suspend: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface MkComputerUsageRow {
  id: string;
  computer_id: string;
  session_id: string | null;
  user_id: string;
  runtime_seconds: number;
  cpu_seconds: number;
  storage_mb_hours: unknown;
  provider_cost_minor: bigint;
  service_fee_minor: bigint;
  customer_charge_minor: bigint;
  billing_record_id: string | null;
  created_at: Date;
}

export interface MkComputerAuditRow {
  id: string;
  computer_id: string;
  user_id: string;
  actor: string;
  action: string;
  details_json: unknown;
  created_at: Date;
}

@Injectable()
export class MkulimaComputerService {
  private readonly logger = new Logger(MkulimaComputerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: MkulimaBillingService,
    private readonly vultr: MkulimaVultrProvider,
  ) {}

  private db() {
    return this.prisma as unknown as {
      mk_computers: {
        findMany: (a: unknown) => Promise<MkComputerRow[]>;
        findFirst: (a: unknown) => Promise<MkComputerRow | null>;
        create: (a: unknown) => Promise<MkComputerRow>;
        update: (a: unknown) => Promise<MkComputerRow>;
      };
      mk_computer_sessions: {
        findMany: (a: unknown) => Promise<MkComputerSessionRow[]>;
        findFirst: (a: unknown) => Promise<MkComputerSessionRow | null>;
        create: (a: unknown) => Promise<MkComputerSessionRow>;
        update: (a: unknown) => Promise<MkComputerSessionRow>;
      };
      mk_computer_storage: {
        findMany: (a: unknown) => Promise<MkComputerStorageRow[]>;
        findFirst: (a: unknown) => Promise<MkComputerStorageRow | null>;
        upsert: (a: unknown) => Promise<MkComputerStorageRow>;
        delete: (a: unknown) => Promise<MkComputerStorageRow>;
        count: (a: unknown) => Promise<number>;
      };
      mk_computer_usage: {
        findMany: (a: unknown) => Promise<MkComputerUsageRow[]>;
        create: (a: unknown) => Promise<MkComputerUsageRow>;
      };
      mk_computer_audit_logs: {
        findMany: (a: unknown) => Promise<MkComputerAuditRow[]>;
        create: (a: unknown) => Promise<MkComputerAuditRow>;
      };
    };
  }

  private normalizeVirtualFilePath(raw: string): string {
    const cleaned = String(raw || '')
      .trim()
      .replace(/\\/g, '/');
    if (!cleaned || cleaned.length > MAX_FILE_PATH_LEN) {
      throw new BadRequestException('Invalid file path');
    }
    if (cleaned.includes('..') || cleaned.includes('\0')) {
      throw new BadRequestException('Path traversal is not permitted');
    }
    const normalized = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
    if (!/^\/[a-zA-Z0-9._/ -]+$/.test(normalized)) {
      throw new BadRequestException(
        'File path contains unsupported characters',
      );
    }
    return normalized;
  }

  private serializeComputer(row: MkComputerRow) {
    return {
      id: row.id,
      user_id: row.user_id,
      name: row.name,
      status: row.status,
      provider: row.provider,
      provider_instance_id: row.provider_instance_id,
      region: row.region,
      plan: row.plan,
      cpu_cores: row.cpu_cores,
      ram_mb: row.ram_mb,
      storage_limit_gb: row.storage_limit_gb,
      storage_used_mb: row.storage_used_mb,
      persistent_volume_id: row.persistent_volume_id,
      control_mode: row.control_mode,
      last_active_at: row.last_active_at,
      suspended_reason: row.suspended_reason,
      storage_preserved: true,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private serializeSession(row: MkComputerSessionRow) {
    return {
      id: row.id,
      computer_id: row.computer_id,
      user_id: row.user_id,
      status: row.status,
      control_mode: row.control_mode,
      viewer_url: row.viewer_url,
      allocated_limit_farm: minorToFarm(row.allocated_limit_minor),
      settled_farm: minorToFarm(row.settled_minor),
      billing_description: CUSTOMER_BILLING_DESCRIPTION,
      started_at: row.started_at,
      ended_at: row.ended_at,
      duration_seconds: row.duration_seconds,
      expires_at: row.expires_at,
    };
  }

  private serializeFile(row: MkComputerStorageRow) {
    return {
      id: row.id,
      computer_id: row.computer_id,
      volume_id: row.volume_id,
      file_path: row.file_path,
      size_bytes: Number(row.size_bytes),
      mime_type: row.mime_type,
      sha256: row.sha256,
      content_text: row.content_text,
      preserved_on_suspend: row.preserved_on_suspend,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private async logAudit(
    computerId: string,
    userId: string,
    actor: 'user' | 'ai_agent' | 'system' | 'admin',
    action: string,
    details?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.db().mk_computer_audit_logs.create({
        data: {
          computer_id: computerId,
          user_id: userId,
          actor,
          action,
          details_json: details ?? {},
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to write computer audit log (${action}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Strict user-to-user isolation guard. */
  private async findOwnedComputer(
    userId: string,
    computerId: string,
  ): Promise<MkComputerRow> {
    const row = await this.db().mk_computers.findFirst({
      where: { id: computerId, user_id: userId },
    });
    if (!row) {
      throw new NotFoundException('Virtual computer not found');
    }
    return row;
  }

  private async runtimeUnitPrice() {
    const pricing = await this.billing.resolveProviderUnitPrice(
      VULTR_PROVIDER,
      VULTR_RUNTIME_MODEL,
    );
    return {
      perMinuteUsd: pricing?.unitCostUsd ?? DEFAULT_RUNTIME_USD_PER_MIN,
      serviceFeeRate: pricing?.serviceFeeRate,
      source: pricing?.source ?? ('db_pricing' as const),
    };
  }

  private async reserveRuntime(
    userId: string,
    idempotencyKey?: string,
    minutes = INITIAL_RESERVE_MINUTES,
  ) {
    const unit = await this.runtimeUnitPrice();
    const initialCostUsd = unit.perMinuteUsd * Math.max(1, minutes);
    const quote = await this.billing.quote(initialCostUsd, unit.serviceFeeRate);
    const estimatedMaxChargeFarm = Math.max(
      this.billing.minBalance(),
      quote.charge_farm,
    );
    return this.billing.reserveForOperation({
      userId,
      idempotencyKey,
      provider: VULTR_PROVIDER,
      model: VULTR_RUNTIME_MODEL,
      estimatedMaxChargeFarm,
    });
  }

  private async settleSessionRuntime(
    session: MkComputerSessionRow,
    computer: MkComputerRow,
    durationSeconds: number,
    endStatus: 'ended' | 'paused_low_balance' | 'emergency_stopped',
  ): Promise<{
    session: MkComputerSessionRow;
    receipt: CustomerBillingItem | null;
  }> {
    const unit = await this.runtimeUnitPrice();
    const billedSeconds = Math.max(0, Math.floor(durationSeconds));
    let receipt: CustomerBillingItem | null = null;
    let settledMinor = session.settled_minor;

    if (session.reservation_id) {
      if (billedSeconds === 0) {
        await this.billing
          .releaseReservation(session.reservation_id, 'cancelled')
          .catch(() => undefined);
      } else {
        const billedMinutes = Math.max(1 / 60, billedSeconds / 60);
        const costUsd = unit.perMinuteUsd * billedMinutes;
        const settled = await this.billing.settleDirectCostReservation({
          reservationId: session.reservation_id,
          userId: session.user_id,
          provider: VULTR_PROVIDER,
          model: VULTR_RUNTIME_MODEL,
          costUsd,
          serviceFeeRate: unit.serviceFeeRate,
          costSource: unit.source,
          reconciliationDetails: {
            computer_id: computer.id,
            computer_session_id: session.id,
            duration_seconds: billedSeconds,
            end_status: endStatus,
          },
        });
        receipt = settled.customer_receipt;
        settledMinor = farmToMinor(receipt.amount_farm);

        // Internal usage record (never exposed to customers)
        const quote = await this.billing.quote(costUsd, unit.serviceFeeRate);
        const providerCostFarm = quote.cost_farm;
        const serviceFeeFarm = Math.max(
          0,
          quote.margin_farm || receipt.amount_farm - providerCostFarm,
        );
        await this.db().mk_computer_usage.create({
          data: {
            computer_id: computer.id,
            session_id: session.id,
            user_id: session.user_id,
            runtime_seconds: billedSeconds,
            cpu_seconds: billedSeconds * Math.max(1, computer.cpu_cores),
            storage_mb_hours: (
              (computer.storage_used_mb * billedSeconds) /
              3600
            ).toFixed(4),
            provider_cost_minor: farmToMinor(providerCostFarm),
            service_fee_minor: farmToMinor(serviceFeeFarm),
            customer_charge_minor: settledMinor,
            billing_record_id: receipt.id || null,
          },
        });
      }
    }

    const updated = await this.db().mk_computer_sessions.update({
      where: { id: session.id },
      data: {
        status: endStatus,
        ended_at: new Date(),
        duration_seconds: billedSeconds,
        settled_minor: settledMinor,
      },
    });

    return { session: updated, receipt };
  }

  // ── 1. Provision & Status ──────────────────────────────────────────────────

  async listComputers(userId: string) {
    const rows = await this.db().mk_computers.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
    });
    return {
      provider: VULTR_PROVIDER,
      provider_configured: this.vultr.isConfigured(),
      defaults: this.vultr.getDefaults(),
      computers: rows.map((r) => this.serializeComputer(r)),
    };
  }

  async provisionComputer(
    userId: string,
    input: {
      name?: string;
      region?: string;
      plan?: string;
      storage_limit_gb?: number;
      idempotency_key?: string;
    },
  ) {
    const name = (input.name || 'Mkulima Linux Desktop').trim().slice(0, 120);
    if (!name) throw new BadRequestException('Computer name is required');

    // Mandatory prepaid FARM Wallet reservation BEFORE calling Vultr
    const reservation = await this.reserveRuntime(
      userId,
      input.idempotency_key,
      INITIAL_RESERVE_MINUTES,
    );

    const defaults = this.vultr.getDefaults();
    const region = (input.region || defaults.region).trim();
    const plan = (input.plan || defaults.plan).trim();
    const storageGb = Math.max(
      10,
      Math.min(500, Number(input.storage_limit_gb ?? defaults.blockStorageGb)),
    );

    try {
      const instance = await this.vultr.createInstance({
        userId,
        name,
        region,
        plan,
      });

      let volumeId: string | null = null;
      try {
        const block = await this.vultr.createBlockStorage({
          userId,
          region,
          sizeGb: storageGb,
        });
        volumeId = block.id;
        await this.vultr
          .attachBlockStorage(block.id, instance.id)
          .catch((attachErr) => {
            this.logger.warn(
              `Deferred Vultr block attach for ${instance.id}: ${attachErr instanceof Error ? attachErr.message : String(attachErr)}`,
            );
          });
      } catch (volErr) {
        this.logger.warn(
          `Vultr persistent block storage creation deferred: ${volErr instanceof Error ? volErr.message : String(volErr)}`,
        );
      }

      const computer = await this.db().mk_computers.create({
        data: {
          user_id: userId,
          name,
          status:
            instance.power_status === 'running' ? 'running' : 'provisioning',
          provider: VULTR_PROVIDER,
          provider_instance_id: instance.id,
          provider_ip:
            instance.main_ip && instance.main_ip !== '0.0.0.0'
              ? instance.main_ip
              : null,
          region: instance.region || region,
          plan: instance.plan || plan,
          cpu_cores: instance.vcpu_count || 2,
          ram_mb: instance.ram || 4096,
          storage_limit_gb: storageGb,
          storage_used_mb: 0,
          persistent_volume_id: volumeId,
          control_mode: 'manual',
          last_active_at: new Date(),
          suspended_reason: null,
        },
      });

      const rawToken = randomBytes(24).toString('hex');
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const viewerUrl = this.vultr.buildViewerUrl(
        computer.provider_ip,
        rawToken,
      );

      const session = await this.db().mk_computer_sessions.create({
        data: {
          computer_id: computer.id,
          user_id: userId,
          status: 'active',
          control_mode: 'manual',
          viewer_url: viewerUrl,
          session_token_hash: tokenHash,
          reservation_id: reservation.reservation.id,
          allocated_limit_minor: farmToMinor(
            reservation.reservation.reserved_farm,
          ),
          settled_minor: BigInt(0),
          duration_seconds: 0,
          expires_at: new Date(Date.now() + DEFAULT_SESSION_TTL_MS),
        },
      });

      await this.logAudit(computer.id, userId, 'user', 'computer_provisioned', {
        provider: VULTR_PROVIDER,
        provider_instance_id: instance.id,
        persistent_volume_id: volumeId,
        region: computer.region,
        plan: computer.plan,
      });

      return {
        computer: this.serializeComputer(computer),
        session: this.serializeSession(session),
        billing_description: CUSTOMER_BILLING_DESCRIPTION,
      };
    } catch (err) {
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      if (err instanceof HttpException) throw err;
      throw err;
    }
  }

  async getStatus(userId: string, computerId: string) {
    let computer = await this.findOwnedComputer(userId, computerId);

    if (
      this.vultr.isConfigured() &&
      computer.provider_instance_id &&
      computer.status !== 'suspended'
    ) {
      try {
        const live = await this.vultr.getInstance(
          computer.provider_instance_id,
        );
        const mappedStatus =
          live.power_status === 'running'
            ? 'running'
            : live.status === 'pending'
              ? 'provisioning'
              : 'stopped';
        const ip =
          live.main_ip && live.main_ip !== '0.0.0.0'
            ? live.main_ip
            : computer.provider_ip;
        if (mappedStatus !== computer.status || ip !== computer.provider_ip) {
          computer = await this.db().mk_computers.update({
            where: { id: computer.id },
            data: {
              status: mappedStatus,
              provider_ip: ip,
              cpu_cores: live.vcpu_count || computer.cpu_cores,
              ram_mb: live.ram || computer.ram_mb,
            },
          });
        }
      } catch (err) {
        this.logger.debug(
          `Live Vultr poll skipped for ${computer.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const activeSession = await this.db().mk_computer_sessions.findFirst({
      where: { computer_id: computer.id, user_id: userId, status: 'active' },
      orderBy: { created_at: 'desc' },
    });
    const fileCount = await this.db().mk_computer_storage.count({
      where: { computer_id: computer.id, user_id: userId },
    });

    return {
      computer: this.serializeComputer(computer),
      active_session: activeSession
        ? this.serializeSession(activeSession)
        : null,
      persistent_file_count: fileCount,
      provider_configured: this.vultr.isConfigured(),
    };
  }

  // ── 2. Lifecycle: Start / Stop / Restart / Emergency Stop ──────────────────

  async startComputer(
    userId: string,
    computerId: string,
    input: { idempotency_key?: string } = {},
  ) {
    const computer = await this.findOwnedComputer(userId, computerId);

    // Mandatory prepaid FARM Wallet reservation BEFORE starting Vultr runtime
    const reservation = await this.reserveRuntime(
      userId,
      input.idempotency_key,
      INITIAL_RESERVE_MINUTES,
    );

    try {
      if (!computer.provider_instance_id) {
        throw new BadRequestException(
          'Virtual computer has no Vultr instance attached. Provision a computer first.',
        );
      }
      await this.vultr.startInstance(computer.provider_instance_id);

      const updated = await this.db().mk_computers.update({
        where: { id: computer.id },
        data: {
          status: 'running',
          suspended_reason: null,
          control_mode:
            computer.control_mode === 'paused'
              ? 'manual'
              : computer.control_mode,
          last_active_at: new Date(),
        },
      });

      const rawToken = randomBytes(24).toString('hex');
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const viewerUrl = this.vultr.buildViewerUrl(
        updated.provider_ip,
        rawToken,
      );

      const session = await this.db().mk_computer_sessions.create({
        data: {
          computer_id: updated.id,
          user_id: userId,
          status: 'active',
          control_mode:
            updated.control_mode === 'ai_control' ? 'ai_control' : 'manual',
          viewer_url: viewerUrl,
          session_token_hash: tokenHash,
          reservation_id: reservation.reservation.id,
          allocated_limit_minor: farmToMinor(
            reservation.reservation.reserved_farm,
          ),
          settled_minor: BigInt(0),
          duration_seconds: 0,
          expires_at: new Date(Date.now() + DEFAULT_SESSION_TTL_MS),
        },
      });

      await this.logAudit(updated.id, userId, 'user', 'computer_started', {
        session_id: session.id,
      });

      return {
        computer: this.serializeComputer(updated),
        session: this.serializeSession(session),
        billing_description: CUSTOMER_BILLING_DESCRIPTION,
      };
    } catch (err) {
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      if (err instanceof HttpException) throw err;
      throw err;
    }
  }

  async stopComputer(userId: string, computerId: string) {
    const computer = await this.findOwnedComputer(userId, computerId);

    if (this.vultr.isConfigured() && computer.provider_instance_id) {
      await this.vultr
        .haltInstance(computer.provider_instance_id)
        .catch((err) => {
          this.logger.warn(
            `Vultr halt warning for ${computer.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }

    const activeSessions = await this.db().mk_computer_sessions.findMany({
      where: { computer_id: computer.id, user_id: userId, status: 'active' },
    });

    let lastReceipt: CustomerBillingItem | null = null;
    for (const sess of activeSessions) {
      const elapsed = Math.max(
        sess.duration_seconds,
        Math.floor((Date.now() - new Date(sess.started_at).getTime()) / 1000),
      );
      const settled = await this.settleSessionRuntime(
        sess,
        computer,
        elapsed,
        'ended',
      );
      if (settled.receipt) lastReceipt = settled.receipt;
    }

    const updated = await this.db().mk_computers.update({
      where: { id: computer.id },
      data: {
        status: 'stopped',
        control_mode: 'manual',
        last_active_at: new Date(),
      },
    });

    await this.logAudit(updated.id, userId, 'user', 'computer_stopped', {
      storage_preserved: true,
    });

    return {
      computer: this.serializeComputer(updated),
      storage_preserved: true,
      billing: lastReceipt,
    };
  }

  async restartComputer(userId: string, computerId: string) {
    const computer = await this.findOwnedComputer(userId, computerId);
    if (!computer.provider_instance_id) {
      throw new BadRequestException(
        'Virtual computer has no Vultr instance attached.',
      );
    }
    await this.vultr.rebootInstance(computer.provider_instance_id);
    const updated = await this.db().mk_computers.update({
      where: { id: computer.id },
      data: {
        status: 'running',
        last_active_at: new Date(),
      },
    });
    await this.logAudit(updated.id, userId, 'user', 'computer_restarted', {});
    return { computer: this.serializeComputer(updated) };
  }

  /**
   * Emergency stop: immediately halts AI control and Vultr compute instance,
   * settles actual runtime (or releases unused reservation), preserves all
   * persistent block storage and files, and writes an immutable audit log.
   */
  async emergencyStop(userId: string, computerId: string) {
    const computer = await this.findOwnedComputer(userId, computerId);

    if (this.vultr.isConfigured() && computer.provider_instance_id) {
      await this.vultr
        .haltInstance(computer.provider_instance_id)
        .catch((err) => {
          this.logger.warn(
            `Emergency Vultr halt warning for ${computer.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }

    const activeSessions = await this.db().mk_computer_sessions.findMany({
      where: { computer_id: computer.id, user_id: userId, status: 'active' },
    });

    let lastReceipt: CustomerBillingItem | null = null;
    for (const sess of activeSessions) {
      const elapsed = Math.max(
        sess.duration_seconds,
        Math.floor((Date.now() - new Date(sess.started_at).getTime()) / 1000),
      );
      const settled = await this.settleSessionRuntime(
        sess,
        computer,
        elapsed,
        'emergency_stopped',
      );
      if (settled.receipt) lastReceipt = settled.receipt;
    }

    const updated = await this.db().mk_computers.update({
      where: { id: computer.id },
      data: {
        status: 'stopped',
        control_mode: 'paused',
        suspended_reason: 'emergency_stop',
        last_active_at: new Date(),
      },
    });

    await this.logAudit(updated.id, userId, 'user', 'emergency_stop', {
      ai_control_halted: true,
      storage_preserved: true,
      sessions_terminated: activeSessions.length,
    });

    return {
      computer: this.serializeComputer(updated),
      emergency_stopped: true,
      storage_preserved: true,
      billing: lastReceipt,
    };
  }

  // ── 3. Remote Desktop Session, Heartbeat & Control Mode ────────────────────

  async createSession(
    userId: string,
    computerId: string,
    input: {
      control_mode?: 'manual' | 'ai_control';
      idempotency_key?: string;
    } = {},
  ) {
    const computer = await this.findOwnedComputer(userId, computerId);

    // Mandatory prepaid authorization BEFORE opening a billable desktop session
    const reservation = await this.reserveRuntime(
      userId,
      input.idempotency_key,
      INITIAL_RESERVE_MINUTES,
    );

    const mode = input.control_mode === 'ai_control' ? 'ai_control' : 'manual';
    const rawToken = randomBytes(24).toString('hex');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const viewerUrl = this.vultr.buildViewerUrl(computer.provider_ip, rawToken);

    try {
      const session = await this.db().mk_computer_sessions.create({
        data: {
          computer_id: computer.id,
          user_id: userId,
          status: 'active',
          control_mode: mode,
          viewer_url: viewerUrl,
          session_token_hash: tokenHash,
          reservation_id: reservation.reservation.id,
          allocated_limit_minor: farmToMinor(
            reservation.reservation.reserved_farm,
          ),
          settled_minor: BigInt(0),
          duration_seconds: 0,
          expires_at: new Date(Date.now() + DEFAULT_SESSION_TTL_MS),
        },
      });

      await this.db().mk_computers.update({
        where: { id: computer.id },
        data: {
          control_mode: mode,
          last_active_at: new Date(),
        },
      });

      await this.logAudit(computer.id, userId, 'user', 'session_started', {
        session_id: session.id,
        control_mode: mode,
      });

      return {
        session: this.serializeSession(session),
        session_token: rawToken,
        viewer_url: viewerUrl,
        billing_description: CUSTOMER_BILLING_DESCRIPTION,
      };
    } catch (err) {
      await this.billing
        .releaseReservation(reservation.reservation.id, 'failed')
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Continuous prepaid runtime billing heartbeat.
   * Extends reservation before exhausting allocated funds; when funds are
   * exhausted, safely halts the Vultr instance, marks the computer suspended
   * (suspended_reason = 'insufficient_funds'), preserves persistent block
   * storage & files, settles actual runtime as "Mkulima Usage Fees", and
   * stops further billable compute consumption.
   */
  async heartbeat(
    userId: string,
    computerId: string,
    sessionId: string,
    input: { duration_seconds: number },
  ) {
    const computer = await this.findOwnedComputer(userId, computerId);
    const session = await this.db().mk_computer_sessions.findFirst({
      where: { id: sessionId, computer_id: computer.id, user_id: userId },
    });
    if (!session) {
      throw new NotFoundException('Computer session not found');
    }

    const durationSeconds = Math.max(
      session.duration_seconds,
      Math.floor(Number(input.duration_seconds ?? session.duration_seconds)),
    );
    if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
      throw new BadRequestException('Invalid duration_seconds');
    }

    if (session.status !== 'active') {
      return {
        session: this.serializeSession(session),
        computer: this.serializeComputer(computer),
        accrued_farm: minorToFarm(session.settled_minor),
        remaining_allocated_farm: 0,
        low_balance_warning: session.status === 'paused_low_balance',
        should_stop: true,
        suspended: computer.status === 'suspended',
        storage_preserved: true,
      };
    }

    const unit = await this.runtimeUnitPrice();
    const billedMinutes = Math.max(1 / 60, durationSeconds / 60);
    const costUsd = unit.perMinuteUsd * billedMinutes;
    const quote = await this.billing.quote(costUsd, unit.serviceFeeRate);
    const accruedFarm = quote.charge_farm;

    let allocatedFarm = minorToFarm(session.allocated_limit_minor);
    let lowBalanceWarning = false;
    let warningMessage: string | undefined;

    if (
      allocatedFarm > 0 &&
      accruedFarm >= allocatedFarm * WARNING_THRESHOLD_RATIO &&
      session.reservation_id
    ) {
      const extQuote = await this.billing.quote(
        unit.perMinuteUsd * EXTENSION_RESERVE_MINUTES,
        unit.serviceFeeRate,
      );
      const ext = await this.billing.extendReservation({
        reservationId: session.reservation_id,
        userId,
        additionalFarm: Math.max(
          this.billing.minBalance(),
          extQuote.charge_farm,
        ),
      });
      if (ext.extended) {
        allocatedFarm = ext.reserved_farm;
      } else {
        lowBalanceWarning = true;
        warningMessage = ext.reason || LOW_BALANCE_MESSAGE;
      }
    }

    // Hard stop: prepaid funds exhausted -> safely halt Vultr VM & preserve persistent storage
    if (allocatedFarm > 0 && accruedFarm >= allocatedFarm) {
      if (this.vultr.isConfigured() && computer.provider_instance_id) {
        await this.vultr
          .haltInstance(computer.provider_instance_id)
          .catch((err) => {
            this.logger.warn(
              `Vultr low-balance halt warning for ${computer.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      }

      const settled = await this.settleSessionRuntime(
        session,
        computer,
        durationSeconds,
        'paused_low_balance',
      );

      const suspendedComputer = await this.db().mk_computers.update({
        where: { id: computer.id },
        data: {
          status: 'suspended',
          suspended_reason: 'insufficient_funds',
          control_mode: 'paused',
          last_active_at: new Date(),
        },
      });

      await this.logAudit(
        computer.id,
        userId,
        'system',
        'suspended_insufficient_funds',
        {
          session_id: session.id,
          duration_seconds: durationSeconds,
          storage_preserved: true,
        },
      );

      return {
        session: this.serializeSession(settled.session),
        computer: this.serializeComputer(suspendedComputer),
        accrued_farm: settled.receipt?.amount_farm ?? accruedFarm,
        remaining_allocated_farm: 0,
        low_balance_warning: true,
        warning_message: LOW_BALANCE_MESSAGE,
        should_stop: true,
        suspended: true,
        storage_preserved: true,
        billing: settled.receipt,
      };
    }

    const updatedSession = await this.db().mk_computer_sessions.update({
      where: { id: session.id },
      data: {
        duration_seconds: durationSeconds,
        allocated_limit_minor: farmToMinor(allocatedFarm),
      },
    });

    await this.db().mk_computers.update({
      where: { id: computer.id },
      data: { last_active_at: new Date() },
    });

    return {
      session: this.serializeSession(updatedSession),
      computer: this.serializeComputer(computer),
      accrued_farm: accruedFarm,
      remaining_allocated_farm: Math.max(0, allocatedFarm - accruedFarm),
      low_balance_warning: lowBalanceWarning,
      warning_message: warningMessage,
      should_stop: false,
      suspended: false,
      storage_preserved: true,
    };
  }

  async endSession(
    userId: string,
    computerId: string,
    sessionId: string,
    input: { duration_seconds?: number } = {},
  ) {
    const computer = await this.findOwnedComputer(userId, computerId);
    const session = await this.db().mk_computer_sessions.findFirst({
      where: { id: sessionId, computer_id: computer.id, user_id: userId },
    });
    if (!session) {
      throw new NotFoundException('Computer session not found');
    }

    if (session.status !== 'active') {
      return {
        session: this.serializeSession(session),
        billing: null,
      };
    }

    const durationSeconds = Math.max(
      session.duration_seconds,
      Math.floor(
        Number(
          input.duration_seconds ??
            Math.floor(
              (Date.now() - new Date(session.started_at).getTime()) / 1000,
            ),
        ),
      ),
    );

    const settled = await this.settleSessionRuntime(
      session,
      computer,
      durationSeconds,
      'ended',
    );

    await this.logAudit(computer.id, userId, 'user', 'session_ended', {
      session_id: session.id,
      duration_seconds: durationSeconds,
    });

    return {
      session: this.serializeSession(settled.session),
      billing: settled.receipt,
    };
  }

  async setControlMode(userId: string, computerId: string, mode: string) {
    const computer = await this.findOwnedComputer(userId, computerId);
    if (mode !== 'manual' && mode !== 'ai_control') {
      throw new BadRequestException(
        'control_mode must be "manual" or "ai_control"',
      );
    }

    const updated = await this.db().mk_computers.update({
      where: { id: computer.id },
      data: {
        control_mode: mode,
        last_active_at: new Date(),
      },
    });

    const activeSession = await this.db().mk_computer_sessions.findFirst({
      where: { computer_id: computer.id, user_id: userId, status: 'active' },
      orderBy: { created_at: 'desc' },
    });
    if (activeSession) {
      await this.db().mk_computer_sessions.update({
        where: { id: activeSession.id },
        data: { control_mode: mode },
      });
    }

    await this.logAudit(
      computer.id,
      userId,
      'user',
      mode === 'manual' ? 'manual_takeover' : 'ai_control_enabled',
      { previous_mode: computer.control_mode, new_mode: mode },
    );

    return {
      computer: this.serializeComputer(updated),
      control_mode: mode,
      ai_paused: mode === 'manual',
    };
  }

  // ── 4. Persistent Storage & File Manager ───────────────────────────────────

  async listFiles(userId: string, computerId: string) {
    const computer = await this.findOwnedComputer(userId, computerId);
    const rows = await this.db().mk_computer_storage.findMany({
      where: { computer_id: computer.id, user_id: userId },
      orderBy: { file_path: 'asc' },
    });
    return {
      computer_id: computer.id,
      computer_status: computer.status,
      volume_id: computer.persistent_volume_id,
      storage_limit_gb: computer.storage_limit_gb,
      storage_used_mb: computer.storage_used_mb,
      preserved_on_suspend: true,
      files: rows.map((r) => this.serializeFile(r)),
    };
  }

  async upsertFile(
    userId: string,
    computerId: string,
    input: {
      file_path: string;
      content_text?: string;
      mime_type?: string;
      size_bytes?: number;
    },
  ) {
    const computer = await this.findOwnedComputer(userId, computerId);
    const filePath = this.normalizeVirtualFilePath(input.file_path);
    const contentText =
      typeof input.content_text === 'string' ? input.content_text : null;
    const contentBytes =
      contentText !== null
        ? Buffer.byteLength(contentText, 'utf8')
        : Math.max(0, Math.floor(Number(input.size_bytes ?? 0)));

    if (contentBytes > MAX_FILE_CONTENT_BYTES) {
      throw new BadRequestException('Inline file content exceeds 2 MB limit.');
    }

    const limitBytes = computer.storage_limit_gb * 1024 * 1024 * 1024;
    const currentUsedBytes = computer.storage_used_mb * 1024 * 1024;
    if (currentUsedBytes + contentBytes > limitBytes) {
      throw new ForbiddenException(
        'Virtual computer persistent storage limit exceeded.',
      );
    }

    const sha256 =
      contentText !== null
        ? createHash('sha256').update(contentText, 'utf8').digest('hex')
        : null;
    const mimeType = (input.mime_type || 'text/plain').trim().slice(0, 120);

    const row = await this.db().mk_computer_storage.upsert({
      where: {
        computer_id_file_path: {
          computer_id: computer.id,
          file_path: filePath,
        },
      },
      create: {
        computer_id: computer.id,
        user_id: userId,
        volume_id: computer.persistent_volume_id,
        file_path: filePath,
        size_bytes: BigInt(contentBytes),
        mime_type: mimeType,
        sha256,
        content_text: contentText,
        preserved_on_suspend: true,
      },
      update: {
        size_bytes: BigInt(contentBytes),
        mime_type: mimeType,
        sha256,
        content_text: contentText,
        preserved_on_suspend: true,
      },
    });

    const allFiles = await this.db().mk_computer_storage.findMany({
      where: { computer_id: computer.id, user_id: userId },
    });
    const totalBytes = allFiles.reduce(
      (sum, f) => sum + Number(f.size_bytes),
      0,
    );
    const usedMb = Math.ceil(totalBytes / (1024 * 1024));
    await this.db().mk_computers.update({
      where: { id: computer.id },
      data: { storage_used_mb: usedMb },
    });

    await this.logAudit(computer.id, userId, 'user', 'file_saved', {
      file_path: filePath,
      size_bytes: contentBytes,
    });

    return {
      file: this.serializeFile(row),
      storage_used_mb: usedMb,
      storage_limit_gb: computer.storage_limit_gb,
    };
  }

  async deleteFile(userId: string, computerId: string, fileId: string) {
    const computer = await this.findOwnedComputer(userId, computerId);
    const file = await this.db().mk_computer_storage.findFirst({
      where: { id: fileId, computer_id: computer.id, user_id: userId },
    });
    if (!file) {
      throw new NotFoundException('File not found');
    }

    await this.db().mk_computer_storage.delete({ where: { id: file.id } });

    const remaining = await this.db().mk_computer_storage.findMany({
      where: { computer_id: computer.id, user_id: userId },
    });
    const totalBytes = remaining.reduce(
      (sum, f) => sum + Number(f.size_bytes),
      0,
    );
    const usedMb = Math.ceil(totalBytes / (1024 * 1024));
    await this.db().mk_computers.update({
      where: { id: computer.id },
      data: { storage_used_mb: usedMb },
    });

    await this.logAudit(computer.id, userId, 'user', 'file_deleted', {
      file_path: file.file_path,
    });

    return { deleted: true, file_id: file.id, storage_used_mb: usedMb };
  }

  // ── 5. Audit Logs & Admin Management ───────────────────────────────────────

  async listAuditLogs(userId: string, computerId: string) {
    const computer = await this.findOwnedComputer(userId, computerId);
    const logs = await this.db().mk_computer_audit_logs.findMany({
      where: { computer_id: computer.id, user_id: userId },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    return {
      computer_id: computer.id,
      logs: logs.map((l) => ({
        id: l.id,
        actor: l.actor,
        action: l.action,
        details: l.details_json,
        created_at: l.created_at,
      })),
    };
  }

  /**
   * Admin-only virtual computer management overview (Section 23).
   * Strictly guarded by RolesGuard(ADMIN, SUPER_ADMIN) at the controller layer.
   */
  async adminOverview() {
    const [computers, activeSessions, usageRows] = await Promise.all([
      this.db().mk_computers.findMany({ orderBy: { created_at: 'desc' } }),
      this.db().mk_computer_sessions.findMany({
        where: { status: 'active' },
      }),
      this.db().mk_computer_usage.findMany({
        orderBy: { created_at: 'desc' },
        take: 500,
      }),
    ]);

    const totalCpuCores = computers.reduce((s, c) => s + c.cpu_cores, 0);
    const totalRamMb = computers.reduce((s, c) => s + c.ram_mb, 0);
    const totalStorageLimitGb = computers.reduce(
      (s, c) => s + c.storage_limit_gb,
      0,
    );
    const totalStorageUsedMb = computers.reduce(
      (s, c) => s + c.storage_used_mb,
      0,
    );

    const totalProviderCostFarm = usageRows.reduce(
      (s, u) => s + minorToFarm(u.provider_cost_minor),
      0,
    );
    const totalServiceFeeFarm = usageRows.reduce(
      (s, u) => s + minorToFarm(u.service_fee_minor),
      0,
    );
    const totalCustomerChargeFarm = usageRows.reduce(
      (s, u) => s + minorToFarm(u.customer_charge_minor),
      0,
    );

    return {
      provider: VULTR_PROVIDER,
      provider_configured: this.vultr.isConfigured(),
      summary: {
        total_computers: computers.length,
        running_computers: computers.filter((c) => c.status === 'running')
          .length,
        suspended_computers: computers.filter((c) => c.status === 'suspended')
          .length,
        active_sessions: activeSessions.length,
        total_cpu_cores: totalCpuCores,
        total_ram_mb: totalRamMb,
        total_storage_limit_gb: totalStorageLimitGb,
        total_storage_used_mb: totalStorageUsedMb,
        internal_provider_cost_farm: Number(totalProviderCostFarm.toFixed(2)),
        internal_service_fee_farm: Number(totalServiceFeeFarm.toFixed(2)),
        customer_charge_farm: Number(totalCustomerChargeFarm.toFixed(2)),
      },
      computers: computers.map((c) => this.serializeComputer(c)),
    };
  }
}
