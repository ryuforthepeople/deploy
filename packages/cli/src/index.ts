import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import * as path from 'node:path';
import {
  createNetlifyAdapter,
  createCloudflareAdapter,
  createDeployService,
  loadConfig,
  type DeployConfig,
  type DeployResult,
  type Project,
  type LogEntry,
  DeployModuleError,
} from '@for-the-people/deploy-core';

const program = new Command();

// ─────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────

function getToken(provider: string): string {
  switch (provider) {
    case 'netlify':
      const netlifyToken = process.env.NETLIFY_AUTH_TOKEN;
      if (!netlifyToken) {
        console.error(chalk.red('Error: NETLIFY_AUTH_TOKEN not set'));
        console.log(chalk.gray('Get a token at: https://app.netlify.com/user/applications#personal-access-tokens'));
        process.exit(1);
      }
      return netlifyToken;
    case 'railway':
      const railwayToken = process.env.RAILWAY_TOKEN;
      if (!railwayToken) {
        console.error(chalk.red('Error: RAILWAY_TOKEN not set'));
        process.exit(1);
      }
      return railwayToken;
    case 'cloudflare':
      const cfToken = process.env.CLOUDFLARE_API_TOKEN;
      if (!cfToken) {
        console.error(chalk.red('Error: CLOUDFLARE_API_TOKEN not set'));
        console.log(chalk.gray('Get a token at: https://dash.cloudflare.com/profile/api-tokens'));
        process.exit(1);
      }
      return cfToken;
    default:
      console.error(chalk.red(`Unknown provider: ${provider}`));
      process.exit(1);
  }
}

function getService(provider: string) {
  const token = getToken(provider);
  
  switch (provider) {
    case 'netlify':
      return createDeployService({
        adapter: createNetlifyAdapter({ token }),
      });
    case 'cloudflare': {
      const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
      if (!accountId) {
        console.error(chalk.red('Error: CLOUDFLARE_ACCOUNT_ID not set'));
        console.log(chalk.gray('Find your account ID at: https://dash.cloudflare.com → Workers & Pages → Overview (right sidebar)'));
        process.exit(1);
      }
      return createDeployService({
        adapter: createCloudflareAdapter({ token, accountId }),
      });
    }
    default:
      console.error(chalk.red(`Provider ${provider} not yet implemented. Use 'netlify' or 'cloudflare'.`));
      process.exit(1);
  }
}

function formatStatus(status: DeployResult['status']): string {
  switch (status) {
    case 'ready':
      return chalk.green('✓ Ready');
    case 'building':
      return chalk.yellow('◐ Building');
    case 'deploying':
      return chalk.yellow('◐ Deploying');
    case 'pending':
      return chalk.gray('○ Pending');
    case 'failed':
      return chalk.red('✗ Failed');
    case 'cancelled':
      return chalk.gray('○ Cancelled');
    default:
      return status;
  }
}

function handleError(error: unknown): never {
  if (error instanceof DeployModuleError) {
    console.error(chalk.red(`Error [${error.code}]: ${error.message}`));
  } else if (error instanceof Error) {
    console.error(chalk.red(`Error: ${error.message}`));
  } else {
    console.error(chalk.red('Unknown error occurred'));
  }
  process.exit(1);
}

// ─────────────────────────────────────────────────────────────────
// Commands
// ─────────────────────────────────────────────────────────────────

program
  .name('ftp-deploy')
  .description('Deploy applications to any platform')
  .version('0.1.0');

