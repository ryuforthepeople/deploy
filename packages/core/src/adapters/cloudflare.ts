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

const CF_API = 'https://api.cloudflare.com/client/v4';

// ─────────────────────────────────────────────────────────────────
// Constants (matching Wrangler's Pages upload behavior)
// ─────────────────────────────────────────────────────────────────

const MAX_ASSET_SIZE = 25 * 1024 * 1024; // 25 MiB per file
const MAX_BUCKET_SIZE = 40 * 1024 * 1024; // 40 MiB per upload bucket
const MAX_BUCKET_FILE_COUNT = 2000;
const BULK_UPLOAD_CONCURRENCY = 3;
const MAX_UPLOAD_ATTEMPTS = 5;
const MAX_CHECK_MISSING_ATTEMPTS = 5;

// ─────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────

interface CloudflareConfig {
  /** Cloudflare API token */
  token: string;
  /** Account ID */
  accountId: string;
}

interface FileEntry {
  /** Absolute path to file */
  filePath: string;
  /** Relative path (used as key in manifest) */
  relativePath: string;
  /** Content type */
  contentType: string;
  /** File size in bytes */
  sizeInBytes: number;
  /** Content hash */
  hash: string;
}

interface CFProject {
  id: string;
  name: string;
  subdomain: string;
  created_on: string;
  production_branch: string;
  canonical_deployment?: CFDeployment;
  deployment_configs?: {
    production?: { env_vars?: Record<string, { type: string; value: string }> };
    preview?: { env_vars?: Record<string, { type: string; value: string }> };
  };
  domains?: string[];
}

interface CFDeployment {
  id: string;
  url: string;
  environment: 'production' | 'preview';
  project_id: string;
  project_name: string;
  created_on: string;
  modified_on: string;
  aliases?: string[];
  latest_stage?: {
    name: string;
    status: 'idle' | 'active' | 'canceled' | 'success' | 'failure';
    started_on?: string;
    ended_on?: string;
  };
  stages?: Array<{
    name: string;
    status: string;
    started_on?: string;
    ended_on?: string;
  }>;
  deployment_trigger?: {
    type: string;
    metadata?: {
      branch?: string;
      commit_hash?: string;
      commit_message?: string;
    };
  };
}

interface CFResponse<T> {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result: T;
  result_info?: {
    page: number;
    per_page: number;
    total_count: number;
    total_pages: number;
  };
}

// ─────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────

/** Detect MIME type from file extension */
function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html',
    '.htm': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.eot': 'application/vnd.ms-fontobject',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.wasm': 'application/wasm',
    '.map': 'application/json',
    '.webmanifest': 'application/manifest+json',
  };
  return mimeTypes[ext] || 'application/octet-stream';
}

/**
 * Hash a file the same way Wrangler does for Cloudflare Pages:
 * blake3(base64(contents) + extension).slice(0, 32)
 * 
 * Since we don't want to depend on blake3-wasm, we use SHA-256 instead.
 * Cloudflare's check-missing endpoint compares our hashes, so consistency
 * within a single deploy is what matters. The hash is used as a
 * content-addressable key.
 * 
 * NOTE: We match Wrangler's input format (base64 content + extension)
 * but use SHA-256 instead of BLAKE3. This means we'll always upload
 * all files (check-missing will say all are missing since our hashes
 * differ from any prior Wrangler deploys). This is fine for correctness
 * and only slightly less efficient for incremental deploys.
 */
function hashFile(filePath: string): string {
  const contents = fs.readFileSync(filePath);
  const base64Contents = contents.toString('base64');
  const extension = path.extname(filePath).substring(1);

  return crypto
    .createHash('sha256')
    .update(base64Contents + extension)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Recursively walk a directory and collect all files
 */
function collectFiles(directory: string): FileEntry[] {
  const IGNORE = new Set([
    '_worker.js',
    '_redirects',
    '_headers',
    '_routes.json',
    '.DS_Store',
    'node_modules',
    '.git',
  ]);

  const files: FileEntry[] = [];

  function walk(dir: string, baseDir: string) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORE.has(entry.name)) continue;

      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(baseDir, fullPath).split(path.sep).join('/');

      if (entry.isDirectory()) {
        walk(fullPath, baseDir);
      } else if (entry.isFile()) {
        const stat = fs.statSync(fullPath);
        if (stat.size > MAX_ASSET_SIZE) {
          throw new DeployModuleError(
            `File too large: ${relativePath} (${(stat.size / 1024 / 1024).toFixed(1)} MiB, max 25 MiB)`,
            'FILE_TOO_LARGE',
            'cloudflare'
          );
        }

        files.push({
          filePath: fullPath,
          relativePath,
          contentType: getContentType(fullPath),
          sizeInBytes: stat.size,
          hash: hashFile(fullPath),
        });
      }
    }
  }

  walk(directory, directory);
  return files;
}

