import dotenv from 'dotenv';
dotenv.config();

import { createApp } from './app.js';
import { getJwtSecret } from './middleware/auth.js';
import { validateGoogleAuthConfig } from './config/authConfig.js';
import { startBackupScheduler } from './services/backupManagerService.js';

// Strict Startup Verification: Fail fast if security configuration is missing or weak
try {
  getJwtSecret();
  validateGoogleAuthConfig();
} catch (err: any) {
  console.error('\n❌ SERVER STARTUP HALTED DUE TO SECURITY POLICY:');
  console.error(err.message);
  console.error('Please check JWT_SECRET (>= 32 chars) and Google Auth settings in your environment.\n');
  process.exit(1);
}

const app = createApp();

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`🚀 SkoolSys API Server running on http://localhost:${PORT}`);
  console.log(`📡 Ready for local school network & PWA clients`);
  startBackupScheduler();
});
