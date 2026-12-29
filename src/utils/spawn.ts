/**
 * Spawn utilities for running dex subcommands
 * Handles both dev mode (TypeScript via bun/tsx) and production (compiled JS)
 */

import { spawn, type SpawnOptions, type ChildProcess } from 'child_process';

const isBun = process.versions.bun !== undefined;

/**
 * Spawn a dex subcommand (e.g., 'sync')
 * Automatically handles TypeScript in dev mode
 */
export function spawnDexCommand(
  command: string,
  args: string[] = [],
  options: SpawnOptions = {}
): ChildProcess {
  const scriptPath = process.argv[1]!;
  const isTypeScript = scriptPath.endsWith('.ts') || scriptPath.endsWith('.tsx');

  if (isTypeScript) {
    // Dev mode: use bun or npx tsx to run TypeScript
    if (isBun) {
      return spawn('bun', [scriptPath, command, ...args], { ...options, shell: true });
    } else {
      return spawn('npx', ['tsx', scriptPath, command, ...args], { ...options, shell: true });
    }
  } else {
    // Production: use the current runtime (node) with compiled JS
    return spawn(process.execPath, [scriptPath, command, ...args], options);
  }
}