/**
 * Distribute files into upload buckets (same logic as Wrangler)
 */
function createBuckets(files: FileEntry[]): FileEntry[][] {
  // Sort by size descending for best bin-packing
  const sorted = [...files].sort((a, b) => b.sizeInBytes - a.sizeInBytes);

  const buckets: { files: FileEntry[]; remainingSize: number }[] = 
    Array.from({ length: BULK_UPLOAD_CONCURRENCY }, () => ({
      files: [],
      remainingSize: MAX_BUCKET_SIZE,
    }));

  let offset = 0;
  for (const file of sorted) {
    let inserted = false;
    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[(i + offset) % buckets.length];
      if (bucket.remainingSize >= file.sizeInBytes && bucket.files.length < MAX_BUCKET_FILE_COUNT) {
        bucket.files.push(file);
        bucket.remainingSize -= file.sizeInBytes;
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      buckets.push({
        files: [file],
        remainingSize: MAX_BUCKET_SIZE - file.sizeInBytes,
      });
    }
    offset++;
  }

  return buckets.filter(b => b.files.length > 0).map(b => b.files);
}

/** Check if a JWT is expired */
function isJwtExpired(token: string): boolean {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64').toString()
    );
    return payload.exp <= Date.now() / 1000;
  } catch {
    return true;
  }
}

// ─────────────────────────────────────────────────────────────────
// Adapter
// ─────────────────────────────────────────────────────────────────

