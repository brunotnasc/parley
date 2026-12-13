#!/usr/bin/env node
import { runDoctor, parseDoctorArgs, printDoctorHelp } from '../scripts/doctor.mjs';
import { parseSetupArgs, printHelp as printSetupHelp, runSetup } from '../scripts/setup.mjs';
import { runMcpServer } from '../src/mcp/server.mjs';
import { getPackageVersion, isMainModule } from '../src/utils/entry.mjs';

export function printCliHelp(log = console.log) {
  log(
    [
      `Parley CLI v${getPackageVersion()}`,
      '',
      'Usage: parley <command> [options]',
      '',
      'Commands:',
      '  setup      Stage an immutable Parley release and register the Antigravity plugin',
      '  doctor     Verify registration, launcher health, dual-era MCP, and provider auth',
      '  uninstall  Unregister the Antigravity plugin and remove managed Parley releases',
      '  mcp        Start the stdio MCP server directly',
      '',
      'Options:',
      '  -h, --help     Show help for parley or a subcommand',
      '  -v, --version  Show installed Parley version',
    ].join('\n'),
  );
}

export async function runCli(argv = process.argv.slice(2), { log = console.log, error = console.error } = {}) {
  const [subcommand, ...rest] = argv;

  if (!subcommand || subcommand === '-h' || subcommand === '--help' || subcommand === 'help') {
    printCliHelp(log);
    return 0;
  }

  if (subcommand === '-v' || subcommand === '--version' || subcommand === 'version') {
    log(getPackageVersion());
    return 0;
  }

  if (subcommand === 'setup') {
    const parsed = parseSetupArgs(rest);
    if (parsed.help) {
      printSetupHelp(log);
      return 0;
    }
    runSetup({
      dryRun: parsed.dryRun,
      uninstall: parsed.uninstall,
      link: parsed.link,
      migrateConfig: parsed.migrateConfig,
      useNodeFromPath: parsed.useNodeFromPath,
      pluginsJsonPath: parsed.pluginsJsonPath ?? undefined,
      log,
    });
    return 0;
  }

  if (subcommand === 'uninstall') {
    const parsed = parseSetupArgs(['--uninstall', ...rest]);
    if (parsed.help) {
      printSetupHelp(log);
      return 0;
    }
    runSetup({
      dryRun: parsed.dryRun,
      uninstall: true,
      link: parsed.link,
      useNodeFromPath: parsed.useNodeFromPath,
      pluginsJsonPath: parsed.pluginsJsonPath ?? undefined,
      log,
    });
    return 0;
  }

  if (subcommand === 'doctor') {
    const parsed = parseDoctorArgs(rest);
    if (parsed.help) {
      printDoctorHelp(log);
      return 0;
    }
    const report = await runDoctor({
      jsonOutput: parsed.json,
      pluginsJsonPath: parsed.pluginsJsonPath ?? undefined,
      log,
    });
    return report.ok ? 0 : 1;
  }

  if (subcommand === 'mcp') {
    runMcpServer();
    return null;
  }

  error(`Unknown parley command: "${subcommand}". Run "parley --help" for usage.`);
  return 1;
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (typeof code === 'number') {
        process.exitCode = code;
      }
    })
    .catch((err) => {
      console.error(`Parley failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
