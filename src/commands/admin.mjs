import { die, resolveCommandCwd } from '../cli-args.mjs';
import { installForAgyHost } from '../installer.mjs';
import { repoRoot } from '../job-store.mjs';
import { startSidecarServer } from '../sidecar/server.mjs';
import {
  cospanHomeDir,
  discoverAllTargets,
  ensureDefaultGlobalConfig,
  globalConfigFilePath,
  loadEffectiveConfig,
  rediscoverAndPinTargets,
  resetGlobalConfig,
  workspaceTrajectoryDir,
} from '../targets.mjs';

export function cmdConfig(opts) {
  const root = repoRoot(resolveCommandCwd(opts));
  if (opts.reset) {
    const file = resetGlobalConfig();
    if (opts.json) process.stdout.write(JSON.stringify({ reset: file }, null, 2) + '\n');
    else process.stdout.write(`Reset config to built-in defaults -> ${file}\n`);
    return;
  }
  const { config, loadedFiles } = loadEffectiveConfig({
    workspaceRoot: root,
    explicitConfigPath: opts.config,
  });
  const payload = {
    home_dir: cospanHomeDir(),
    config_file: globalConfigFilePath(),
    trajectory_dir: workspaceTrajectoryDir(root),
    loaded_files: loadedFiles,
    effective_config: config,
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return;
  }
  process.stdout.write(`cospan-local home:  ${payload.home_dir}\n`);
  process.stdout.write(`config file:        ${payload.config_file}\n`);
  process.stdout.write(`trajectory dir:     ${payload.trajectory_dir}\n\n`);
  process.stdout.write(JSON.stringify(config, null, 2) + '\n');
}

export function cmdDoctor(opts) {
  const discovered = discoverAllTargets({ probeVersion: true });
  const { config } = loadEffectiveConfig({
    workspaceRoot: repoRoot(resolveCommandCwd(opts)),
    explicitConfigPath: opts.config,
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify({ targets: discovered, autoFallback: config.autoFallback }, null, 2) + '\n');
    return;
  }
  process.stdout.write('cospan-local doctor — Local Harness Inventory\n\n');
  for (const [id, info] of Object.entries(discovered)) {
    const status = info.installed ? 'READY' : 'NOT FOUND';
    const ver = info.version ? ` (${info.version})` : '';
    process.stdout.write(`  ${id.padEnd(8)} ${status.padEnd(12)} ${info.binary || '-'}${ver}\n`);
  }
}

export function cmdInstall(opts) {
  const host = (opts.host || 'agy').toLowerCase();
  if (host !== 'agy') die(`unsupported --host "${host}" (currently supports: agy)`);
  const cfg = ensureDefaultGlobalConfig();
  const discovered = rediscoverAndPinTargets();
  const installed = installForAgyHost({ discovered, force: Boolean(opts.force) });
  if (opts.json) {
    process.stdout.write(JSON.stringify({ config: cfg, discovered, installed }, null, 2) + '\n');
    return;
  }
  process.stdout.write(`Installed localized Antigravity plugin -> ${installed.pluginDir}\n`);
  process.stdout.write(`  skills: ${installed.skills.join(', ')}\n`);
  process.stdout.write(`  sidecar: ${installed.sidecar}\n`);
}

export async function cmdServe(opts) {
  const port = opts.port !== undefined ? Number(opts.port) : 4318;
  const started = await startSidecarServer({ port });
  process.stdout.write(`Cospan Local UI running at ${started.url}\n`);
}
