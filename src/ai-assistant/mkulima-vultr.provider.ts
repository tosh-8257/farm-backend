import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const VULTR_UNCONFIGURED_MESSAGE =
  'Vultr virtual computer hosting is not configured yet — set VULTR_API_KEY in Render.';

const SAFE_VULTR_ID_RE = /^[a-zA-Z0-9-]{4,80}$/;

export interface VultrInstanceInfo {
  id: string;
  label: string;
  region: string;
  plan: string;
  main_ip: string;
  vcpu_count: number;
  ram: number;
  disk: number;
  status: string;
  power_status: string;
  server_status: string;
}

export interface VultrBlockStorageInfo {
  id: string;
  label: string;
  region: string;
  size_gb: number;
  status: string;
  attached_to_instance: string | null;
}

/**
 * Real Vultr API v2 client for Mkulima AI Persistent Virtual Computers.
 * Provisions isolated Linux desktop VMs (XFCE + noVNC/websockify + Chromium +
 * terminal + code editor) with dedicated persistent Vultr Block Storage volumes.
 * Never simulates a running VM when VULTR_API_KEY is unset and never exposes keys.
 */
@Injectable()
export class MkulimaVultrProvider {
  private readonly logger = new Logger(MkulimaVultrProvider.name);

  constructor(private readonly config: ConfigService) {}

  private apiKey(): string {
    return (this.config.get<string>('VULTR_API_KEY') || '').trim();
  }

  private baseUrl(): string {
    const raw = (
      this.config.get<string>('VULTR_API_BASE_URL') ||
      'https://api.vultr.com/v2'
    ).trim();
    return raw.replace(/\/+$/, '');
  }

  isConfigured(): boolean {
    return this.apiKey().length > 0;
  }

  getDefaults() {
    const region = (this.config.get<string>('VULTR_REGION') || 'jnb').trim();
    const plan = (this.config.get<string>('VULTR_PLAN') || 'vc2-2c-4gb').trim();
    const osId = Number(this.config.get<string>('VULTR_OS_ID') || '2284');
    const snapshotId = (
      this.config.get<string>('VULTR_SNAPSHOT_ID') || ''
    ).trim();
    const blockStorageGb = Math.max(
      10,
      Math.min(
        500,
        Number(this.config.get<string>('VULTR_BLOCK_STORAGE_GB') || '20'),
      ),
    );
    const viewerPort = Number(
      this.config.get<string>('VULTR_VIEWER_PORT') || '6080',
    );
    return {
      region,
      plan,
      osId: Number.isFinite(osId) && osId > 0 ? osId : 2284,
      snapshotId: snapshotId || null,
      blockStorageGb: Number.isFinite(blockStorageGb) ? blockStorageGb : 20,
      viewerPort: Number.isFinite(viewerPort) ? viewerPort : 6080,
    };
  }

  private assertConfigured(): string {
    const key = this.apiKey();
    if (!key) {
      throw new ServiceUnavailableException(VULTR_UNCONFIGURED_MESSAGE);
    }
    return key;
  }