/**
 * Cloudflare Pages deployment adapter
 *
 * Deploys static sites to Cloudflare Pages using the Direct Upload API.
 * Follows the same upload protocol as Wrangler:
 *   1. Get upload token (JWT)
 *   2. Check which file hashes are missing
 *   3. Upload missing files in batches
 *   4. Upsert hashes for caching
 *   5. Create deployment with manifest
 *
 * @see https://developers.cloudflare.com/pages/get-started/direct-upload/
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
        static: true,
        server: false,
        serverless: true, // Workers/Functions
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
        maxBuildMinutes: 500,
        maxBandwidth: 'unlimited',
        spinDown: false,
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Private: API helpers
  // ─────────────────────────────────────────────────────────────────

  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    const url = endpoint.startsWith('http') ? endpoint : `${CF_API}${endpoint}`;
    const response = await fetch(url, {
      ...options,
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });

    if (!response.ok) {
      const text = await response.text();
      if (response.status === 401 || response.status === 403) {
        throw new DeployAuthError('Invalid or insufficient Cloudflare API token', 'cloudflare');
      }
      if (response.status === 404) {
        throw new DeployModuleError(`Not found: ${endpoint}`, 'NOT_FOUND', 'cloudflare');
      }
      throw new DeployModuleError(
        `Cloudflare API error: ${response.status} - ${text}`,
        'API_ERROR',
        'cloudflare'
      );
    }

    const text = await response.text();
    if (!text) return {} as T;

    const json = JSON.parse(text) as CFResponse<T>;
    if (!json.success) {
      const msg = json.errors?.map(e => e.message).join(', ') || 'Unknown error';
      throw new DeployModuleError(`Cloudflare API error: ${msg}`, 'API_ERROR', 'cloudflare');
    }

    return json.result;
  }

  /**
   * Make a request authenticated with a JWT (for upload endpoints)
   */
  private async jwtRequest<T>(
    endpoint: string,
    jwt: string,
    options: RequestInit = {}
  ): Promise<T> {
    const url = endpoint.startsWith('http') ? endpoint : `${CF_API}${endpoint}`;
    const response = await fetch(url, {
      ...options,
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new DeployModuleError(
        `Cloudflare upload error: ${response.status} - ${text}`,
        response.status === 401 ? 'UNAUTHORIZED' : 'UPLOAD_ERROR',
        'cloudflare'
      );
    }

    const text = await response.text();
    if (!text) return {} as T;
    const json = JSON.parse(text);
    return json.result !== undefined ? json.result : json;
  }

  // ─────────────────────────────────────────────────────────────────
  // Private: Upload flow
  // ─────────────────────────────────────────────────────────────────

  /**
   * Get an upload JWT for a Pages project
   */
  private async getUploadToken(projectName: string): Promise<string> {
    const result = await this.request<{ jwt: string }>(
      `/accounts/${this.accountId}/pages/projects/${projectName}/upload-token`
    );
    return result.jwt;
  }

  /**
   * Check which file hashes are missing (don't need re-upload)
   */
  private async checkMissingHashes(
    jwt: string,
    hashes: string[]
  ): Promise<string[]> {
    let attempts = 0;
    let currentJwt = jwt;

    const doCheck = async (): Promise<string[]> => {
      try {
        return await this.jwtRequest<string[]>(
          `/pages/assets/check-missing`,
          currentJwt,
          {
            method: 'POST',
            body: JSON.stringify({ hashes }),
          }
        );
      } catch (e) {
        if (attempts < MAX_CHECK_MISSING_ATTEMPTS) {
          attempts++;
          await new Promise(r => setTimeout(r, Math.pow(2, attempts) * 1000));

          if (isJwtExpired(currentJwt)) {
            // Can't refresh without project name; just return all hashes
            return hashes;
          }
          return doCheck();
        }
        throw e;
      }
    };

    return doCheck();
  }

  /**
   * Upload a bucket of files
   */
  private async uploadBucket(
    jwt: string,
    files: FileEntry[]
  ): Promise<void> {
    const payload = files.map(file => ({
      key: file.hash,
      value: fs.readFileSync(file.filePath).toString('base64'),
      metadata: { contentType: file.contentType },
      base64: true,
    }));

    let attempts = 0;
    const doUpload = async (): Promise<void> => {
      try {
        await this.jwtRequest(
          `/pages/assets/upload`,
          jwt,
          {
            method: 'POST',
            body: JSON.stringify(payload),
          }
        );
      } catch (e) {
        if (attempts < MAX_UPLOAD_ATTEMPTS) {
          attempts++;
          await new Promise(r => setTimeout(r, Math.pow(2, attempts) * 1000));
          return doUpload();
        }
        throw e;
      }
    };

    return doUpload();
  }

  /**
   * Upsert file hashes for caching (speeds up future deploys)
   */
  private async upsertHashes(jwt: string, hashes: string[]): Promise<void> {
    try {
      await this.jwtRequest(
        `/pages/assets/upsert-hashes`,
        jwt,
        {
          method: 'POST',
          body: JSON.stringify({ hashes }),
        }
      );
    } catch {
      // Non-critical: only affects future deploy speed
    }
  }

  /**
   * Create a deployment with the uploaded manifest
   */
  private async createDeployment(
    projectName: string,
    manifest: Record<string, string>,
    options?: { branch?: string; commitMessage?: string }
  ): Promise<CFDeployment> {
    // Build multipart form data
    const boundary = `----FormBoundary${crypto.randomUUID()}`;
    const parts: string[] = [];

    // Manifest
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(manifest)}`);

    // Branch (determines production vs preview)
    if (options?.branch) {
      parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="branch"\r\n\r\n${options.branch}`);
    } else {
      parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="branch"\r\n\r\nmain`);
    }

    // Commit message
    if (options?.commitMessage) {
      parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="commit_message"\r\n\r\n${options.commitMessage}`);
    }

    const body = parts.join('\r\n') + `\r\n--${boundary}--`;

    return this.request<CFDeployment>(
      `/accounts/${this.accountId}/pages/projects/${projectName}/deployments`,
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
      }
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Private: Mapping helpers
  // ─────────────────────────────────────────────────────────────────

  private mapDeployStatus(stage?: CFDeployment['latest_stage']): DeployStatus {
    if (!stage) return 'pending';
    switch (stage.status) {
      case 'idle': return 'pending';
      case 'active': return stage.name === 'deploy' ? 'deploying' : 'building';
      case 'success': return 'ready';
      case 'failure': return 'failed';
      case 'canceled': return 'cancelled';
      default: return 'pending';
    }
  }

  private mapDeploy(deploy: CFDeployment): DeployResult {
    return {
      id: deploy.id,
      status: this.mapDeployStatus(deploy.latest_stage),
      url: deploy.url,
      previewUrl: deploy.aliases?.[0],
      createdAt: deploy.created_on,
      finishedAt: deploy.latest_stage?.ended_on || deploy.modified_on,
    };
  }

  private mapProject(project: CFProject): Project {
    return {
      id: project.id,
      name: project.name,
      url: `https://${project.subdomain}.pages.dev`,
      createdAt: project.created_on,
      updatedAt: project.canonical_deployment?.modified_on || project.created_on,
      domains: project.domains,
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Core deployment
  // ─────────────────────────────────────────────────────────────────

  async deploy(config: DeployConfig): Promise<DeployResult> {
    if (config.source !== 'directory') {
      throw new DeployModuleError(
        'Cloudflare Pages adapter only supports directory deploys (Direct Upload)',
        'UNSUPPORTED_SOURCE',
        'cloudflare'
      );
    }

    if (!config.path) {
      throw new DeployModuleError(
        'Deploy path is required for directory deploys',
        'MISSING_PATH',
        'cloudflare'
      );
    }

    const deployPath = config.outputDirectory
      ? path.join(config.path, config.outputDirectory)
      : config.path;

    if (!fs.existsSync(deployPath)) {
      throw new DeployModuleError(
        `Deploy path does not exist: ${deployPath}`,
        'PATH_NOT_FOUND',
        'cloudflare'
      );
    }

    // Ensure project exists (get or create)
    let project: CFProject;
    try {
      project = await this.request<CFProject>(
        `/accounts/${this.accountId}/pages/projects/${config.name}`
      );
    } catch (e) {
      if (e instanceof DeployModuleError && e.code === 'NOT_FOUND') {
        project = await this.request<CFProject>(
          `/accounts/${this.accountId}/pages/projects`,
          {
            method: 'POST',
            body: JSON.stringify({
              name: config.name,
              production_branch: 'main',
            }),
          }
        );
      } else {
        throw e;
      }
    }

    // Set env vars if provided
    if (config.envVars && Object.keys(config.envVars).length > 0) {
      await this.setEnvVars(project.name, config.envVars);
    }

    // Step 1: Collect and hash files
    const files = collectFiles(deployPath);

    if (files.length === 0) {
      throw new DeployModuleError(
        `No files found in deploy path: ${deployPath}`,
        'EMPTY_DIRECTORY',
        'cloudflare'
      );
    }

    if (files.length > 20000) {
      throw new DeployModuleError(
        `Too many files: ${files.length} (max 20,000)`,
        'TOO_MANY_FILES',
        'cloudflare'
      );
    }

    // Step 2: Get upload token
    const jwt = await this.getUploadToken(config.name);

    // Step 3: Check which files need uploading
    const allHashes = files.map(f => f.hash);
    const missingHashes = await this.checkMissingHashes(jwt, allHashes);

    // Step 4: Upload missing files in buckets
    const filesToUpload = files.filter(f => missingHashes.includes(f.hash));
    if (filesToUpload.length > 0) {
      const buckets = createBuckets(filesToUpload);

      // Upload buckets with limited concurrency
      const queue = [...buckets];
      const running: Promise<void>[] = [];

      while (queue.length > 0 || running.length > 0) {
        while (running.length < BULK_UPLOAD_CONCURRENCY && queue.length > 0) {
          const bucket = queue.shift()!;
          const p = this.uploadBucket(jwt, bucket).then(() => {
            running.splice(running.indexOf(p), 1);
          });
          running.push(p);
        }
        if (running.length > 0) {
          await Promise.race(running);
        }
      }
    }

    // Step 5: Upsert hashes for caching
    await this.upsertHashes(jwt, allHashes);

    // Step 6: Create deployment with manifest
    const manifest: Record<string, string> = {};
    for (const file of files) {
      manifest[`/${file.relativePath}`] = file.hash;
    }

    const branch = config.production !== false ? 'main' : 'preview';
    const deployment = await this.createDeployment(config.name, manifest, {
      branch,
      commitMessage: `Deploy via @for-the-people/deploy-core`,
    });

    // Poll until deployment is ready
    let current = deployment;
    let attempts = 0;
    const maxAttempts = 60;

    while (
      this.mapDeployStatus(current.latest_stage) !== 'ready' &&
      this.mapDeployStatus(current.latest_stage) !== 'failed' &&
      attempts < maxAttempts
    ) {
      await new Promise(r => setTimeout(r, 2000));
      try {
        current = await this.request<CFDeployment>(
          `/accounts/${this.accountId}/pages/projects/${config.name}/deployments/${deployment.id}`
        );
      } catch {
        // Ignore transient errors during polling
      }
      attempts++;
    }

    return this.mapDeploy(current);
  }

  async getDeployment(id: string): Promise<DeployResult | null> {
    // We need the project name to get a deployment. Try listing all projects
    // and checking each one. In practice, the caller should use the service layer.
    // For now, we'll require the id to be in format "projectName/deploymentId"
    const [projectName, deployId] = id.includes('/') ? id.split('/', 2) : [undefined, id];

    if (!projectName) {
      throw new DeployModuleError(
        'Cloudflare deployment ID should be in format "projectName/deploymentId"',
        'INVALID_ID',
        'cloudflare'
      );
    }

    try {
      const deploy = await this.request<CFDeployment>(
        `/accounts/${this.accountId}/pages/projects/${projectName}/deployments/${deployId}`
      );
      return this.mapDeploy(deploy);
    } catch (e) {
      if (e instanceof DeployModuleError && e.code === 'NOT_FOUND') {
        return null;
      }
      throw e;
    }
  }

  async listDeployments(
    projectId: string,
    options?: { limit?: number; page?: number }
  ): Promise<DeployResult[]> {
    const limit = options?.limit || 20;
    const page = options?.page || 1;
    const deploys = await this.request<CFDeployment[]>(
      `/accounts/${this.accountId}/pages/projects/${projectId}/deployments?per_page=${limit}&page=${page}`
    );
    return deploys.map(d => this.mapDeploy(d));
  }

  async cancelDeployment(id: string): Promise<void> {
    const [projectName, deployId] = id.split('/', 2);
    if (!projectName || !deployId) {
      throw new DeployModuleError(
        'Cloudflare deployment ID should be in format "projectName/deploymentId"',
        'INVALID_ID',
        'cloudflare'
      );
    }
    await this.request(
      `/accounts/${this.accountId}/pages/projects/${projectName}/deployments/${deployId}`,
      { method: 'DELETE' }
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Rollback
  // ─────────────────────────────────────────────────────────────────

  async rollback(deploymentId: string): Promise<DeployResult> {
    const [projectName, deployId] = deploymentId.split('/', 2);
    if (!projectName || !deployId) {
      throw new DeployModuleError(
        'Cloudflare deployment ID should be in format "projectName/deploymentId"',
        'INVALID_ID',
        'cloudflare'
      );
    }

    const deploy = await this.request<CFDeployment>(
      `/accounts/${this.accountId}/pages/projects/${projectName}/deployments/${deployId}/rollback`,
      { method: 'POST' }
    );
    return this.mapDeploy(deploy);
  }

  // ─────────────────────────────────────────────────────────────────
  // Projects
  // ─────────────────────────────────────────────────────────────────

  async createProject(
    name: string,
    _options?: { teamId?: string }
  ): Promise<Project> {
    const project = await this.request<CFProject>(
      `/accounts/${this.accountId}/pages/projects`,
      {
        method: 'POST',
        body: JSON.stringify({
          name,
          production_branch: 'main',
        }),
      }
    );
    return this.mapProject(project);
  }

  async getProject(id: string): Promise<Project | null> {
    try {
      const project = await this.request<CFProject>(
        `/accounts/${this.accountId}/pages/projects/${id}`
      );
      return this.mapProject(project);
    } catch (e) {
      if (e instanceof DeployModuleError && e.code === 'NOT_FOUND') {
        return null;
      }
      throw e;
    }
  }

  async listProjects(_options?: { teamId?: string }): Promise<Project[]> {
    const projects = await this.request<CFProject[]>(
      `/accounts/${this.accountId}/pages/projects`
    );
    return projects.map(p => this.mapProject(p));
  }

  async deleteProject(id: string): Promise<void> {
    await this.request(
      `/accounts/${this.accountId}/pages/projects/${id}`,
      { method: 'DELETE' }
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Environment variables
  // ─────────────────────────────────────────────────────────────────

  async setEnvVars(projectId: string, vars: Record<string, string>): Promise<void> {
    // Cloudflare Pages env vars are set per environment in deployment_configs
    const envVars: Record<string, { type: string; value: string }> = {};
    for (const [key, value] of Object.entries(vars)) {
      envVars[key] = { type: 'plain_text', value };
    }

    await this.request(
      `/accounts/${this.accountId}/pages/projects/${projectId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          deployment_configs: {
            production: { env_vars: envVars },
            preview: { env_vars: envVars },
          },
        }),
      }
    );
  }

  async getEnvVars(projectId: string): Promise<Record<string, string>> {
    const project = await this.request<CFProject>(
      `/accounts/${this.accountId}/pages/projects/${projectId}`
    );

    const envVars = project.deployment_configs?.production?.env_vars || {};
    const result: Record<string, string> = {};
    for (const [key, val] of Object.entries(envVars)) {
      result[key] = val.value;
    }
    return result;
  }

  async deleteEnvVars(projectId: string, keys: string[]): Promise<void> {
    // Get current env vars, remove the specified keys, and update
    const current = await this.getEnvVars(projectId);
    for (const key of keys) {
      delete current[key];
    }
    // Re-set with remaining vars (Cloudflare PATCH replaces the entire env_vars)
    const envVars: Record<string, { type: string; value: string } | null> = {};
    for (const key of keys) {
      envVars[key] = null; // Setting to null deletes the key
    }

    await this.request(
      `/accounts/${this.accountId}/pages/projects/${projectId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          deployment_configs: {
            production: { env_vars: envVars },
            preview: { env_vars: envVars },
          },
        }),
      }
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Domains
  // ─────────────────────────────────────────────────────────────────

  async addDomain(projectId: string, domain: string): Promise<DomainInfo> {
    interface DomainResult {
      id: string;
      name: string;
      status: string;
      validation_data?: {
        method: string;
        txt_name: string;
        txt_value: string;
      };
      verification_data?: {
        status: string;
      };
      ssl?: {
        status: string;
      };
    }

    const result = await this.request<DomainResult>(
      `/accounts/${this.accountId}/pages/projects/${projectId}/domains`,
      {
        method: 'POST',
        body: JSON.stringify({ name: domain }),
      }
    );

    return {
      domain: result.name,
      verified: result.status === 'active',
      ssl: result.ssl?.status === 'active' ? 'active' : 'pending',
      dnsRecords: result.validation_data
        ? [{
            type: 'CNAME' as const,
            name: domain,
            value: `${projectId}.pages.dev`,
          }]
        : undefined,
    };
  }

  async removeDomain(projectId: string, domain: string): Promise<void> {
    await this.request(
      `/accounts/${this.accountId}/pages/projects/${projectId}/domains/${domain}`,
      { method: 'DELETE' }
    );
  }

  async listDomains(projectId: string): Promise<DomainInfo[]> {
    interface DomainResult {
      id: string;
      name: string;
      status: string;
      ssl?: { status: string };
    }

    const domains = await this.request<DomainResult[]>(
      `/accounts/${this.accountId}/pages/projects/${projectId}/domains`
    );

    return domains.map(d => ({
      domain: d.name,
      verified: d.status === 'active',
      ssl: d.ssl?.status === 'active' ? 'active' as const : 'pending' as const,
    }));
  }

  // ─────────────────────────────────────────────────────────────────
  // Logs
  // ─────────────────────────────────────────────────────────────────

  async getLogs(
    deploymentId: string,
    _options?: { tail?: number; type?: 'build' | 'function' | 'all' }
  ): Promise<LogEntry[]> {
    const [projectName, deployId] = deploymentId.split('/', 2);
    if (!projectName || !deployId) {
      throw new DeployModuleError(
        'Cloudflare deployment ID should be in format "projectName/deploymentId"',
        'INVALID_ID',
        'cloudflare'
      );
    }

    // Cloudflare Pages deployments have stages with logs
    const deploy = await this.request<CFDeployment>(
      `/accounts/${this.accountId}/pages/projects/${projectName}/deployments/${deployId}`
    );

    const logs: LogEntry[] = [];
    if (deploy.stages) {
      for (const stage of deploy.stages) {
        logs.push({
          timestamp: stage.started_on || new Date().toISOString(),
          level: stage.status === 'failure' ? 'error' : 'info',
          message: `[${stage.name}] ${stage.status}`,
          source: stage.name,
        });
      }
    }

    return logs;
  }
}

/**
 * Create a Cloudflare Pages adapter instance
 */
export function createCloudflareAdapter(config: CloudflareConfig): CloudflareAdapter {
  return new CloudflareAdapter(config);
}