// Deploy command
program
  .command('deploy [directory]')
  .description('Deploy a directory to the specified provider')
  .option('-p, --provider <provider>', 'Deployment provider')
  .option('-n, --name <name>', 'Project name')
  .option('-o, --output <dir>', 'Build output directory (e.g., "dist")')
  .option('-e, --env <vars...>', 'Environment variables (KEY=value)')
  .option('--preview', 'Deploy as preview (not production)')
  .option('-w, --wait', 'Wait for deployment to complete')
  .action(async (directory: string | undefined, options) => {
    const spinner = ora('Starting deployment...').start();
    
    try {
      // Load config from deploy.config.json if present
      const projectDir = path.resolve(directory || '.');
      const fileConfig = loadConfig(projectDir);

      if (fileConfig && !options.provider && !options.name) {
        spinner.text = `Found deploy.config.json`;
      }

      // CLI flags override config file, config file overrides defaults
      const provider = options.provider || fileConfig?.provider || 'netlify';
      const service = getService(provider);

      const deployPath = fileConfig?.path
        ? path.resolve(fileConfig.path)
        : projectDir;
      const projectName = options.name || fileConfig?.name || path.basename(deployPath);

      // Parse env vars (CLI)
      const envVars: Record<string, string> = {};
      if (options.env) {
        for (const env of options.env) {
          const [key, ...valueParts] = env.split('=');
          if (key && valueParts.length > 0) {
            envVars[key] = valueParts.join('=');
          }
        }
      }

      // Merge env vars: config < CLI
      const mergedEnvVars = {
        ...fileConfig?.envVars,
        ...envVars,
      };

      spinner.text = `Deploying ${chalk.cyan(projectName)} to ${chalk.magenta(provider)}...`;

      const result = await service.deploy({
        source: fileConfig?.source || 'directory',
        path: deployPath,
        name: projectName,
        outputDirectory: options.output || fileConfig?.outputDirectory,
        envVars: Object.keys(mergedEnvVars).length > 0 ? mergedEnvVars : undefined,
        production: options.preview ? false : (fileConfig?.production ?? true),
        buildCommand: fileConfig?.buildCommand,
        installCommand: fileConfig?.installCommand,
        startCommand: fileConfig?.startCommand,
        port: fileConfig?.port,
        region: fileConfig?.region,
      });

      if (options.wait && result.status !== 'ready' && result.status !== 'failed') {
        spinner.text = 'Waiting for deployment to complete...';
        
        const finalResult = await service.waitForDeployment(result.id, {
          onStatus: (status) => {
            spinner.text = `${formatStatus(status.status)} - ${status.id}`;
          },
        });

        if (finalResult.status === 'failed') {
          spinner.fail('Deployment failed');
          if (finalResult.error) {
            console.error(chalk.red(finalResult.error));
          }
          process.exit(1);
        }

        spinner.succeed('Deployment complete!');
        console.log();
        console.log(chalk.gray('  ID:'), finalResult.id);
        console.log(chalk.gray('  URL:'), chalk.cyan(finalResult.url || 'N/A'));
        if (finalResult.previewUrl && finalResult.previewUrl !== finalResult.url) {
          console.log(chalk.gray('  Preview:'), chalk.cyan(finalResult.previewUrl));
        }
      } else {
        spinner.succeed('Deploy started!');
        console.log();
        console.log(chalk.gray('  ID:'), result.id);
        console.log(chalk.gray('  Status:'), formatStatus(result.status));
        if (result.url) {
          console.log(chalk.gray('  URL:'), chalk.cyan(result.url));
        }
        if (result.previewUrl) {
          console.log(chalk.gray('  Preview:'), chalk.cyan(result.previewUrl));
        }
      }
    } catch (error) {
      spinner.fail('Deployment failed');
      handleError(error);
    }
  });

// Status command
program
  .command('status <deployment-id>')
  .description('Get deployment status')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .action(async (deploymentId: string, options) => {
    try {
      const service = getService(options.provider);
      const result = await service.getDeployment(deploymentId);

      if (!result) {
        console.error(chalk.red(`Deployment not found: ${deploymentId}`));
        process.exit(1);
      }

      console.log();
      console.log(chalk.bold('Deployment Status'));
      console.log(chalk.gray('─'.repeat(40)));
      console.log(chalk.gray('  ID:'), result.id);
      console.log(chalk.gray('  Status:'), formatStatus(result.status));
      console.log(chalk.gray('  Created:'), result.createdAt);
      if (result.finishedAt) {
        console.log(chalk.gray('  Finished:'), result.finishedAt);
      }
      if (result.url) {
        console.log(chalk.gray('  URL:'), chalk.cyan(result.url));
      }
      if (result.error) {
        console.log(chalk.gray('  Error:'), chalk.red(result.error));
      }
    } catch (error) {
      handleError(error);
    }
  });

