/**
 * DeployCapabilities - what each deployment provider supports
 */
export interface DeployCapabilities {
  /** Provider identifier (e.g., 'netlify', 'railway', 'cloudflare') */
  provider: string;

  /** Provider API version */
  version: string;

  /** What can be deployed */
  targets: {
    /** Static sites (HTML/JS/CSS) */
    static: boolean;
    /** Long-running servers */
    server: boolean;
    /** Serverless functions */
    serverless: boolean;
    /** Docker containers */
    containers: boolean;
  };

  /** Available features */
  features: {
    /** Environment variables support */
    envVars: boolean;
    /** Custom domain support */
    customDomains: boolean;
    /** Automatic SSL/TLS */
    ssl: boolean;
    /** Preview deployments (per branch/PR) */
    preview: boolean;
    /** Rollback to previous deployments */
    rollback: boolean;
    /** Access to deployment/runtime logs */
    logs: boolean;
    /** Real-time log streaming */
    streaming: boolean;
    /** Available deployment regions */
    regions: string[];
  };

  /** Provider limits */
  limits: {
    /** Has a free tier */
    freeTier: boolean;
    /** Max build minutes per month */
    maxBuildMinutes?: number;
    /** Max bandwidth (e.g., '100GB') */
    maxBandwidth?: string;
    /** Does it spin down on idle? */
    spinDown?: boolean;
  };
}
