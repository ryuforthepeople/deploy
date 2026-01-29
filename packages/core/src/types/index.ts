export * from './capabilities.js';

// ─────────────────────────────────────────────────────────────────
// Deploy Configuration
// ─────────────────────────────────────────────────────────────────

export type DeploySource = 'directory' | 'git' | 'docker';

export interface DeployConfig {
  // Provider
  /** Which provider to deploy to (e.g., 'netlify', 'cloudflare', 'railway') */
  provider?: string;

  // Source
  /** How to deploy: local directory, git repo, or docker image */
  source: DeploySource;
  /** Local directory path (for source: 'directory') */
  path?: string;
  /** Git repository URL (for source: 'git') */
  gitUrl?: string;
  /** Git branch (for source: 'git') */
  branch?: string;
  /** Docker image (for source: 'docker') */
  dockerImage?: string;

  // Build
  /** Build command (e.g., 'pnpm build') */
  buildCommand?: string;
  /** Output directory (e.g., 'dist') */
  outputDirectory?: string;
  /** Install command (e.g., 'pnpm install') */
  installCommand?: string;

  // Runtime
  /** Start command for server apps (e.g., 'node server.js') */
  startCommand?: string;
  /** Port the app listens on */
  port?: number;

  // Config
  /** Project/app name */
  name: string;
  /** Environment variables */
  envVars?: Record<string, string>;
  /** Deployment region */
  region?: string;
  /** Deploy as production (vs preview) */
  production?: boolean;
}

// ─────────────────────────────────────────────────────────────────
// Deploy Result
// ─────────────────────────────────────────────────────────────────

export type DeployStatus = 'pending' | 'building' | 'deploying' | 'ready' | 'failed' | 'cancelled';

export interface DeployResult {
  /** Deployment ID */
  id: string;
  /** Current status */
  status: DeployStatus;
  /** Deployed URL (when ready) */
  url?: string;
  /** Preview URL (if different from production) */
  previewUrl?: string;
  /** Build logs (if available) */
  buildLogs?: string;
  /** Error message (if failed) */
  error?: string;
  /** When deployment was created */
  createdAt: string;
  /** When deployment finished */
  finishedAt?: string;
}

// ─────────────────────────────────────────────────────────────────
// Project
// ─────────────────────────────────────────────────────────────────

export interface Project {
  /** Project ID */
  id: string;
  /** Project name */
  name: string;
  /** Primary URL */
  url: string;
  /** When project was created */
  createdAt: string;
  /** When project was last updated */
  updatedAt: string;
  /** Environment variables */
  envVars?: Record<string, string>;
  /** Custom domains */
  domains?: string[];
}

// ─────────────────────────────────────────────────────────────────
// Logs
// ─────────────────────────────────────────────────────────────────

export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export interface LogEntry {
  /** ISO timestamp */
  timestamp: string;
  /** Log level */
  level: LogLevel;
  /** Log message */
  message: string;
  /** Optional source/stream identifier */
  source?: string;
}

// ─────────────────────────────────────────────────────────────────
// Domain
// ─────────────────────────────────────────────────────────────────

export interface DomainInfo {
  /** Domain name */
  domain: string;
  /** Whether DNS is verified */
  verified: boolean;
  /** SSL certificate status */
  ssl?: 'pending' | 'active' | 'failed';
  /** DNS records to add */
  dnsRecords?: Array<{
    type: 'A' | 'AAAA' | 'CNAME' | 'TXT';
    name: string;
    value: string;
  }>;
}

// ─────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────

export class DeployModuleError extends Error {
  constructor(
    message: string,
    public code: string,
    public provider?: string
  ) {
    super(message);
    this.name = 'DeployModuleError';
  }
}

export class DeployNotFoundError extends DeployModuleError {
  constructor(id: string, provider?: string) {
    super(`Deployment not found: ${id}`, 'DEPLOYMENT_NOT_FOUND', provider);
    this.name = 'DeployNotFoundError';
  }
}

export class ProjectNotFoundError extends DeployModuleError {
  constructor(id: string, provider?: string) {
    super(`Project not found: ${id}`, 'PROJECT_NOT_FOUND', provider);
    this.name = 'ProjectNotFoundError';
  }
}

export class DeployAuthError extends DeployModuleError {
  constructor(message: string, provider?: string) {
    super(message, 'AUTH_ERROR', provider);
    this.name = 'DeployAuthError';
  }
}

export class DeployBuildError extends DeployModuleError {
  constructor(message: string, logs?: string, provider?: string) {
    super(message, 'BUILD_ERROR', provider);
    this.name = 'DeployBuildError';
    if (logs) {
      this.message = `${message}\n\nBuild logs:\n${logs}`;
    }
  }
}