// Logs command
program
  .command('logs <deployment-id>')
  .description('Get deployment logs')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .option('-t, --tail <lines>', 'Number of lines to show', '50')
  .action(async (deploymentId: string, options) => {
    try {
      const service = getService(options.provider);
      const logs = await service.getLogs(deploymentId, {
        tail: parseInt(options.tail, 10),
      });

      if (logs.length === 0) {
        console.log(chalk.gray('No logs available'));
        return;
      }

      console.log();
      console.log(chalk.bold(`Logs for ${deploymentId}`));
      console.log(chalk.gray('─'.repeat(60)));
      
      for (const entry of logs) {
        const levelColor = entry.level === 'error' ? chalk.red :
                          entry.level === 'warn' ? chalk.yellow : chalk.gray;
        console.log(`${levelColor(entry.level.padEnd(5))} ${entry.message}`);
      }
    } catch (error) {
      handleError(error);
    }
  });

// Rollback command
program
  .command('rollback <deployment-id>')
  .description('Rollback to a previous deployment')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .action(async (deploymentId: string, options) => {
    const spinner = ora('Rolling back...').start();
    
    try {
      const service = getService(options.provider);
      const result = await service.rollback(deploymentId);

      spinner.succeed('Rollback complete!');
      console.log();
      console.log(chalk.gray('  ID:'), result.id);
      console.log(chalk.gray('  Status:'), formatStatus(result.status));
      if (result.url) {
        console.log(chalk.gray('  URL:'), chalk.cyan(result.url));
      }
    } catch (error) {
      spinner.fail('Rollback failed');
      handleError(error);
    }
  });

// Projects commands
const projects = program
  .command('projects')
  .description('Manage projects');

projects
  .command('list')
  .description('List all projects')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .action(async (options) => {
    try {
      const service = getService(options.provider);
      const projectList = await service.listProjects();

      if (projectList.length === 0) {
        console.log(chalk.gray('No projects found'));
        return;
      }

      console.log();
      console.log(chalk.bold(`Projects (${options.provider})`));
      console.log(chalk.gray('─'.repeat(60)));

      for (const project of projectList) {
        console.log();
        console.log(chalk.cyan(project.name));
        console.log(chalk.gray('  ID:'), project.id);
        console.log(chalk.gray('  URL:'), project.url);
        if (project.domains && project.domains.length > 0) {
          console.log(chalk.gray('  Domains:'), project.domains.join(', '));
        }
      }
    } catch (error) {
      handleError(error);
    }
  });

projects
  .command('create <name>')
  .description('Create a new project')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .action(async (name: string, options) => {
    const spinner = ora('Creating project...').start();
    
    try {
      const service = getService(options.provider);
      const project = await service.createProject(name);

      spinner.succeed('Project created!');
      console.log();
      console.log(chalk.gray('  ID:'), project.id);
      console.log(chalk.gray('  Name:'), project.name);
      console.log(chalk.gray('  URL:'), chalk.cyan(project.url));
    } catch (error) {
      spinner.fail('Failed to create project');
      handleError(error);
    }
  });

projects
  .command('delete <project-id>')
  .description('Delete a project')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .option('-f, --force', 'Skip confirmation')
  .action(async (projectId: string, options) => {
    const spinner = ora('Deleting project...').start();
    
    try {
      const service = getService(options.provider);
      await service.deleteProject(projectId);

      spinner.succeed('Project deleted');
    } catch (error) {
      spinner.fail('Failed to delete project');
      handleError(error);
    }
  });

// Env commands
const env = program
  .command('env')
  .description('Manage environment variables');

env
  .command('list <project-id>')
  .description('List environment variables')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .action(async (projectId: string, options) => {
    try {
      const service = getService(options.provider);
      const vars = await service.getEnvVars(projectId);

      const keys = Object.keys(vars);
      if (keys.length === 0) {
        console.log(chalk.gray('No environment variables set'));
        return;
      }

      console.log();
      console.log(chalk.bold('Environment Variables'));
      console.log(chalk.gray('─'.repeat(40)));

      for (const [key, value] of Object.entries(vars)) {
        console.log(`  ${chalk.cyan(key)}=${value}`);
      }
    } catch (error) {
      handleError(error);
    }
  });

