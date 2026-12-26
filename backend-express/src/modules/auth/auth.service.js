// לוגיקת ההתחברות.
// חלקים עיקריים: הרשמה, כניסה ונעילת חשבון, רענון ויציאה, שינוי ואיפוס סיסמה, הנפקת אסימונים.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { config } from '../../config.js';
import { inTransaction, prisma } from '../../db.js';
import { badRequest, conflict, unauthorized } from '../../utils/httpError.js';
import { slugify } from '../../utils/slugify.js';
import { sendPasswordResetLink } from '../../utils/mailer.js';
import { recordAudit } from '../audit-log/audit-log.service.js';

const PASSWORD_SALT_ROUNDS = 12;
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
// שתי לשוניות יכולות לשלוח את אותו אסימון רענון כמעט יחד. שימוש חוזר בתוך
// החלון הזה רק נדחה; אחריו הוא נחשב לסימן שהאסימון נגנב.
const REFRESH_REUSE_GRACE_MS = 10 * 1000;
const SIGN_IN_FAILED = 'Invalid email or password, or the account is temporarily locked';
// סיסמה מוצפנת שאף אחד לא מכיר, להשוואה כשהאימייל לא קיים.
const UNKNOWN_USER_HASH = bcrypt.hashSync(randomBytes(16).toString('hex'), PASSWORD_SALT_ROUNDS);
const AVATAR_COLORS = ['#2563EB', '#7C3AED', '#DB2777', '#059669', '#D97706', '#DC2626'];

// בוחר צבע אקראי לאווטאר.
const randomAvatarColor = () => AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];

// גיבוב לאסימונים אקראיים וארוכים. bcrypt מתאים לסיסמאות, אבל הוא קורא רק את
// 72 הבתים הראשונים, ואסימון JWT ארוך מזה.
const hashToken = (token) => createHash('sha256').update(token).digest('hex');

// הרשמה: יוצר ארגון חדש ואת המשתמש הראשון שלו כמנהל הארגון.
export async function signUp(dto) {
  const existingUser = await prisma.user.findUnique({ where: { email: dto.email } });
  if (existingUser) {
    throw conflict('An account with this email already exists');
  }

  // "Nimbus Digital" -> "nimbus-digital", ואם תפוס אז "nimbus-digital-2".
  const baseSlug = slugify(dto.organizationName) || 'organization';
  let slug = baseSlug;
  let suffix = 1;
  while (await prisma.organization.findUnique({ where: { slug } })) {
    suffix += 1;
    slug = `${baseSlug}-${suffix}`;
  }

  const [employeeRole, orgAdminRole] = await Promise.all([
    prisma.role.findUniqueOrThrow({ where: { name: 'EMPLOYEE' } }),
    prisma.role.findUniqueOrThrow({ where: { name: 'ORG_ADMIN' } }),
  ]);
  const passwordHash = await bcrypt.hash(dto.password, PASSWORD_SALT_ROUNDS);

  // שתי השורות או אף אחת.
  const { user, organization } = await prisma.$transaction(async (tx) => {
    const organization = await tx.organization.create({
      data: { name: dto.organizationName, slug },
    });
    const user = await tx.user.create({
      data: {
        organizationId: organization.id,
        firstName: dto.firstName,
        lastName: dto.lastName,
        email: dto.email,
        passwordHash,
        defaultRole: 'ORG_ADMIN',
        title: 'Organization Administrator',
        avatarColor: randomAvatarColor(),
        roles: {
          create: [
            { roleId: employeeRole.id, organizationId: organization.id },
            { roleId: orgAdminRole.id, organizationId: organization.id },
          ],
        },
      },
    });
    return { user, organization };
  });

  await recordAudit({
    organizationId: organization.id,
    actorId: user.id,
    action: 'ORGANIZATION_CREATED',
    entityType: 'Organization',
    entityId: organization.id,
  });
  await recordAudit({
    organizationId: organization.id,
    actorId: user.id,
    action: 'USER_SIGNED_UP',
    entityType: 'User',
    entityId: user.id,
  });

  return issueSession(user.id, user.email, organization.id, ['EMPLOYEE', 'ORG_ADMIN']);
}

