import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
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
  DeployAuthError,
} from '../types/index.js';

const VERCEL_API = 'https://api.vercel.com';

interface VercelConfig {
  /** Vercel API token */
  token: string;
  /** Team ID (optional, for team deployments) */
  teamId?: string;
}

interface VercelProject {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  targets?: {
    production?: {
      url?: string;
    };
  };
  link?: {
    type: string;
  };
  latestDeployments?: VercelDeployment[];
}

interface VercelDeployment {
  id: string;
  uid: string;
  name: string;
  url: string;
  state: 'QUEUED' | 'BUILDING' | 'INITIALIZING' | 'READY' | 'ERROR' | 'CANCELED';
  created: number;
  ready?: number;
  createdAt: number;
  buildingAt?: number;
  readyState?: string;
  meta?: Record<string, string>;
  target?: 'production' | 'staging' | null;
  aliasError?: { code: string; message: string } | null;
  aliasAssigned?: number | null;
  inspectorUrl?: string;
  creator?: { uid: string };
  errorMessage?: string;
}

interface VercelFile {
  file: string;
  sha: string;
  size: number;
}

interface VercelEnvVar {
  id: string;
  key: string;
  value: string;
  type: 'plain' | 'secret' | 'encrypted' | 'sensitive' | 'system';
  target: string[];
}

interface VercelDomain {
  name: string;
  verified: boolean;
  gitBranch?: string;
  redirect?: string;
  redirectStatusCode?: number;
}

interface VercelEvent {
  id: string;
  type: string;
  created: number;
  text?: string;
  payload?: {
    text?: string;
    statusCode?: number;
    deploymentId?: string;
  };
}

/**
 * Vercel deployment adapter
 * Deploys static sites and serverless functions via Vercel's API
 */
export class VercelAdapter implements DeployAdapter {
  readonly provider = 'vercel';
  private token: string;
  private teamId?: string;

  constructor(config: VercelConfig) {
    this.token = config.token;
    this.teamId = config.teamId;
  }

  getCapabilities(): DeployCapabilities {
    return {
      provider: 'vercel',
      version: 'v1',
      targets: {
        static: true,
        server: false,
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
        streaming: false,
        regions: [
          'iad1', 'sfo1', 'cdg1', 'hnd1', 'sin1', 'syd1',
          'bom1', 'cle1', 'cpt1', 'dub1', 'fra1', 'gru1',
          'hkg1', 'icn1', 'kix1', 'lhr1', 'pdx1',
        ],
      },
      limits: {
        freeTier: true,
        maxBuildMinutes: 45,
        maxBandwidth: '100GB',
        spinDown: false,
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Private helpers
  // ─────────────────────────────────────────────────────────────────

  private teamQuery(): string {
    return this.teamId ? `?teamId=${this.teamId}` : '';
  }

  private teamQueryAnd(): string {
    return this.teamId ? `&teamId=${this.teamId}` : '';
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    const url = endpoint.startsWith('http') ? endpoint : `${VERCEL_API}${endpoint}`;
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
      if (response.status === 401 || response.status === 403) {
        throw new DeployAuthError(`Invalid Vercel token: ${error}`, 'vercel');
      }
      if (response.status === 404) {
        throw new DeployModuleError(`Not found: ${endpoint}`, 'NOT_FOUND', 'vercel');
      }
      throw new DeployModuleError(
        `Vercel API error: ${response.status} - ${error}`,
        'API_ERROR',
        'vercel'
      );
    }

    const text = await response.text();
    if (!text) return {} as T;
    return JSON.parse(text);
  }

  private collectFiles(dirPath: string, basePath: string = ''): VercelFile[] {
    const files: VercelFile[] = [];
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      const relativePath = basePath ? `${basePath}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        files.push(...this.collectFiles(fullPath, relativePath));
      } else if (entry.isFile()) {
        const content = fs.readFileSync(fullPath);
        const sha = crypto.createHash('sha1').update(content).digest('hex');
        files.push({
          file: relativePath,
          sha,
          size: content.length,
        });
      }
    }

    return files;
  }

  private async uploadFile(filePath: string, sha: string): Promise<void> {
    const content = fs.readFileSync(filePath);
    const url = `${VERCEL_API}/v2/files${this.teamQuery()}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Content-Type': 'application/octet-stream',
        'x-vercel-digest': sha,
        'Content-Length': String(content.length),
      },
      body: content,
    });

