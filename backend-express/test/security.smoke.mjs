// בדיקות אבטחה ומקביליות: איפוס סיסמה, רענון החיבור, מגבלת WIP והתקדמות הפרויקט.
// רצות מול מסד עם נתוני דמו (DATABASE_URL). לא צריך שרת פועל: האפליקציה עולה כאן על פורט פנוי.
// שימוש: npm run test:security
process.env.RATE_LIMIT = 'off';
import 'dotenv/config';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

const { app } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { prisma } = await import('../src/db.js');
const automation = await import('../src/modules/automation-rules/automation-rules.service.js');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}\n       ${error.message}`);
  }
}

const server = app.listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/api`;

// שולח בקשה ומחזיר סטטוס, גוף, ואת אסימון הרענון מהעוגייה.
async function call(method, path, { body, token, cookie } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
      ...(cookie && { cookie: `flowboard_refresh=${cookie}` }),
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  const setCookie = res.headers.get('set-cookie') ?? '';
  return {
    status: res.status,
    body: text ? JSON.parse(text) : null,
    refresh: /flowboard_refresh=([^;]+)/.exec(setCookie)?.[1],
  };
}

// בלי שירות מייל, קישור האיפוס נכתב ללוג של השרת. כאן תופסים אותו משם.
async function requestReset(email) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const res = await call('POST', '/auth/forgot-password', { body: { email } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const token = /reset-password\?token=(\S+)/.exec(lines.join('\n'))?.[1];
    return { ...res, token: token && decodeURIComponent(token) };
  } finally {
    console.log = original;
  }
}

const stamp = Date.now();
const email = `security-${stamp}@example.test`;
const signIn = (password, address = email) => call('POST', '/auth/sign-in', { body: { email: address, password } });

const owner = await call('POST', '/auth/sign-up', {
  body: { firstName: 'Sec', lastName: 'Test', email, password: 'password123', organizationName: `Security ${stamp}` },
});
assert.equal(owner.status, 201);
const token = owner.body.accessToken;
const userId = jwt.decode(token).sub;

console.log('Password reset');
await check('the answer is the same for a known and an unknown email, with no token in it', async () => {
  const known = await requestReset(email);
  const unknown = await requestReset(`nobody-${stamp}@example.test`);
  assert.deepEqual(known.body, unknown.body);
  assert.equal(known.status, unknown.status);
  assert.ok(!JSON.stringify(known.body).includes(userId), 'the response contains the reset token');
});
await check('asking for a reset does not sign the user out', async () => {
  const session = await signIn('password123');
  await requestReset(email);
  assert.equal((await call('POST', '/auth/refresh', { body: {}, cookie: session.refresh })).status, 200);
});
await check('a successful reset ends every open session, and the link works once', async () => {
  const session = await signIn('password123');
  const { token: resetToken } = await requestReset(email);
  assert.ok(resetToken, 'no reset link in the server log');
  const body = { token: resetToken, newPassword: 'changed12345' };
  const results = await Promise.all([1, 2].map(() => call('POST', '/auth/reset-password', { body })));
  assert.deepEqual(results.map((r) => r.status).sort(), [204, 400]);
  assert.equal((await call('POST', '/auth/refresh', { body: {}, cookie: session.refresh })).status, 401);
  assert.equal((await signIn('password123')).status, 401);
  assert.equal((await signIn('changed12345')).status, 200);
});

console.log('Sign in');
await check('a locked account and an unknown email give the same answer', async () => {
  for (let i = 0; i < 5; i += 1) await signIn('wrong-password');
  const locked = await signIn('changed12345');
  const unknown = await signIn('changed12345', `nobody-${stamp}@example.test`);
  assert.equal(locked.status, 401);
  assert.equal(locked.body.message, unknown.body.message);
  await prisma.user.update({ where: { id: userId }, data: { lockedUntil: null, failedLoginAttempts: 0 } });
});

