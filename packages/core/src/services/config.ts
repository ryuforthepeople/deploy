import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DeployConfig } from '../types/index.js';

/**
 * Default config file name
 */
export const CONFIG_FILENAME = 'deploy.config.json';

/**
 * Load deploy config from a project directory.
 * 
 * Looks for `deploy.config.json` in the given directory (or cwd).
 * Returns null if no config file is found.
 * 
 * @param directory - Directory to search in (defaults to cwd)
 * @returns Parsed DeployConfig or null
 */
export function loadConfig(directory?: string): DeployConfig | null {
  const dir = directory || process.cwd();
  const configPath = path.join(dir, CONFIG_FILENAME);

  if (!fs.existsSync(configPath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const config = JSON.parse(raw) as DeployConfig;

    // Resolve relative paths against the config file's directory
    if (config.path && !path.isAbsolute(config.path)) {
      config.path = path.resolve(dir, config.path);
    }

    return config;
  } catch (e) {
    throw new Error(
      `Failed to parse ${CONFIG_FILENAME}: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

/**
 * Write a deploy config to a project directory.
 * 
 * @param config - Deploy configuration to write
 * @param directory - Directory to write to (defaults to cwd)
 */
export function writeConfig(config: DeployConfig, directory?: string): void {
  const dir = directory || process.cwd();
  const configPath = path.join(dir, CONFIG_FILENAME);

  // Make paths relative to the config directory for portability
  const output = { ...config };
  if (output.path && path.isAbsolute(output.path)) {
    const relative = path.relative(dir, output.path);
    // Only use relative if it doesn't escape the project (no ../)
    if (!relative.startsWith('..')) {
      output.path = relative || '.';
    }
  }

  fs.writeFileSync(configPath, JSON.stringify(output, null, 2) + '\n');
}
