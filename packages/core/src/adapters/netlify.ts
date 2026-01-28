import * as fs from 'node:fs';
import * as path from 'node:path';
import archiver from 'archiver';
import type { DeployAdapter } from './adapter.js';
import type {
  DeployCapabilities,
  DeployConfig,
  DeployResult,
  Project,
  LogEntry,
  DomainInfo,
  DeployStatus,
} from '../types/index.js';
import {
  DeployModuleError,
  DeployNotFoundError,
  ProjectNotFoundError,
  DeployAuthError,
} from '../types/index.js';

const NETLIFY_API = 'https://api.netlify.com/api/v1';

interface NetlifyConfig {
  /** Netlify API token */
  token: string;
  /** Team/account ID (optional) */
  teamId?: string;
}

interface NetlifySite {
  id: string;
  name: string;
  url: string;
  ssl_url: string;
  created_at: string;
  updated_at: string;
  custom_domain?: string;
  domain_aliases?: string[];
}

interface NetlifyDeploy {
  id: string;
  site_id: string;
  state: 'pending' | 'uploading' | 'uploaded' | 'preparing' | 'prepared' | 'processing' | 'building' | 'ready' | 'error' | 'new';
  deploy_url: string;
  deploy_ssl_url: string;
  url: string;
  ssl_url: string;
  created_at: string;
  updated_at: string;
  published_at?: string;
  error_message?: string;
  log_access_attributes?: {
    url: string;
  };
}

/**
 * Netlify deployment adapter
 * Deploys static sites via Netlify's API
 */
export class NetlifyAdapter implements DeployAdapter {
  readonly provider = 'netlify';
  private token: string;
  private teamId?: string;

  constructor(config: NetlifyConfig) {
    this.token = config.token;
    this.teamId = config.teamId;
  }

  getCapabilities(): DeployCapabilities {
    return {
      provider: 'netlify',
      version: 'v1',
      targets: {
        static: true,
        server: false, // Netlify Functions are serverless, not servers
        serverless: true,
        containers: false,
      },
      features: {
        envVars: true,
        customDomains: true,
        ssl: true,
        preview: true,
        rollback: true,
        logs: true,
        streaming: false, // Netlify doesn't have streaming logs API
        regions: ['us-east-1', 'eu-west-1', 'ap-southeast-1'],
      },
      limits: {
        freeTier: true,
        maxBuildMinutes: 300, // Free tier
        maxBandwidth: '100GB', // Free tier
        spinDown: false, // Static sites don't spin down
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Private helpers
  // ─────────────────────────────────────────────────────────────────

  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    const url = endpoint.startsWith('http') ? endpoint : `${NETLIFY_API}${endpoint}`;
    const response = await fetch(url, {
      ...options,
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });

    if (!response.ok) {
      const error = await response.text();
      if (response.status === 401) {
        throw new DeployAuthError('Invalid Netlify token', 'netlify');
      }
      if (response.status === 404) {
        throw new DeployModuleError(`Not found: ${endpoint}`, 'NOT_FOUND', 'netlify');
      }
      throw new DeployModuleError(
        `Netlify API error: ${response.status} - ${error}`,
        'API_ERROR',
        'netlify'
      );
    }

    // Handle empty responses
    const text = await response.text();
    if (!text) return {} as T;
    return JSON.parse(text);
  }

  private async uploadDeploy(
    siteId: string,
    deployPath: string
  ): Promise<NetlifyDeploy> {
    // Create a zip of the directory
    const zipBuffer = await this.createZip(deployPath);

    // Upload the zip
    const response = await fetch(`${NETLIFY_API}/sites/${siteId}/deploys`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Content-Type': 'application/zip',
      },
      body: zipBuffer,
    });

    if (!response.ok) {
      const error = await response.text();
      throw new DeployModuleError(
        `Deploy upload failed: ${response.status} - ${error}`,
        'UPLOAD_ERROR',
        'netlify'
      );
    }

    return response.json() as Promise<NetlifyDeploy>;
  }

