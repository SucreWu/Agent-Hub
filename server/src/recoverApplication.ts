import { db, store } from './db.js';
import { recoverDeliveries } from './deliveryJournal.js';
import { recoverSupervisorChat } from './orchestrator.js';
import { withChatSavepoints } from './standaloneChat/service.js';
import { standaloneChatStore } from './standaloneChat/store.js';

export async function recoverApplication(): Promise<void> {
  await recoverDeliveries();
  db.exec('BEGIN IMMEDIATE');
  let recovered: number;
  try {
    recovered = store.recoverInterruptedRuns();
    withChatSavepoints(() => {
      recoverSupervisorChat();
      standaloneChatStore.recoverInterruptedTurns();
    });
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  if (recovered > 0) console.log(`已恢复上次中断的 ${recovered} 个任务`);
}
