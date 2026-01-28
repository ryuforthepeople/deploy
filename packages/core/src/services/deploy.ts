import type { DeployAdapter } from '../adapters/adapter.js';
import type {
  DeployCapabilities,
  DeployConfig,
  DeployResult,
  Project,
  LogEntry,
  DomainInfo,
} from '../types/index.js';
import { DeployModuleError } from '../types/index.js';

export interface DeployServiceConfig {
  /** Default adapter to use */
  adapter: DeployAdapter;
  /** Named adapters for multi-provider support */
  adapters?: Record<string, DeployAdapter>;
  /** Default deploy options */
  defaults?: Partial<DeployConfig>;
}

/**
 * DeployService - orchestration layer over deploy adapters
 * 
 * Provides:
 * - Multi-adapter support
 * - Default configuration
 * - Validation
 * - Event hooks (future)
 */
export class DeployService {
  private defaultAdapter: DeployAdapter;
  private adapters: Map<string, DeployAdapter>;
  private defaults: Partial<DeployConfig>;

  constructor(config: DeployServiceConfig) {
    this.defaultAdapter = config.adapter;
    this.adapters = new Map();
    this.adapters.set(config.adapter.provider, config.adapter);

    if (config.adapters) {
      for (const [name, adapter] of Object.entries(config.adapters)) {
        this.adapters.set(name, adapter);
      }
    }

    this.defaults = config.defaults || {};
  }