console.log('Refresh token');
await check('the refresh token is only in the httpOnly cookie', async () => {
  const session = await signIn('changed12345');
  assert.ok(session.refresh);
  assert.equal(session.body.refreshToken, undefined);
});
await check('two refreshes at the same moment: only one wins', async () => {
  const session = await signIn('changed12345');
  const results = await Promise.all([1, 2, 3].map(() => call('POST', '/auth/refresh', { body: {}, cookie: session.refresh })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401, 401]);
});
await check('using an old refresh token again ends that session, but not other devices', async () => {
  const stolen = await signIn('changed12345');
  const otherDevice = await signIn('changed12345');
  const next = await call('POST', '/auth/refresh', { body: {}, cookie: stolen.refresh });
  assert.equal(next.status, 200);
  // מזיזים את הביטול אחורה בזמן, אל מעבר לחלון החסד של שתי לשוניות.
  await prisma.refreshToken.update({
    where: { id: jwt.decode(stolen.refresh).jti },
    data: { revokedAt: new Date(Date.now() - 60_000) },
  });
  assert.equal((await call('POST', '/auth/refresh', { body: {}, cookie: stolen.refresh })).status, 401);
  assert.equal((await call('POST', '/auth/refresh', { body: {}, cookie: next.refresh })).status, 401);
  assert.equal((await call('POST', '/auth/refresh', { body: {}, cookie: otherDevice.refresh })).status, 200);
});

console.log('Board');
const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString();
const project = (
  await call('POST', '/projects', {
    token,
    body: { name: `WIP ${stamp}`, description: 'x', managerId: userId, startDate: day(0), targetDate: day(30) },
  })
).body;
const columns = await prisma.boardColumn.findMany({ where: { board: { projectId: project.id } }, orderBy: { order: 'asc' } });
const byCategory = (category) => columns.find((c) => c.category === category);
const newTask = (columnId, title) => call('POST', '/tasks', { token, body: { projectId: project.id, columnId, title } });
const move = (id, columnId) => call('PATCH', `/tasks/${id}/move`, { token, body: { columnId } });
const countIn = (columnId) => prisma.task.count({ where: { columnId, archived: false } });
const start = byCategory('TODO') ?? columns[0];
const review = byCategory('REVIEW');
await prisma.boardColumn.update({ where: { id: review.id }, data: { wipLimit: 1 } });
const tasks = [];
for (let i = 0; i < 4; i += 1) tasks.push((await newTask(start.id, `Task ${i}`)).body);

await check('four moves at once into a column with a WIP limit of 1: one succeeds', async () => {
  const results = await Promise.all(tasks.map((t) => move(t.id, review.id)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
  assert.equal(await countIn(review.id), 1);
});
await check('creating a task in a full column is refused too', async () => {
  assert.equal((await newTask(review.id, 'One too many')).status, 409);
});
await check('an automation rule respects the WIP limit too', async () => {
  const waiting = await prisma.task.findFirst({ where: { projectId: project.id, columnId: start.id } });
  const organizationId = jwt.decode(token).organizationId;
  await prisma.automationRule.create({
    data: {
      organizationId,
      name: 'to review',
      trigger: { type: 'ALL_SUBTASKS_COMPLETED' },
      condition: {},
      action: { type: 'MOVE_TO_COLUMN' },
      enabled: true,
    },
  });
  const sub = await prisma.task.create({
    data: { projectId: project.id, columnId: byCategory('DONE').id, title: 'sub', description: '', creatorId: userId, parentTaskId: waiting.id, completedAt: new Date() },
  });
  await automation.handleSubtaskCompleted(waiting.id);
  assert.equal(await countIn(review.id), 1);
  assert.equal(await prisma.automationRuleExecution.count({ where: { taskId: waiting.id, status: 'FAILED' } }), 1);
  await prisma.task.delete({ where: { id: sub.id } });
});
await check('project progress follows the tasks', async () => {
  const progress = async () => (await call('GET', `/projects/${project.id}`, { token })).body.progress;
  const done = byCategory('DONE');
  const inStart = await prisma.task.findMany({ where: { projectId: project.id, columnId: start.id } });
  assert.equal((await move(inStart[0].id, done.id)).status, 200);
  assert.equal(await progress(), 25);
  assert.equal((await move(inStart[0].id, start.id)).status, 200);
  assert.equal(await progress(), 0);
});

// מוחק את הארגון שהבדיקה יצרה.
await prisma.task.deleteMany({ where: { projectId: project.id } });
await prisma.project.delete({ where: { id: project.id } });
await prisma.organization.delete({ where: { id: jwt.decode(token).organizationId } }).catch((e) => console.log(`cleanup: ${e.message}`));
server.close();
await prisma.$disconnect();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll security checks passed');
process.exit(failures ? 1 : 0);