// הרשמה לארגון קיים כעובד.
export async function joinOrganization(dto) {
  const existingUser = await prisma.user.findUnique({ where: { email: dto.email } });
  if (existingUser) {
    throw conflict('An account with this email already exists');
  }

  const organization = await prisma.organization.findUnique({ where: { slug: dto.organizationSlug } });
  if (!organization || organization.status !== 'ACTIVE') {
    throw badRequest('This organization is not available to join');
  }

  const employeeRole = await prisma.role.findUniqueOrThrow({ where: { name: 'EMPLOYEE' } });
  const passwordHash = await bcrypt.hash(dto.password, PASSWORD_SALT_ROUNDS);

  const user = await prisma.user.create({
    data: {
      organizationId: organization.id,
      firstName: dto.firstName,
      lastName: dto.lastName,
      email: dto.email,
      passwordHash,
      title: 'Team Member',
      avatarColor: randomAvatarColor(),
      roles: { create: [{ roleId: employeeRole.id, organizationId: organization.id }] },
    },
  });

  await recordAudit({
    organizationId: organization.id,
    actorId: user.id,
    action: 'USER_JOINED_ORGANIZATION',
    entityType: 'User',
    entityId: user.id,
  });

  return issueSession(user.id, user.email, organization.id, ['EMPLOYEE']);
}

// כניסה: בודק סיסמה, מטפל בנעילה ומנפיק אסימונים.
export async function signIn(dto) {
  const user = await prisma.user.findUnique({
    where: { email: dto.email },
    include: { roles: { include: { role: true } } },
  });

  // משווים סיסמה גם כשהאימייל לא קיים או כשהחשבון נעול, כדי שזמן התשובה לא יסגיר את זה.
  const passwordMatches = await bcrypt.compare(dto.password, user?.passwordHash ?? UNKNOWN_USER_HASH);
  const locked = Boolean(user?.lockedUntil && user.lockedUntil > new Date());

  if (!user || locked || !passwordMatches) {
    // נועלים את החשבון ל-15 דקות אחרי 5 סיסמאות שגויות ברצף.
    if (user && !locked) {
      const { failedLoginAttempts } = await prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: { increment: 1 } },
      });
      if (failedLoginAttempts >= MAX_FAILED_LOGIN_ATTEMPTS) {
        await prisma.user.update({ where: { id: user.id }, data: { lockedUntil: new Date(Date.now() + LOGIN_LOCK_MS) } });
      }
    }
    // אותה הודעה בכל המקרים, כדי שאי אפשר יהיה לגלות כך אילו חשבונות קיימים.
    throw unauthorized(SIGN_IN_FAILED);
  }
  if (user.status !== 'ACTIVE') {
    throw unauthorized('This account is not active');
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { lastActiveAt: new Date(), failedLoginAttempts: 0, lockedUntil: null },
  });
  await recordAudit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'USER_SIGNED_IN',
    entityType: 'User',
    entityId: user.id,
  });

  return issueSession(
    user.id,
    user.email,
    user.organizationId,
    user.roles.map((r) => r.role.name),
  );
}