  /**
   * Get an adapter by name
   */
  getAdapter(provider?: string): DeployAdapter {
    if (!provider) return this.defaultAdapter;

    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new DeployModuleError(
        `Adapter not found: ${provider}. Available: ${[...this.adapters.keys()].join(', ')}`,
        'ADAPTER_NOT_FOUND'
      );
    }
    return adapter;
  }

  /**
   * Get capabilities for an adapter
   */
  getCapabilities(provider?: string): DeployCapabilities {
    return this.getAdapter(provider).getCapabilities();
  }

  /**
   * List all available providers
   */
  listProviders(): string[] {
    return [...this.adapters.keys()];
  }

  // ─────────────────────────────────────────────────────────────────
  // Deployment operations
  // ─────────────────────────────────────────────────────────────────

  /**
   * Deploy an application
   */
  async deploy(config: DeployConfig, provider?: string): Promise<DeployResult> {
    const adapter = this.getAdapter(provider);
    
    // Merge with defaults
    const mergedConfig: DeployConfig = {
      ...this.defaults,
      ...config,
      envVars: {
        ...this.defaults.envVars,
        ...config.envVars,
      },
    };

    // Validate config
    this.validateConfig(mergedConfig);

    return adapter.deploy(mergedConfig);
  }

  /**
   * Get deployment status
   */
  async getDeployment(id: string, provider?: string): Promise<DeployResult | null> {
    return this.getAdapter(provider).getDeployment(id);
  }

  /**
   * List deployments for a project
   */
  async listDeployments(
    projectId: string,
    options?: { limit?: number; page?: number; provider?: string }
  ): Promise<DeployResult[]> {
    return this.getAdapter(options?.provider).listDeployments(projectId, options);
  }

  /**
   * Wait for a deployment to complete
   */
  async waitForDeployment(
    id: string,
    options?: { 
      provider?: string;
      timeout?: number;
      pollInterval?: number;
      onStatus?: (status: DeployResult) => void;
    }
  ): Promise<DeployResult> {
    const adapter = this.getAdapter(options?.provider);
    const timeout = options?.timeout || 300000; // 5 minutes
    const pollInterval = options?.pollInterval || 3000; // 3 seconds
    const startTime = Date.now();

    while (true) {
      const deploy = await adapter.getDeployment(id);
      if (!deploy) {
        throw new DeployModuleError(`Deployment not found: ${id}`, 'NOT_FOUND');
      }

      if (options?.onStatus) {
        options.onStatus(deploy);
      }

      if (deploy.status === 'ready' || deploy.status === 'failed') {
        return deploy;
      }

      if (Date.now() - startTime > timeout) {
        throw new DeployModuleError(
          `Deployment timed out after ${timeout}ms`,
          'TIMEOUT'
        );
      }

      await new Promise(resolve => setTimeout(resolve, pollInterval));
    }
  }

  /**
   * Rollback to a previous deployment
   */
  async rollback(deploymentId: string, provider?: string): Promise<DeployResult> {
    return this.getAdapter(provider).rollback(deploymentId);
  }

  // ─────────────────────────────────────────────────────────────────
  // Project operations
  // ─────────────────────────────────────────────────────────────────

  /**
   * Create a new project
   */
  async createProject(
    name: string,
    options?: { teamId?: string; provider?: string }
  ): Promise<Project> {
    return this.getAdapter(options?.provider).createProject(name, options);
  }

  /**
   * Get project details
   */
  async getProject(id: string, provider?: string): Promise<Project | null> {
    return this.getAdapter(provider).getProject(id);
  }

  /**
   * List all projects
   */
  async listProjects(options?: { teamId?: string; provider?: string }): Promise<Project[]> {
    return this.getAdapter(options?.provider).listProjects(options);
  }

  /**
   * Delete a project
   */
  async deleteProject(id: string, provider?: string): Promise<void> {
    return this.getAdapter(provider).deleteProject(id);
  }

  // ─────────────────────────────────────────────────────────────────
  // Environment variables
  // ─────────────────────────────────────────────────────────────────

  /**
   * Set environment variables
   */
  async setEnvVars(
    projectId: string,
    vars: Record<string, string>,
    provider?: string
  ): Promise<void> {
    return this.getAdapter(provider).setEnvVars(projectId, vars);
  }

  /**
   * Get environment variables
   */
  async getEnvVars(projectId: string, provider?: string): Promise<Record<string, string>> {
    return this.getAdapter(provider).getEnvVars(projectId);
  }

  // ─────────────────────────────────────────────────────────────────
  // Domains
  // ─────────────────────────────────────────────────────────────────

  /**
   * Add a custom domain
   */
  async addDomain(
    projectId: string,
    domain: string,
    provider?: string
  ): Promise<DomainInfo> {
    return this.getAdapter(provider).addDomain(projectId, domain);
  }

  /**
   * Remove a custom domain
   */
  async removeDomain(
    projectId: string,
    domain: string,
    provider?: string
  ): Promise<void> {
    return this.getAdapter(provider).removeDomain(projectId, domain);
  }

  // ─────────────────────────────────────────────────────────────────
  // Logs
  // ─────────────────────────────────────────────────────────────────

  /**
   * Get deployment logs
   */
  async getLogs(
    deploymentId: string,
    options?: { 
      tail?: number;
      type?: 'build' | 'function' | 'all';
      provider?: string;
    }
  ): Promise<LogEntry[]> {
    return this.getAdapter(options?.provider).getLogs(deploymentId, options);
  }

  // ─────────────────────────────────────────────────────────────────
  // Validation
  // ─────────────────────────────────────────────────────────────────

  private validateConfig(config: DeployConfig): void {
    if (!config.name) {
      throw new DeployModuleError('Project name is required', 'VALIDATION_ERROR');
    }

    if (!config.source) {
      throw new DeployModuleError('Source type is required', 'VALIDATION_ERROR');
    }

    switch (config.source) {
      case 'directory':
        if (!config.path) {
          throw new DeployModuleError('Path is required for directory source', 'VALIDATION_ERROR');
        }
        break;
      case 'git':
        if (!config.gitUrl) {
          throw new DeployModuleError('Git URL is required for git source', 'VALIDATION_ERROR');
        }
        break;
      case 'docker':
        if (!config.dockerImage) {
          throw new DeployModuleError('Docker image is required for docker source', 'VALIDATION_ERROR');
        }
        break;
    }
  }
}

/**
 * Create a DeployService instance
 */
export function createDeployService(config: DeployServiceConfig): DeployService {
  return new DeployService(config);
}
