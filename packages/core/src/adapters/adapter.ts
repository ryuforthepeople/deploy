import type {
  DeployCapabilities,
  DeployConfig,
  DeployResult,
  Project,
  LogEntry,
  DomainInfo,
} from '../types/index.js';

/**
 * DeployAdapter interface - all deployment providers must implement this
 */
export interface DeployAdapter {
  /** Provider identifier (e.g., 'netlify', 'railway', 'cloudflare') */
  readonly provider: string;

  /**
   * Get adapter capabilities
   * Used by apps to know what features are available
   */
  getCapabilities(): DeployCapabilities;

  // ─────────────────────────────────────────────────────────────────
  // Core deployment
  // ─────────────────────────────────────────────────────────────────

  /**
   * Deploy an application
   * @param config - Deployment configuration
   * @returns Deployment result with ID, status, and URL
   */
  deploy(config: DeployConfig): Promise<DeployResult>;

  /**
   * Get deployment status/details
   * @param id - Deployment ID
   * @returns Deployment result or null if not found
   */
  getDeployment(id: string): Promise<DeployResult | null>;

  /**
   * List deployments for a project
   * @param projectId - Project ID
   * @param options - Pagination options
   * @returns Array of deployment results
   */
  listDeployments(
    projectId: string,
    options?: { limit?: number; page?: number }
  ): Promise<DeployResult[]>;

  /**
   * Cancel a pending/building deployment
   * @param id - Deployment ID
   */
  cancelDeployment?(id: string): Promise<void>;

  // ─────────────────────────────────────────────────────────────────
  // Rollback
  // ─────────────────────────────────────────────────────────────────

  /**
   * Rollback to a previous deployment
   * @param deploymentId - ID of deployment to rollback to
   * @returns New deployment result
   */
  rollback(deploymentId: string): Promise<DeployResult>;

  // ─────────────────────────────────────────────────────────────────
  // Projects
  // ─────────────────────────────────────────────────────────────────

  /**
   * Create a new project/site
   * @param name - Project name
   * @param options - Additional project options
   * @returns Created project
   */
  createProject(
    name: string,
    options?: { teamId?: string }
  ): Promise<Project>;

  /**
   * Get project details
   * @param id - Project ID (or name for some providers)
   * @returns Project or null if not found
   */
  getProject(id: string): Promise<Project | null>;

  /**
   * List all projects
   * @param options - Filter options
   * @returns Array of projects
   */
  listProjects(options?: { teamId?: string }): Promise<Project[]>;

  /**
   * Delete a project
   * @param id - Project ID
   */
  deleteProject(id: string): Promise<void>;

  // ─────────────────────────────────────────────────────────────────
  // Environment variables
  // ─────────────────────────────────────────────────────────────────

  /**
   * Set environment variables for a project
   * @param projectId - Project ID
   * @param vars - Key-value pairs to set
   */
  setEnvVars(projectId: string, vars: Record<string, string>): Promise<void>;

  /**
   * Get environment variables for a project
   * @param projectId - Project ID
   * @returns Key-value pairs (values may be masked)
   */
  getEnvVars(projectId: string): Promise<Record<string, string>>;

  /**
   * Delete environment variables
   * @param projectId - Project ID
   * @param keys - Keys to delete
   */
  deleteEnvVars?(projectId: string, keys: string[]): Promise<void>;

  // ─────────────────────────────────────────────────────────────────
  // Domains
  // ─────────────────────────────────────────────────────────────────

  /**
   * Add a custom domain to a project
   * @param projectId - Project ID
   * @param domain - Domain name
   * @returns Domain info with verification status
   */
  addDomain(projectId: string, domain: string): Promise<DomainInfo>;

  /**
   * Remove a custom domain from a project
   * @param projectId - Project ID
   * @param domain - Domain name
   */
  removeDomain(projectId: string, domain: string): Promise<void>;

  /**
   * Get domain verification status
   * @param projectId - Project ID
   * @param domain - Domain name
   * @returns Domain info
   */
  getDomain?(projectId: string, domain: string): Promise<DomainInfo | null>;

  /**
   * List custom domains for a project
   * @param projectId - Project ID
   * @returns Array of domain info
   */
  listDomains?(projectId: string): Promise<DomainInfo[]>;

  // ─────────────────────────────────────────────────────────────────
  // Logs
  // ─────────────────────────────────────────────────────────────────

  /**
   * Get logs for a deployment
   * @param deploymentId - Deployment ID
   * @param options - Log options
   * @returns Array of log entries
   */
  getLogs(
    deploymentId: string,
    options?: { tail?: number; type?: 'build' | 'function' | 'all' }
  ): Promise<LogEntry[]>;

  /**
   * Stream logs in real-time (optional)
   * @param deploymentId - Deployment ID
   * @param callback - Called for each log entry
   * @returns Cleanup function to stop streaming
   */
  streamLogs?(
    deploymentId: string,
    callback: (entry: LogEntry) => void
  ): () => void;
}
