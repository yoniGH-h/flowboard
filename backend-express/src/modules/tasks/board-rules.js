// כללים של הלוח שמשותפים למשימות ולחוקי האוטומציה.

import { prisma } from '../../db.js';
import { conflict } from '../../utils/httpError.js';

// מוודא שיש מקום בעמודה לפי מגבלת ה-WIP (המספר המרבי של כרטיסים בעמודה בו-זמנית).
// חייבים לקרוא לה בתוך inTransaction, יחד עם הכתיבה: FOR UPDATE נועל את שורת העמודה,
// ולכן בקשה שנייה לאותה עמודה מחכה וסופרת רק אחרי שהראשונה נשמרה.
export async function assertColumnHasRoom(columnId, movingTaskId) {
  const [column] = await prisma.$queryRaw`
    SELECT "name", "wipLimit" FROM "board_columns" WHERE "id" = ${columnId} FOR UPDATE`;
  if (!column?.wipLimit) return;

  const currentCount = await prisma.task.count({
    where: { columnId, archived: false, id: movingTaskId ? { not: movingTaskId } : undefined },
  });
  if (currentCount >= column.wipLimit) {
    throw conflict(`"${column.name}" is at its WIP limit (${column.wipLimit})`);
  }
}

// מעדכן את אחוז ההתקדמות של הפרויקט: כמה מהמשימות שלו הושלמו.
export async function refreshProjectProgress(projectId) {
  const [total, done] = await Promise.all([
    prisma.task.count({ where: { projectId, archived: false } }),
    prisma.task.count({ where: { projectId, archived: false, completedAt: { not: null } } }),
  ]);
  await prisma.project.update({
    where: { id: projectId },
    data: { progress: total === 0 ? 0 : Math.round((done / total) * 100) },
  });
}
