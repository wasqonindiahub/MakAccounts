import 'dotenv/config';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { createExpressApp } from './server/app.ts';
import { startDailyBackupScheduler } from './server/backup.ts';
import { isGoogleServiceAccountConfigured } from './server/db.ts';
import { useGoogleSystemStore } from './server/store.ts';
import { getActiveFyConfig } from './src/shared/constants.ts';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = await createExpressApp();
  startDailyBackupScheduler();

  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    const fy = getActiveFyConfig();
    console.log(
      `[MAKAccounts] Server running on http://0.0.0.0:${PORT} (${IS_PROD ? 'production' : 'development'})`
    );
    console.log(`[MAKAccounts] Financial Year: ${fy.label} (${fy.monthCount} months)`);
    console.log(
      `[MAKAccounts] System Vault: ${useGoogleSystemStore() ? 'Google Sheets (GOOGLE_SYSTEM_SPREADSHEET_ID active)' : 'Local SQLite (data/makaccounts.db)'}`
    );
    console.log(
      `[MAKAccounts] Google Service Account: ${isGoogleServiceAccountConfigured() ? 'Configured' : 'Not configured'}`
    );
  });
}

startServer().catch((err) => {
  console.error('[MAKAccounts] Fatal startup error:', err);
  process.exit(1);
});
