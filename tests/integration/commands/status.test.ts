import { it, expect, spyOn } from 'bun:test';
import { TestDatabase } from '../../helpers';
import { statusCommand } from '../../../src/cli/commands/status';
import { getMessagesTable } from '../../../src/db/index';
import { messageRepo } from '../../../src/db/repository';

it('creates a lexical-only table and reports counts after a write', async () => {
  const db = new TestDatabase();
  await db.setup();
  const output = spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const table = await getMessagesTable();
    expect((await table.schema()).fields.map(f => f.name)).not.toContain('vector');
    await messageRepo.bulkInsert([{
      id: 'm', conversationId: 'c', role: 'user', messageIndex: 0, content: 'local lookup',
    }]);
    await statusCommand();
    expect(output).toHaveBeenCalledWith('Indexed 0 conversations and 1 messages.');
  } finally {
    output.mockRestore();
    await db.teardown();
  }
});