// מחליף אסימון רענון תקף בזוג אסימונים חדש.
export async function refresh(refreshToken) {
  let payload;
  try {
    payload = jwt.verify(refreshToken, config.jwt.refreshSecret);
  } catch {
    throw unauthorized('Invalid or expired refresh token');
  }

  const stored = await prisma.refreshToken.findUnique({ where: { id: payload.jti } });
  if (!stored || stored.userId !== payload.sub || stored.tokenHash !== hashToken(refreshToken)) {
    throw unauthorized('Invalid or expired refresh token');
  }
  if (stored.revokedAt) {
    // אסימון שכבר הוחלף חזר: או שהמשתמש או שגנב מחזיק עותק ישן. מנתקים את
    // כל השרשרת של אותה כניסה. מכשירים אחרים של המשתמש לא מושפעים.
    if (Date.now() - stored.revokedAt.getTime() > REFRESH_REUSE_GRACE_MS) {
      await prisma.refreshToken.updateMany({
        where: { familyId: stored.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    throw unauthorized('Invalid or expired refresh token');
  }
  if (stored.expiresAt < new Date()) {
    throw unauthorized('Invalid or expired refresh token');
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    include: { roles: { include: { role: true } } },
  });
  if (!user || user.status !== 'ACTIVE') {
    throw unauthorized('Account is no longer active');
  }

  return inTransaction(async () => {
    // התנאי revokedAt: null בתוך העדכון עצמו: משתי בקשות באותו רגע רק אחת מצליחה.
    const { count } = await prisma.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (count === 0) throw unauthorized('Invalid or expired refresh token');

    return issueSession(
      user.id,
      user.email,
      user.organizationId,
      user.roles.map((r) => r.role.name),
      stored.familyId,
    );
  });
}

// יציאה: מבטל את אסימון הרענון.
export async function logout(refreshToken) {
  try {
    const payload = jwt.verify(refreshToken, config.jwt.refreshSecret);
    await prisma.refreshToken.updateMany({
      where: { id: payload.jti, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  } catch {
    // כבר לא תקף או שפג - יציאה מצליחה בכל מקרה.
  }
}

// שינוי סיסמה למשתמש מחובר, וביטול שאר החיבורים שלו.
export async function changePassword(actor, dto) {
  const user = await prisma.user.findUnique({ where: { id: actor.userId } });
  if (!user || !(await bcrypt.compare(dto.currentPassword, user.passwordHash))) {
    throw badRequest('Current password is incorrect');
  }
  if (dto.currentPassword === dto.newPassword) {
    throw badRequest('The new password must be different from the current one');
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash: await bcrypt.hash(dto.newPassword, PASSWORD_SALT_ROUNDS) },
  });
  await revokeAllSessions(user.id);
  await recordAudit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'PASSWORD_CHANGED',
    entityType: 'User',
    entityId: user.id,
  });

  return issueSession(user.id, user.email, user.organizationId, actor.roles);
}

// מבטל את כל אסימוני הרענון של משתמש.
export async function revokeAllSessions(userId) {
  await prisma.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

// יוצר אסימון חד-פעמי לאיפוס סיסמה ושולח אותו רק לבעל האימייל.
// לא מחזיר כלום, כדי לא לחשוף אם האימייל קיים.
export async function forgotPassword(dto) {
  const user = await prisma.user.findUnique({ where: { email: dto.email } });
  if (!user) return;

  const rawToken = randomBytes(32).toString('hex');
  await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordResetTokenHash: hashToken(rawToken),
      passwordResetExpiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
    },
  });

  sendPasswordResetLink(user.email, `${user.id}.${rawToken}`);
}

// קובע סיסמה חדשה לפי אסימון האיפוס.
export async function resetPassword(dto) {
  const [userId, rawToken] = dto.token.split('.');
  if (!userId || !rawToken) {
    throw badRequest('Invalid reset token');
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (
    !user ||
    !user.passwordResetTokenHash ||
    !user.passwordResetExpiresAt ||
    user.passwordResetExpiresAt < new Date() ||
    user.passwordResetTokenHash !== hashToken(rawToken)
  ) {
    throw badRequest('Invalid or expired reset token');
  }

  const passwordHash = await bcrypt.hash(dto.newPassword, PASSWORD_SALT_ROUNDS);
  await inTransaction(async () => {
    // האסימון הוא חלק מהתנאי, ולכן הוא עובד פעם אחת גם אם נשלח פעמיים יחד.
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, passwordResetTokenHash: user.passwordResetTokenHash },
      data: {
        passwordHash,
        passwordResetTokenHash: null,
        passwordResetExpiresAt: null,
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    });
    if (count === 0) throw badRequest('Invalid or expired reset token');

    // מי שהיה מחובר עם הסיסמה הישנה צריך להתחבר מחדש.
    await revokeAllSessions(user.id);
    await recordAudit({
      organizationId: user.organizationId,
      actorId: user.id,
      action: 'PASSWORD_RESET',
      entityType: 'User',
      entityId: user.id,
    });
  });
}

// מנפיק אסימון גישה ואסימון רענון. כניסה חדשה פותחת משפחה חדשה, ורענון ממשיך את הקיימת.
async function issueSession(userId, email, organizationId, roles, familyId = randomUUID()) {
  const accessToken = jwt.sign({ sub: userId, email, organizationId, roles }, config.jwt.accessSecret, {
    expiresIn: config.jwt.accessTtl,
  });

  const id = randomUUID();
  const refreshToken = jwt.sign({ sub: userId, jti: id }, config.jwt.refreshSecret, {
    expiresIn: config.jwt.refreshTtl,
  });
  await prisma.refreshToken.create({
    data: { id, userId, familyId, tokenHash: hashToken(refreshToken), expiresAt: refreshExpiryDate() },
  });

  return { accessToken, refreshToken };
}

// מחשב את תאריך התפוגה של אסימון הרענון.
function refreshExpiryDate() {
  const match = /^(\d+)([smhd])$/.exec(config.jwt.refreshTtl);
  const amount = match ? Number(match[1]) : 7;
  const unitMs = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return new Date(Date.now() + amount * unitMs[match ? match[2] : 'd']);
}
