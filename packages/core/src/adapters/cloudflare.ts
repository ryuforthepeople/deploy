import type { DeployAdapter } from './adapter.js';
import type {
  DeployCapabilities,
  DeployConfig,
  DeployResult,
  Project,
  LogEntry,
  DomainInfo,
} from '../types/index.js';
import { DeployModuleError } from '../types/index.js';

interface CloudflareConfig {
  /** Cloudflare API token */
  token: string;
  /** Account ID */
  accountId: string;
}

/**
 * Cloudflare Pages deployment adapter (STUB)
 * 
 * Full implementation requires:
 * - Cloudflare Pages API or Wrangler CLI
 * - Direct upload support
 * - Workers integration
 * 
 * @see https://developers.cloudflare.com/pages/platform/api/
 */
export class CloudflareAdapter implements DeployAdapter {
  readonly provider = 'cloudflare';
  private token: string;
  private accountId: string;

  constructor(config: CloudflareConfig) {
    this.token = config.token;
    this.accountId = config.accountId;
  }

  getCapabilities(): DeployCapabilities {
    return {
      provider: 'cloudflare',
      version: 'v1',
      targets: {
        static: true, // Cloudflare Pages
        server: false,
        serverless: true, // Workers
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
        regions: ['global'], // Edge deployment
      },
      limits: {
        freeTier: true,
        maxBuildMinutes: 500, // Free tier
        maxBandwidth: 'unlimited', // No bandwidth limits!
        spinDown: false,
      },
    };
  }

  private notImplemented(): never {
    throw new DeployModuleError(
      'Cloudflare adapter not yet implemented. Use Netlify for now.',
      'NOT_IMPLEMENTED',
      'cloudflare'
    );
  }

  async deploy(_config: DeployConfig): Promise<DeployResult> {
    this.notImplemented();
  }

  async getDeployment(_id: string): Promise<DeployResult | null> {
    this.notImplemented();
  }

  async listDeployments(
    _projectId: string,
    _options?: { limit?: number; page?: number }
  ): Promise<DeployResult[]> {
    this.notImplemented();
  }

  async rollback(_deploymentId: string): Promise<DeployResult> {
    this.notImplemented();
  }

  async createProject(
    _name: string,
    _options?: { teamId?: string }
  ): Promise<Project> {
    this.notImplemented();
  }

  async getProject(_id: string): Promise<Project | null> {
    this.notImplemented();
  }

  async listProjects(_options?: { teamId?: string }): Promise<Project[]> {
    this.notImplemented();
  }

  async deleteProject(_id: string): Promise<void> {
    this.notImplemented();
  }

  async setEnvVars(_projectId: string, _vars: Record<string, string>): Promise<void> {
    this.notImplemented();
  }

  async getEnvVars(_projectId: string): Promise<Record<string, string>> {
    this.notImplemented();
  }

  async addDomain(_projectId: string, _domain: string): Promise<DomainInfo> {
    this.notImplemented();
  }

  async removeDomain(_projectId: string, _domain: string): Promise<void> {
    this.notImplemented();
  }

  async getLogs(
    _deploymentId: string,
    _options?: { tail?: number; type?: 'build' | 'function' | 'all' }
  ): Promise<LogEntry[]> {
    this.notImplemented();
  }
}

/**
 * Create a Cloudflare Pages adapter instance (stub)
 */
export function createCloudflareAdapter(config: CloudflareConfig): CloudflareAdapter {
  return new CloudflareAdapter(config);
}