  private createZip(dirPath: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const archive = archiver('zip', { zlib: { level: 9 } });

      archive.on('data', (chunk: Buffer) => chunks.push(chunk));
      archive.on('end', () => resolve(Buffer.concat(chunks)));
      archive.on('error', reject);

      // Add directory contents
      archive.directory(dirPath, false);
      archive.finalize();
    });
  }

  private mapDeployStatus(state: NetlifyDeploy['state']): DeployStatus {
    switch (state) {
      case 'new':
      case 'pending':
        return 'pending';
      case 'uploading':
      case 'uploaded':
      case 'preparing':
      case 'prepared':
      case 'processing':
      case 'building':
        return 'building';
      case 'ready':
        return 'ready';
      case 'error':
        return 'failed';
      default:
        return 'pending';
    }
  }

  private mapDeploy(deploy: NetlifyDeploy): DeployResult {
    return {
      id: deploy.id,
      status: this.mapDeployStatus(deploy.state),
      url: deploy.ssl_url || deploy.url,
      previewUrl: deploy.deploy_ssl_url || deploy.deploy_url,
      error: deploy.error_message,
      createdAt: deploy.created_at,
      finishedAt: deploy.published_at || deploy.updated_at,
    };
  }

  private mapProject(site: NetlifySite): Project {
    const domains: string[] = [];
    if (site.custom_domain) domains.push(site.custom_domain);
    if (site.domain_aliases) domains.push(...site.domain_aliases);

    return {
      id: site.id,
      name: site.name,
      url: site.ssl_url || site.url,
      createdAt: site.created_at,
      updatedAt: site.updated_at,
      domains: domains.length > 0 ? domains : undefined,
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Core deployment
  // ─────────────────────────────────────────────────────────────────

  async deploy(config: DeployConfig): Promise<DeployResult> {
    if (config.source !== 'directory') {
      throw new DeployModuleError(
        'Netlify adapter only supports directory deploys',
        'UNSUPPORTED_SOURCE',
        'netlify'
      );
    }

    if (!config.path) {
      throw new DeployModuleError(
        'Deploy path is required for directory deploys',
        'MISSING_PATH',
        'netlify'
      );
    }

    const deployPath = config.outputDirectory
      ? path.join(config.path, config.outputDirectory)
      : config.path;

    // Check if path exists
    if (!fs.existsSync(deployPath)) {
      throw new DeployModuleError(
        `Deploy path does not exist: ${deployPath}`,
        'PATH_NOT_FOUND',
        'netlify'
      );
    }

    // Get or create site
    let site: NetlifySite;
    const existingSites = await this.request<NetlifySite[]>('/sites');
    const existing = existingSites.find(s => s.name === config.name);

    if (existing) {
      site = existing;
    } else {
      site = await this.request<NetlifySite>('/sites', {
        method: 'POST',
        body: JSON.stringify({
          name: config.name,
          account_slug: this.teamId,
        }),
      });
    }

    // Set env vars if provided
    if (config.envVars && Object.keys(config.envVars).length > 0) {
      await this.setEnvVars(site.id, config.envVars);
    }

    // Upload the deploy
    const deploy = await this.uploadDeploy(site.id, deployPath);

    // Wait for deploy to be ready before publishing to production
    if (config.production !== false) {
      // Poll until deploy is ready (or failed)
      let current = deploy;
      let attempts = 0;
      const maxAttempts = 60; // 2 minutes max
      
      while (current.state !== 'ready' && current.state !== 'error' && attempts < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        current = await this.request<NetlifyDeploy>(`/deploys/${deploy.id}`);
        attempts++;
      }

      if (current.state === 'error') {
        throw new DeployModuleError(
          `Deploy failed: ${current.error_message || 'Unknown error'}`,
          'DEPLOY_FAILED',
          'netlify'
        );
      }

      if (current.state !== 'ready') {
        throw new DeployModuleError(
          'Deploy timed out waiting for ready state',
          'DEPLOY_TIMEOUT',
          'netlify'
        );
      }

      // Now publish to production
      await this.request(`/sites/${site.id}/deploys/${deploy.id}/restore`, {
        method: 'POST',
      });
      
      return this.mapDeploy(current);
    }

    return this.mapDeploy(deploy);
  }

  async getDeployment(id: string): Promise<DeployResult | null> {
    try {
      const deploy = await this.request<NetlifyDeploy>(`/deploys/${id}`);
      return this.mapDeploy(deploy);
    } catch (error) {
      if (error instanceof DeployModuleError && error.code === 'NOT_FOUND') {
        return null;
      }
      throw error;
    }
  }

  async listDeployments(
    projectId: string,
    options?: { limit?: number; page?: number }
  ): Promise<DeployResult[]> {
    const limit = options?.limit || 20;
    const page = options?.page || 1;
    const deploys = await this.request<NetlifyDeploy[]>(
      `/sites/${projectId}/deploys?per_page=${limit}&page=${page}`
    );
    return deploys.map(d => this.mapDeploy(d));
  }

  async cancelDeployment(id: string): Promise<void> {
    await this.request(`/deploys/${id}/cancel`, { method: 'POST' });
  }

  // ─────────────────────────────────────────────────────────────────
  // Rollback
  // ─────────────────────────────────────────────────────────────────

  async rollback(deploymentId: string): Promise<DeployResult> {
    // Get the deploy to find the site
    const deploy = await this.request<NetlifyDeploy>(`/deploys/${deploymentId}`);
    
    // Restore (publish) the old deploy
    const restored = await this.request<NetlifyDeploy>(
      `/sites/${deploy.site_id}/deploys/${deploymentId}/restore`,
      { method: 'POST' }
    );

    return this.mapDeploy(restored);
  }

  // ─────────────────────────────────────────────────────────────────
  // Projects
  // ─────────────────────────────────────────────────────────────────

  async createProject(
    name: string,
    options?: { teamId?: string }
  ): Promise<Project> {
    const site = await this.request<NetlifySite>('/sites', {
      method: 'POST',
      body: JSON.stringify({
        name,
        account_slug: options?.teamId || this.teamId,
      }),
    });
    return this.mapProject(site);
  }

  async getProject(id: string): Promise<Project | null> {
    try {
      const site = await this.request<NetlifySite>(`/sites/${id}`);
      return this.mapProject(site);
    } catch (error) {
      if (error instanceof DeployModuleError && error.code === 'NOT_FOUND') {
        return null;
      }
      throw error;
    }
  }

  async listProjects(options?: { teamId?: string }): Promise<Project[]> {
    const endpoint = options?.teamId
      ? `/accounts/${options.teamId}/sites`
      : '/sites';
    const sites = await this.request<NetlifySite[]>(endpoint);
    return sites.map(s => this.mapProject(s));
  }

  async deleteProject(id: string): Promise<void> {
    await this.request(`/sites/${id}`, { method: 'DELETE' });
  }

  // ─────────────────────────────────────────────────────────────────
  // Environment variables
  // ─────────────────────────────────────────────────────────────────

  async setEnvVars(projectId: string, vars: Record<string, string>): Promise<void> {
    // Netlify uses build environment variables
    const envVars = Object.entries(vars).map(([key, value]) => ({
      key,
      values: [{ value, context: 'all' }],
    }));

    await this.request(`/accounts/${this.teamId || ''}/env?site_id=${projectId}`, {
      method: 'POST',
      body: JSON.stringify(envVars),
    });
  }

  async getEnvVars(projectId: string): Promise<Record<string, string>> {
    interface EnvVar {
      key: string;
      values: Array<{ value: string; context: string }>;
    }
    
    const envVars = await this.request<EnvVar[]>(
      `/accounts/${this.teamId || ''}/env?site_id=${projectId}`
    );
    
    const result: Record<string, string> = {};
    for (const env of envVars) {
      const allValue = env.values.find(v => v.context === 'all');
      if (allValue) {
        result[env.key] = allValue.value;
      }
    }
    return result;
  }

  async deleteEnvVars(projectId: string, keys: string[]): Promise<void> {
    for (const key of keys) {
      await this.request(
        `/accounts/${this.teamId || ''}/env/${key}?site_id=${projectId}`,
        { method: 'DELETE' }
      );
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Domains
  // ─────────────────────────────────────────────────────────────────

  async addDomain(projectId: string, domain: string): Promise<DomainInfo> {
    interface DomainResponse {
      hostname: string;
      verified: boolean;
      ssl_status?: string;
      dns_zone_id?: string;
      verification_record?: {
        type: string;
        hostname: string;
        value: string;
      };
    }

    const result = await this.request<DomainResponse>(
      `/sites/${projectId}/domain_aliases`,
      {
        method: 'POST',
        body: JSON.stringify({ domain }),
      }
    );

    return {
      domain: result.hostname,
      verified: result.verified,
      ssl: result.ssl_status === 'verified' ? 'active' : 'pending',
      dnsRecords: result.verification_record
        ? [{
            type: result.verification_record.type as 'CNAME',
            name: result.verification_record.hostname,
            value: result.verification_record.value,
          }]
        : undefined,
    };
  }

  async removeDomain(projectId: string, domain: string): Promise<void> {
    await this.request(`/sites/${projectId}/domain_aliases/${domain}`, {
      method: 'DELETE',
    });
  }

  async listDomains(projectId: string): Promise<DomainInfo[]> {
    const site = await this.request<NetlifySite>(`/sites/${projectId}`);
    const domains: DomainInfo[] = [];

    if (site.custom_domain) {
      domains.push({
        domain: site.custom_domain,
        verified: true,
        ssl: 'active',
      });
    }

    if (site.domain_aliases) {
      for (const alias of site.domain_aliases) {
        domains.push({
          domain: alias,
          verified: true,
          ssl: 'active',
        });
      }
    }

    return domains;
  }

  // ─────────────────────────────────────────────────────────────────
  // Logs
  // ─────────────────────────────────────────────────────────────────

  async getLogs(
    deploymentId: string,
    options?: { tail?: number; type?: 'build' | 'function' | 'all' }
  ): Promise<LogEntry[]> {
    // Netlify stores build logs directly in deploy object
    const deploy = await this.request<NetlifyDeploy>(`/deploys/${deploymentId}`);

    if (!deploy.log_access_attributes?.url) {
      return [];
    }

    // Fetch the actual logs from the log URL
    const response = await fetch(deploy.log_access_attributes.url);
    if (!response.ok) {
      return [];
    }

    const logText = await response.text();
    const lines = logText.split('\n').filter(Boolean);
    const tail = options?.tail || lines.length;

    return lines.slice(-tail).map(line => ({
      timestamp: new Date().toISOString(),
      level: line.toLowerCase().includes('error') ? 'error' as const : 'info' as const,
      message: line,
    }));
  }
}

/**
 * Create a Netlify adapter instance
 */
export function createNetlifyAdapter(config: NetlifyConfig): NetlifyAdapter {
  return new NetlifyAdapter(config);
}
