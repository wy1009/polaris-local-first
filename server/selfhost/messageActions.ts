import type { DatabaseSync } from 'node:sqlite';
import type { Branch, Turn } from '../../shared/protocol/chat.js';

type Version = Pick<Turn, 'versionId' | 'messageId' | 'parentId'> & {
  role: string;
  tool: number;
  replyId: string | null;
};

// Runs inside the command transaction. Splice out the removed nodes, keeping
// every surviving version (including its attachments and alternative branches).
export function eraseMessage(db: DatabaseSync, room: string, selected: Turn) {
  const rows = db.prepare(`SELECT v.versionId,v.parentId,v.messageId,
    CASE WHEN json_extract(m.data,'$.origin')='trigger-runtime' THEN 'system'
         ELSE coalesce(json_extract(m.data,'$.nativeRole'),v.role) END AS role,
    json_type(m.data,'$.toolInvocation')='object' AS tool,
    nullif(trim(json_extract(m.data,'$.assistantReplyId')),'') AS replyId
    FROM versions v JOIN messages ON messages.id=v.messageId
    LEFT JOIN imported_meta m ON m.kind='version' AND m.id=v.versionId
    WHERE conversationId=? AND NOT EXISTS (SELECT 1 FROM removed WHERE removed.messageId=v.messageId)`).all(room) as unknown as Version[];
  const target = rows.find(row => row.versionId === selected.versionId)!;
  const removed = new Set([target.messageId]);
  if (target.role === 'user' && !target.tool) {
    const children = new Map<string, Version[]>();
    for (const row of rows) {
      if (!row.parentId) continue;
      if (!children.has(row.parentId)) children.set(row.parentId, []);
      children.get(row.parentId)!.push(row);
    }
    const queue = rows.filter(row => row.messageId === target.messageId);
    for (const node of queue) {
      for (const child of children.get(node.versionId) ?? []) {
        if (child.role === 'user' && !child.tool) continue;
        removed.add(child.messageId);
        queue.push(child);
      }
    }
  } else if (target.role === 'assistant' && target.replyId) {
    for (const row of rows) {
      if (row.role === 'assistant' && !row.tool && row.replyId === target.replyId) removed.add(row.messageId);
    }
  }
  const parents = new Map(rows.filter(row => removed.has(row.messageId)).map(row => [row.versionId, row.parentId]));
  function survivingParent(id: string | null) {
    let parent = id;
    while (parent && parents.has(parent)) parent = parents.get(parent)!;
    if (id && parents.has(id)) parents.set(id, parent);
    return parent;
  }
  const reparent = db.prepare('UPDATE versions SET parentId=? WHERE versionId=?');
  for (const row of rows) {
    if (!removed.has(row.messageId) && row.parentId && parents.has(row.parentId))
      reparent.run(survivingParent(row.parentId), row.versionId);
  }
  const moveHead = db.prepare('UPDATE branches SET head=? WHERE branchId=?');
  for (const branch of db.prepare('SELECT branchId,head FROM branches WHERE conversationId=?').all(room) as unknown as Branch[]) {
    if (branch.head && parents.has(branch.head)) moveHead.run(survivingParent(branch.head), branch.branchId);
  }
  const ids = JSON.stringify([...removed]);
  const versions = 'SELECT versionId FROM versions WHERE messageId IN (SELECT value FROM json_each(?))';
  db.prepare(`UPDATE titles SET title='对话' WHERE conversationId=? AND title IN
    (SELECT substr(trim(text),1,40) FROM versions WHERE messageId IN (SELECT value FROM json_each(?)))`).run(room, ids);
  db.prepare("INSERT OR IGNORE INTO removed SELECT value FROM json_each(?)").run(ids);
  db.prepare(`DELETE FROM imported_meta WHERE kind='version' AND id IN (${versions})`).run(ids);
  db.prepare(`DELETE FROM version_assets WHERE versionId IN (${versions})`).run(ids);
  db.prepare(`DELETE FROM speech_jobs WHERE versionId IN (${versions})`).run(ids);
  db.prepare(`DELETE FROM run_tool_receipts WHERE runId IN (SELECT id FROM runs WHERE input IN (${versions}))`).run(ids);
  db.prepare("UPDATE versions SET text='' WHERE messageId IN (SELECT value FROM json_each(?))").run(ids);
  db.prepare('DELETE FROM settings WHERE name=? AND value IN (SELECT value FROM json_each(?))').run('context-start/' + room, ids);
}

// A copied suffix has a different parent. Only siblings are different versions
// of the same question or answer at this point in the selected conversation.
export function addVersionChoices(db: DatabaseSync, room: string, selected: string, visible: Turn[]) {
  if (!visible.length) return;
  const candidates = db.prepare(`SELECT messageId FROM versions
    WHERE messageId IN (SELECT value FROM json_each(?))
    GROUP BY messageId,parentId HAVING count(*) > 1`).all(JSON.stringify(visible.map(turn => turn.messageId)));
  if (!candidates.length) return;
  const rows = db.prepare(`WITH RECURSIVE path(branchId,v) AS (
    SELECT branchId,head FROM branches WHERE conversationId=? AND head IS NOT NULL
    UNION ALL SELECT branchId,parentId FROM path JOIN versions ON versionId=v WHERE parentId IS NOT NULL)
    SELECT path.branchId,v.versionId,v.messageId,v.parentId FROM path JOIN versions v ON v.versionId=path.v
    WHERE v.messageId IN (SELECT value FROM json_each(?)) ORDER BY v.rowid,path.branchId`).all(room, JSON.stringify(candidates.map(row => row.messageId)));
  const turns = new Map(visible.map(row => [row.messageId, row]));
  const choices = new Map<string, Map<string, string>>();
  for (const row of rows) {
    const turn = turns.get(String(row.messageId))!;
    if (turn.parentId !== row.parentId) continue;
    if (!choices.has(turn.messageId)) choices.set(turn.messageId, new Map());
    const variants = choices.get(turn.messageId)!;
    const version = String(row.versionId);
    if (!variants.has(version) || row.branchId === selected) variants.set(version, String(row.branchId));
  }
  for (const turn of visible) {
    const variants = choices.get(turn.messageId);
    if (variants && variants.size > 1) turn.versionBranches = [...variants.values()];
  }
}