    if (!response.ok && response.status !== 409) {
      // 409 = file already exists, which is fine
      const error = await response.text();
      throw new DeployModuleError(
        `File upload failed for ${filePath}: ${response.status} - ${error}`,
        'UPLOAD_ERROR',
        'vercel'
      );
    }
  }

  private async uploadFiles(dirPath: string, files: VercelFile[]): Promise<void> {
    // Upload files in parallel batches of 10
    const batchSize = 10;
    for (let i = 0; i < files.length; i += batchSize) {
      const batch = files.slice(i, i + batchSize);
      await Promise.all(
        batch.map(f => this.uploadFile(path.join(dirPath, f.file), f.sha))
      );
    }
  }

  private mapDeployStatus(state: VercelDeployment['state']): DeployStatus {
    switch (state) {
      case 'QUEUED':
        return 'pending';
      case 'BUILDING':
      case 'INITIALIZING':
        return 'building';
      case 'READY':
        return 'ready';
      case 'ERROR':
        return 'failed';
      case 'CANCELED':
        return 'cancelled';
      default:
        return 'pending';
    }
  }

  private mapDeploy(deploy: VercelDeployment): DeployResult {
    const url = deploy.url ? `https://${deploy.url}` : undefined;
    return {
      id: deploy.id || deploy.uid,
      status: this.mapDeployStatus(deploy.state),
      url: deploy.target === 'production' ? url : undefined,
      previewUrl: url,
      error: deploy.errorMessage,
      createdAt: new Date(deploy.created || deploy.createdAt).toISOString(),
      finishedAt: deploy.ready ? new Date(deploy.ready).toISOString() : undefined,
    };
  }

  private mapProject(project: VercelProject): Project {
    return {
      id: project.id,
      name: project.name,
      url: `https://${project.name}.vercel.app`,
      createdAt: new Date(project.createdAt).toISOString(),
      updatedAt: new Date(project.updatedAt).toISOString(),
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Core deployment
  // ─────────────────────────────────────────────────────────────────

  async deploy(config: DeployConfig): Promise<DeployResult> {
    if (config.source !== 'directory') {
      throw new DeployModuleError(
        'Vercel adapter only supports directory deploys',
        'UNSUPPORTED_SOURCE',
        'vercel'
      );
    }

    if (!config.path) {
      throw new DeployModuleError(
        'Deploy path is required for directory deploys',
        'MISSING_PATH',
        'vercel'
      );
    }

    const deployPath = config.outputDirectory
      ? path.join(config.path, config.outputDirectory)
      : config.path;

    if (!fs.existsSync(deployPath)) {
      throw new DeployModuleError(
        `Deploy path does not exist: ${deployPath}`,
        'PATH_NOT_FOUND',
        'vercel'
      );
    }

    // Ensure project exists
    let project: VercelProject | null = null;
    try {
      project = await this.request<VercelProject>(
        `/v9/projects/${encodeURIComponent(config.name)}${this.teamQuery()}`
      );
    } catch (error) {
      if (error instanceof DeployModuleError && error.code === 'NOT_FOUND') {
        project = await this.request<VercelProject>(
          `/v1/projects${this.teamQuery()}`,
          {
            method: 'POST',
            body: JSON.stringify({ name: config.name }),
          }
        );
      } else {
        throw error;
      }
    }

    // Set env vars if provided
    if (config.envVars && Object.keys(config.envVars).length > 0) {
      await this.setEnvVars(project!.id, config.envVars);
    }

    // Collect and upload files
    const files = this.collectFiles(deployPath);
    await this.uploadFiles(deployPath, files);

    // Create deployment
    const target = config.production !== false ? 'production' : 'preview';
    const deployment = await this.request<VercelDeployment>(
      `/v13/deployments${this.teamQuery()}`,
      {
        method: 'POST',
        body: JSON.stringify({
          name: config.name,
          files: files.map(f => ({
            file: f.file,
            sha: f.sha,
            size: f.size,
          })),
          target,
          projectSettings: {
            framework: null,
          },
        }),
      }
    );

    // Poll until ready or failed
    let current = deployment;
    let attempts = 0;
    const maxAttempts = 90; // 3 minutes

    while (
      current.state !== 'READY' &&
      current.state !== 'ERROR' &&
      current.state !== 'CANCELED' &&
      attempts < maxAttempts
    ) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      current = await this.request<VercelDeployment>(
        `/v13/deployments/${deployment.id || deployment.uid}${this.teamQuery()}`
      );
      attempts++;
    }

    if (current.state === 'ERROR') {
      throw new DeployModuleError(
        `Deploy failed: ${current.errorMessage || 'Unknown error'}`,
        'DEPLOY_FAILED',
        'vercel'
      );
    }

    if (current.state !== 'READY') {
      throw new DeployModuleError(
        'Deploy timed out waiting for ready state',
        'DEPLOY_TIMEOUT',
        'vercel'
      );
    }

    return this.mapDeploy(current);
  }

  async getDeployment(id: string): Promise<DeployResult | null> {
    try {
      const deploy = await this.request<VercelDeployment>(
        `/v13/deployments/${id}${this.teamQuery()}`
      );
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
    const response = await this.request<{ deployments: VercelDeployment[] }>(
      `/v6/deployments?projectId=${projectId}&limit=${limit}${this.teamQueryAnd()}`
    );
    return response.deployments.map(d => this.mapDeploy(d));
  }

  async cancelDeployment(id: string): Promise<void> {
    await this.request(
      `/v12/deployments/${id}/cancel${this.teamQuery()}`,
      { method: 'PATCH' }
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Rollback
  // ─────────────────────────────────────────────────────────────────

  async rollback(deploymentId: string): Promise<DeployResult> {
    // Get the deployment to find its project
    const deploy = await this.request<VercelDeployment>(
      `/v13/deployments/${deploymentId}${this.teamQuery()}`
    );

    // Promote the deployment to production by creating an alias
    // Use the project's production domain
    const projectName = deploy.name;
    const productionUrl = `${projectName}.vercel.app`;

    await this.request(
      `/v2/deployments/${deploymentId}/aliases${this.teamQuery()}`,
      {
        method: 'POST',
        body: JSON.stringify({ alias: productionUrl }),
      }
    );

    // Return updated deployment info
    const updated = await this.request<VercelDeployment>(
      `/v13/deployments/${deploymentId}${this.teamQuery()}`
    );
    return this.mapDeploy(updated);
  }

  // ─────────────────────────────────────────────────────────────────
  // Projects
  // ─────────────────────────────────────────────────────────────────

  async createProject(
    name: string,
    options?: { teamId?: string }
  ): Promise<Project> {
    const teamQuery = options?.teamId
      ? `?teamId=${options.teamId}`
      : this.teamQuery();

    const project = await this.request<VercelProject>(
      `/v1/projects${teamQuery}`,
      {
        method: 'POST',
        body: JSON.stringify({ name }),
      }
    );
    return this.mapProject(project);
  }

  async getProject(id: string): Promise<Project | null> {
    try {
      const project = await this.request<VercelProject>(
        `/v9/projects/${encodeURIComponent(id)}${this.teamQuery()}`
      );
      return this.mapProject(project);
    } catch (error) {
      if (error instanceof DeployModuleError && error.code === 'NOT_FOUND') {
        return null;
      }
      throw error;
    }
  }

  async listProjects(options?: { teamId?: string }): Promise<Project[]> {
    const teamQuery = options?.teamId
      ? `?teamId=${options.teamId}`
      : this.teamQuery();

    const response = await this.request<{ projects: VercelProject[] }>(
      `/v9/projects${teamQuery}`
    );
    return response.projects.map(p => this.mapProject(p));
  }

  async deleteProject(id: string): Promise<void> {
    await this.request(
      `/v9/projects/${encodeURIComponent(id)}${this.teamQuery()}`,
      { method: 'DELETE' }
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Environment variables
  // ─────────────────────────────────────────────────────────────────

  async setEnvVars(projectId: string, vars: Record<string, string>): Promise<void> {
    // First get existing env vars to avoid duplicates
    let existing: VercelEnvVar[] = [];
    try {
      const response = await this.request<{ envs: VercelEnvVar[] }>(
        `/v8/projects/${projectId}/env${this.teamQuery()}`
      );
      existing = response.envs || [];
    } catch {
      // Project may not have env vars yet
    }

    const existingKeys = new Map(existing.map(e => [e.key, e.id]));

    for (const [key, value] of Object.entries(vars)) {
      if (existingKeys.has(key)) {
        // Update existing
        await this.request(
          `/v10/projects/${projectId}/env/${existingKeys.get(key)}${this.teamQuery()}`,
          {
            method: 'PATCH',
            body: JSON.stringify({ value, target: ['production', 'preview', 'development'], type: 'plain' }),
          }
        );
      } else {
        // Create new
        await this.request(
          `/v10/projects/${projectId}/env${this.teamQuery()}`,
          {
            method: 'POST',
            body: JSON.stringify({
              key,
              value,
              target: ['production', 'preview', 'development'],
              type: 'plain',
            }),
          }
        );
      }
    }
  }

  async getEnvVars(projectId: string): Promise<Record<string, string>> {
    const response = await this.request<{ envs: VercelEnvVar[] }>(
      `/v8/projects/${projectId}/env${this.teamQuery()}`
    );

    const result: Record<string, string> = {};
    for (const env of response.envs || []) {
      result[env.key] = env.value;
    }
    return result;
  }

  async deleteEnvVars(projectId: string, keys: string[]): Promise<void> {
    // Get env var IDs first
    const response = await this.request<{ envs: VercelEnvVar[] }>(
      `/v8/projects/${projectId}/env${this.teamQuery()}`
    );

    const envMap = new Map((response.envs || []).map(e => [e.key, e.id]));

    for (const key of keys) {
      const envId = envMap.get(key);
      if (envId) {
        await this.request(
          `/v9/projects/${projectId}/env/${envId}${this.teamQuery()}`,
          { method: 'DELETE' }
        );
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Domains
  // ─────────────────────────────────────────────────────────────────

  async addDomain(projectId: string, domain: string): Promise<DomainInfo> {
    const result = await this.request<VercelDomain>(
      `/v9/projects/${projectId}/domains${this.teamQuery()}`,
      {
        method: 'POST',
        body: JSON.stringify({ name: domain }),
      }
    );

    return {
      domain: result.name,
      verified: result.verified,
      ssl: result.verified ? 'active' : 'pending',
      dnsRecords: !result.verified
        ? [{
            type: 'CNAME' as const,
            name: domain,
            value: 'cname.vercel-dns.com',
          }]
        : undefined,
    };
  }

  async removeDomain(projectId: string, domain: string): Promise<void> {
    await this.request(
      `/v9/projects/${projectId}/domains/${domain}${this.teamQuery()}`,
      { method: 'DELETE' }
    );
  }

  async getDomain(projectId: string, domain: string): Promise<DomainInfo | null> {
    try {
      const domains = await this.listDomains(projectId);
      return domains.find(d => d.domain === domain) || null;
    } catch {
      return null;
    }
  }

  async listDomains(projectId: string): Promise<DomainInfo[]> {
    const response = await this.request<{ domains: VercelDomain[] }>(
      `/v9/projects/${projectId}/domains${this.teamQuery()}`
    );

    return (response.domains || []).map(d => ({
      domain: d.name,
      verified: d.verified,
      ssl: d.verified ? 'active' as const : 'pending' as const,
    }));
  }

  // ─────────────────────────────────────────────────────────────────
  // Logs
  // ─────────────────────────────────────────────────────────────────

  async getLogs(
    deploymentId: string,
    options?: { tail?: number; type?: 'build' | 'function' | 'all' }
  ): Promise<LogEntry[]> {
    try {
      const events = await this.request<VercelEvent[]>(
        `/v2/deployments/${deploymentId}/events${this.teamQuery()}`
      );

      if (!Array.isArray(events)) return [];

      const logs: LogEntry[] = events
        .filter(e => e.text || e.payload?.text)
        .map(e => ({
          timestamp: new Date(e.created).toISOString(),
          level: (e.type === 'error' ? 'error' : 'info') as LogEntry['level'],
          message: e.text || e.payload?.text || '',
          source: e.type,
        }));

      const tail = options?.tail || logs.length;
      return logs.slice(-tail);
    } catch {
      return [];
    }
  }
}

/**
 * Create a Vercel adapter instance
 */
export function createVercelAdapter(config: VercelConfig): VercelAdapter {
  return new VercelAdapter(config);
}
