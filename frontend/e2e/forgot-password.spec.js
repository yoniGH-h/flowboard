import { test, expect } from '@playwright/test';

// מסך "שכחתי סיסמה": אותה הודעה לאימייל קיים ולא קיים, ובלי קישור איפוס על המסך.
for (const email of ['daniel.cho@nimbusdigital.io', 'nobody@example.test']) {
  test(`forgot password shows a neutral message for ${email}`, async ({ page }) => {
    await page.goto('/forgot-password');
    await page.getByLabel('Email address').fill(email);
    await page.getByRole('button', { name: 'Send reset link' }).click();
    await expect(page.getByText('you will receive a password reset link')).toBeVisible();
    await expect(page.locator('a[href*="token="]')).toHaveCount(0);
  });
}
