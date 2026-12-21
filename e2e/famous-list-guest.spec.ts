import { expect, test } from '@playwright/test';

test('guests can save a famous list idea privately and revisit it', async ({ page }) => {
  await page.goto('/bucket-lists/will-smith');
  await expect(page.getByText(/Guest saves stay in this browser/)).toBeVisible();
  const save = page.getByRole('button', { name: 'Add Skydive in Dubai to my bucket list' });
  await save.click();
  const added = page.getByText('Added to your bucket list', { exact: false });
  await expect(added).toHaveCount(1);
  await page.reload();
  await expect(added).toHaveCount(1);
  await expect(save).toHaveCount(0);
  await page.getByRole('link', { name: 'View my bucket list' }).click();
  await expect(page.getByRole('button', { name: 'Mark Skydive in Dubai as lived' })).toHaveCount(1);
});
