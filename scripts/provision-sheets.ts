/**
 * One-time / Admin CLI provisioning script for MAKAccounts.
 * Usage: npm run provision
 */
import 'dotenv/config';
import { isGoogleServiceAccountConfigured } from '../server/db.ts';
import { store, useGoogleSystemStore } from '../server/store.ts';
import { provisionAccountSheet, runAccountHealthCheck } from '../server/sheets/sheetEngine.ts';

async function main() {
  await store.init();
  const accounts = await store.listAccounts();
  console.log(`\nMAKAccounts Provisioning Tool`);
  console.log(
    `Google Service Account configured: ${isGoogleServiceAccountConfigured() ? 'YES' : 'NO (local ledger mode)'}`
  );
  console.log(
    `System data backend: ${useGoogleSystemStore() ? 'Google System Spreadsheet' : 'Local SQLite'}`
  );
  console.log(`Accounts found: ${accounts.map((a) => `${a.code} (${a.display_name})`).join(', ')}\n`);

  for (const acc of accounts) {
    console.log(`Provisioning ${acc.code} — ${acc.display_name}...`);
    const res = await provisionAccountSheet(acc.code, { id: null, username: 'cli-provision' });
    console.log(`  Mode: ${res.mode}`);
    console.log(`  Tabs created: ${res.tabsCreated}`);
    if (res.spreadsheetUrl) {
      console.log(`  Spreadsheet URL: ${res.spreadsheetUrl}`);
    }
    const health = await runAccountHealthCheck(acc.code);
    console.log(
      `  Health check across 13 months: ${health.overallOk ? 'PASS (all 13 months OK)' : 'ISSUES FOUND'}\n`
    );
  }

  console.log('Provisioning complete.');
}

main().catch((err) => {
  console.error('Provisioning failed:', err);
  process.exit(1);
});