env
  .command('set <project-id> <vars...>')
  .description('Set environment variables (KEY=value)')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .action(async (projectId: string, vars: string[], options) => {
    const spinner = ora('Setting environment variables...').start();
    
    try {
      const service = getService(options.provider);
      
      const envVars: Record<string, string> = {};
      for (const v of vars) {
        const [key, ...valueParts] = v.split('=');
        if (key && valueParts.length > 0) {
          envVars[key] = valueParts.join('=');
        }
      }

      await service.setEnvVars(projectId, envVars);

      spinner.succeed('Environment variables set');
      for (const [key, value] of Object.entries(envVars)) {
        console.log(`  ${chalk.cyan(key)}=${value}`);
      }
    } catch (error) {
      spinner.fail('Failed to set environment variables');
      handleError(error);
    }
  });

// Domains commands
const domains = program
  .command('domains')
  .description('Manage custom domains');

domains
  .command('add <project-id> <domain>')
  .description('Add a custom domain')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .action(async (projectId: string, domain: string, options) => {
    const spinner = ora('Adding domain...').start();
    
    try {
      const service = getService(options.provider);
      const result = await service.addDomain(projectId, domain);

      spinner.succeed('Domain added');
      console.log();
      console.log(chalk.gray('  Domain:'), result.domain);
      console.log(chalk.gray('  Verified:'), result.verified ? chalk.green('Yes') : chalk.yellow('No'));
      console.log(chalk.gray('  SSL:'), result.ssl || 'pending');

      if (result.dnsRecords && result.dnsRecords.length > 0) {
        console.log();
        console.log(chalk.bold('DNS Records to add:'));
        for (const record of result.dnsRecords) {
          console.log(`  ${record.type} ${record.name} → ${record.value}`);
        }
      }
    } catch (error) {
      spinner.fail('Failed to add domain');
      handleError(error);
    }
  });

domains
  .command('remove <project-id> <domain>')
  .description('Remove a custom domain')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .action(async (projectId: string, domain: string, options) => {
    const spinner = ora('Removing domain...').start();
    
    try {
      const service = getService(options.provider);
      await service.removeDomain(projectId, domain);

      spinner.succeed('Domain removed');
    } catch (error) {
      spinner.fail('Failed to remove domain');
      handleError(error);
    }
  });

// Capabilities command
program
  .command('capabilities')
  .description('Show provider capabilities')
  .option('-p, --provider <provider>', 'Deployment provider', 'netlify')
  .action(async (options) => {
    try {
      const service = getService(options.provider);
      const caps = service.getCapabilities();

      console.log();
      console.log(chalk.bold(`${caps.provider} Capabilities`));
      console.log(chalk.gray('─'.repeat(40)));
      
      console.log();
      console.log(chalk.bold('Targets:'));
      console.log(`  Static:     ${caps.targets.static ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  Server:     ${caps.targets.server ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  Serverless: ${caps.targets.serverless ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  Containers: ${caps.targets.containers ? chalk.green('✓') : chalk.red('✗')}`);

      console.log();
      console.log(chalk.bold('Features:'));
      console.log(`  Env Vars:       ${caps.features.envVars ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  Custom Domains: ${caps.features.customDomains ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  SSL:            ${caps.features.ssl ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  Preview:        ${caps.features.preview ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  Rollback:       ${caps.features.rollback ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  Logs:           ${caps.features.logs ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  Streaming:      ${caps.features.streaming ? chalk.green('✓') : chalk.red('✗')}`);
      console.log(`  Regions:        ${caps.features.regions.join(', ')}`);

      console.log();
      console.log(chalk.bold('Limits:'));
      console.log(`  Free Tier:      ${caps.limits.freeTier ? chalk.green('✓') : chalk.red('✗')}`);
      if (caps.limits.maxBuildMinutes) {
        console.log(`  Build Minutes:  ${caps.limits.maxBuildMinutes}/month`);
      }
      if (caps.limits.maxBandwidth) {
        console.log(`  Bandwidth:      ${caps.limits.maxBandwidth}`);
      }
      if (caps.limits.spinDown !== undefined) {
        console.log(`  Spin Down:      ${caps.limits.spinDown ? chalk.yellow('Yes') : chalk.green('No')}`);
      }
    } catch (error) {
      handleError(error);
    }
  });

program.parse();
