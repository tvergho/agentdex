import { z } from 'zod';

export const CodingEvent = z.object({
  callId: z.string(), kind: z.enum(['patch', 'command', 'exit']),
  reference: z.string(), date: z.string().optional(),
  file: z.string().optional(), command: z.string().optional(), exitCode: z.number().optional(),
});
export type CodingEvent = z.infer<typeof CodingEvent>;

// Project a small allowlist from Codex response items. Never store command arguments,
// diffs, environment variables, tool result text or arbitrary tool names.
export function codingEvents(
  p: Record<string, unknown>, reference: string, date: string | undefined,
  commands: Map<string, string>,
): CodingEvent[] {
  const callId = p.call_id;
  if (typeof callId !== 'string' || !/^[\w.:-]{1,96}$/.test(callId)) return [];
  const base = { callId, reference, date };
  if (p.type === 'custom_tool_call' && p.name === 'apply_patch' && typeof p.input === 'string') {
    const rows: CodingEvent[] = [];
    for (const line of p.input.split('\n')) {
      const file = /^\*\*\* (?:Add File|Update File|Delete File|Move to): ([\w./-]{1,240})$/.exec(line)?.[1];
      if (file && !file.startsWith('/') && !file.split('/').includes('..'))
        rows.push({ ...base, kind: 'patch', file });
    }
    return rows;
  }
  if (p.type === 'function_call' && p.name === 'exec_command' && typeof p.arguments === 'string') {
    let cmd: unknown;
    try { cmd = JSON.parse(p.arguments)?.cmd; } catch { return []; }
    if (typeof cmd !== 'string') return [];
    const command = /^\s*(pytest|npm|pnpm|bun|cargo|go|node|python3?|git|make|tsc|vitest|jest)(?:\s|$)/.exec(cmd)?.[1];
    if (!command || commands.has(callId)) return [];
    commands.set(callId, command);
    return [{ ...base, kind: 'command', command }];
  }
  if (p.type === 'function_call_output' && typeof p.output === 'string') {
    const command = commands.get(callId);
    const header = p.output.slice(0, 512).split(/^Output:/m)[0]!;
    const code = /^Process exited with code (-?\d{1,9})\s*$/m.exec(header)?.[1];
    if (!command || !code) return [];
    commands.delete(callId);
    return [{ ...base, kind: 'exit', command, exitCode: Number(code) }];
  }
  return [];
}
