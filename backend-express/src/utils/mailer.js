// שליחת קישור לאיפוס סיסמה.

import { config } from '../config.js';

// אין עדיין שירות מייל. בפיתוח מקומי הקישור נכתב ללוג של השרת, שרק מי שמריץ אותו
// רואה. בסביבת production הקישור לא נכתב לשום מקום, רק אזהרה.
export function sendPasswordResetLink(email, token) {
  if (config.isProduction) {
    console.warn('Password reset requested, but no email service is configured. Nothing was sent.');
    return;
  }
  const link = `${config.corsOrigins[0]}/reset-password?token=${encodeURIComponent(token)}`;
  console.log(`Password reset link for ${email}: ${link}`);
}
