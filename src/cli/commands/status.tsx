import { closeConnection, connect, getConversationsTable, getMessagesTable } from '../../db/index';

export async function statusCommand(): Promise<void> {
  await connect();
  try {
    const conversations = await (await getConversationsTable()).countRows();
    const messages = await (await getMessagesTable()).countRows();
    console.log(`Indexed ${conversations} conversations and ${messages} messages.`);
  } finally {
    await closeConnection();
  }
}