  private assertSafeId(id: string, label: string): string {
    const trimmed = String(id || '').trim();
    if (!SAFE_VULTR_ID_RE.test(trimmed)) {
      throw new BadRequestException(`Invalid Vultr ${label}`);
    }
    return trimmed;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const key = this.assertConfigured();
    const url = `${this.baseUrl()}${path}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25000);
    try {
      const res = await fetch(url, {
        method,
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

      if (res.status === 204) {
        return {} as T;
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        this.logger.warn(
          `Vultr API ${method} ${path} failed: HTTP ${res.status} ${errText.slice(0, 200)}`,
        );
        if (res.status === 401 || res.status === 403) {
          throw new ServiceUnavailableException(
            'Vultr virtual computer authentication failed. Check VULTR_API_KEY in Render.',
          );
        }
        throw new BadGatewayException(
          `Vultr virtual computer provider returned HTTP ${res.status}.`,
        );
      }

      const text = await res.text();
      if (!text.trim()) return {} as T;
      return JSON.parse(text) as T;
    } catch (err) {
      if (
        err instanceof ServiceUnavailableException ||
        err instanceof BadGatewayException ||
        err instanceof BadRequestException
      ) {
        throw err;
      }
      this.logger.warn(
        `Vultr API ${method} ${path} network error: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ServiceUnavailableException(
        'Vultr virtual computer provider is currently unreachable.',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Build cloud-init bootstrap script (base64) that provisions an isolated
   * Linux desktop with XFCE4, noVNC/websockify, Chromium, code editor,
   * terminal, and persistent block storage mounted at /home/mkulima/workspace.
   */
  buildCloudInitUserData(userId: string): string {
    const safeUser = userId.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 36);
    const { viewerPort } = this.getDefaults();
    const script = [
      '#!/bin/bash',
      'set -euo pipefail',
      'export DEBIAN_FRONTEND=noninteractive',
      `# Mkulima AI Persistent Virtual Computer bootstrap for user ${safeUser}`,
      'id -u mkulima >/dev/null 2>&1 || useradd -m -s /bin/bash mkulima',
      'mkdir -p /home/mkulima/workspace',
      'chown -R mkulima:mkulima /home/mkulima',
      'apt-get update -y',
      'apt-get install -y xfce4 xfce4-terminal tigervnc-standalone-server novnc websockify chromium git curl python3 nodejs npm',
      '# Mount attached Vultr persistent block storage at /home/mkulima/workspace if present',
      'if [ -b /dev/vdb ]; then',
      '  blkid /dev/vdb || mkfs.ext4 -F /dev/vdb',
      '  grep -q "/home/mkulima/workspace" /etc/fstab || echo "/dev/vdb /home/mkulima/workspace ext4 defaults,nofail 0 2" >> /etc/fstab',
      '  mount -a || true',
      '  chown -R mkulima:mkulima /home/mkulima/workspace',
      'fi',
      `# Configure websockify/noVNC listener on port ${viewerPort}`,
      `nohup websockify --web=/usr/share/novnc/ ${viewerPort} localhost:5901 >/var/log/mkulima-novnc.log 2>&1 &`,
    ].join('\n');
    return Buffer.from(script, 'utf8').toString('base64');
  }

  async createInstance(input: {
    userId: string;
    name: string;
    region?: string;
    plan?: string;
  }): Promise<VultrInstanceInfo> {
    const defaults = this.getDefaults();
    const safeUser = input.userId.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 36);
    const region = (input.region || defaults.region).trim();
    const plan = (input.plan || defaults.plan).trim();
    const label = `mkulima-user-${safeUser}`.slice(0, 64);

    const payload: Record<string, unknown> = {
      region,
      plan,
      label,
      hostname: label,
      tags: ['mkulima-ai', `mkulima-user-${safeUser}`],
      backups: 'disabled',
      enable_ipv6: false,
      user_data: this.buildCloudInitUserData(input.userId),
    };

    if (defaults.snapshotId) {
      payload.snapshot_id = defaults.snapshotId;
    } else {
      payload.os_id = defaults.osId;
    }

    const res = await this.request<{ instance?: VultrInstanceInfo }>(
      'POST',
      '/instances',
      payload,
    );
    if (!res.instance?.id) {
      throw new BadGatewayException(
        'Vultr did not return an instance record when provisioning.',
      );
    }
    return res.instance;
  }

  async createBlockStorage(input: {
    userId: string;
    region?: string;
    sizeGb?: number;
  }): Promise<VultrBlockStorageInfo> {
    const defaults = this.getDefaults();
    const safeUser = input.userId.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 24);
    const region = (input.region || defaults.region).trim();
    const sizeGb = Math.max(
      10,
      Math.min(500, Number(input.sizeGb ?? defaults.blockStorageGb)),
    );

    const res = await this.request<{ block?: VultrBlockStorageInfo }>(
      'POST',
      '/blocks',
      {
        region,
        size_gb: sizeGb,
        label: `mkulima-vol-${safeUser}`.slice(0, 32),
        block_type: 'high_perf',
      },
    );
    if (!res.block?.id) {
      throw new BadGatewayException(
        'Vultr did not return a persistent block storage volume record.',
      );
    }
    return res.block;
  }

  async attachBlockStorage(blockId: string, instanceId: string): Promise<void> {
    const safeBlock = this.assertSafeId(blockId, 'block_id');
    const safeInst = this.assertSafeId(instanceId, 'instance_id');
    await this.request('POST', `/blocks/${safeBlock}/attach`, {
      instance_id: safeInst,
      live: true,
    });
  }

  async getInstance(instanceId: string): Promise<VultrInstanceInfo> {
    const safeInst = this.assertSafeId(instanceId, 'instance_id');
    const res = await this.request<{ instance?: VultrInstanceInfo }>(
      'GET',
      `/instances/${safeInst}`,
    );
    if (!res.instance?.id) {
      throw new BadGatewayException(
        'Cloud desktop details are currently unavailable.',
      );
    }
    return res.instance;
  }

  async startInstance(instanceId: string): Promise<void> {
    const safeInst = this.assertSafeId(instanceId, 'instance_id');
    await this.request('POST', `/instances/${safeInst}/start`);
  }

  async haltInstance(instanceId: string): Promise<void> {
    const safeInst = this.assertSafeId(instanceId, 'instance_id');
    await this.request('POST', `/instances/${safeInst}/halt`);
  }

  async rebootInstance(instanceId: string): Promise<void> {
    const safeInst = this.assertSafeId(instanceId, 'instance_id');
    await this.request('POST', `/instances/${safeInst}/reboot`);
  }

  buildViewerUrl(ip: string | null, sessionToken: string): string | null {
    const proxyBase = (
      this.config.get<string>('MKULIMA_COMPUTER_VIEWER_BASE_URL') || ''
    ).trim();
    if (proxyBase) {
      const cleanBase = proxyBase.replace(/\/+$/, '');
      return `${cleanBase}/vnc.html?autoconnect=1&resize=remote&token=${encodeURIComponent(sessionToken)}`;
    }
    if (!ip || ip === '0.0.0.0') return null;
    const { viewerPort } = this.getDefaults();
    return `https://${ip}:${viewerPort}/vnc.html?autoconnect=1&resize=remote&token=${encodeURIComponent(sessionToken)}`;
  }
}
