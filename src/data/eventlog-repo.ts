import { getDB, generateUUID } from './database';
import { HistoryEntry } from '../types';

/**
 * 操作履歴（HistoryEntry）を追加します。
 * 履歴はエクスポート/インポートとクラウド同期のマージ（entryId 単位）で利用される。
 * タイムライン再生はこの履歴ではなくノードの createdAt/updatedAt から再構成するため、
 * action 名には依存しない（page-repo.ts の mapHistoryPayload のみが action を参照する）。
 * entryId は自動生成されます。
 */
export async function addHistory(entry: Omit<HistoryEntry, 'id' | 'entryId'>): Promise<void> {
  const db = await getDB();
  const newEntry = {
    ...entry,
    entryId: generateUUID()
  } as HistoryEntry;
  await db.put('history', newEntry);
}

/**
 * 指定したページの操作履歴を取得し、タイムスタンプ順（古い順）にソートして返します。
 */
export async function getHistoryByPage(pageId: string): Promise<HistoryEntry[]> {
  const db = await getDB();
  const tx = db.transaction('history', 'readonly');
  const index = tx.objectStore('history').index('pageId');
  const histories = await index.getAll(pageId);
  return histories.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}
