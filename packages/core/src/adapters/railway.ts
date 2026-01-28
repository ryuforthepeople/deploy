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

interface RailwayConfig {
  /** Railway API token */
  token: string;
  /** Project ID (optional) */
  projectId?: string;
}

/**
 * Railway deployment adapter (STUB)
 * 
 * Full implementation requires:
 * - Railway GraphQL API integration
 * - GitHub or Docker source deployment
 * - WebSocket logs streaming
 * 
 * @see https://docs.railway.app/reference/graphql-api
 */
export class RailwayAdapter implements DeployAdapter {
  readonly provider = 'railway';
  private token: string;
  private projectId?: string;

  constructor(config: RailwayConfig) {
    this.token = config.token;
    this.projectId = config.projectId;
  }

  getCapabilities(): DeployCapabilities {
    return {
      provider: 'railway',
      version: 'v1',
      targets: {
        static: true,
        server: true, // Railway's main use case
        serverless: false,
        containers: true,
      },
      features: {
        envVars: true,
        customDomains: true,
        ssl: true,
        preview: true, // Via ephemeral environments
        rollback: true,
        logs: true,
        streaming: true, // WebSocket streaming
        regions: ['us-west1', 'us-east4', 'europe-west4', 'asia-southeast1'],
      },
      limits: {
        freeTier: true,
        maxBuildMinutes: undefined, // Pay-per-use
        maxBandwidth: undefined,
        spinDown: true, // Free tier spins down
      },
    };
  }

  private notImplemented(): never {
    throw new DeployModuleError(
      'Railway adapter not yet implemented. Use Netlify for now.',
      'NOT_IMPLEMENTED',
      'railway'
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
 * Create a Railway adapter instance (stub)
 */
export function createRailwayAdapter(config: RailwayConfig): RailwayAdapter {
  return new RailwayAdapter(config);
}
