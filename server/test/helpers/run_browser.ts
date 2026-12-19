import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const testDir = path.resolve(import.meta.dirname, '..');
const rootDir = path.resolve(testDir, '../..');
const browserFiles = fs
  .readdirSync(testDir)
  .filter((f) => f.endsWith('_browser_real.test.ts'))
  .sort()
  .map((f) => path.join('test', f));

if (browserFiles.length === 0) {
  console.error('No browser test files were discovered.');
  process.exit(1);
}

console.log('='.repeat(80));
console.log('SkoolSys 2.0: Sequential Playwright Browser E2E Runner');
console.log(`Working Dir: ${rootDir}`);
console.log(`Discovered Browser Test Suites (${browserFiles.length}):`);
browserFiles.forEach((f, idx) => {
  console.log(`  [${String(idx + 1).padStart(2, '0')}] ${f}`);
});
console.log('='.repeat(80));

const require = createRequire(import.meta.url);
const tsxCli = path.join(path.dirname(require.resolve('tsx')), 'cli.mjs');
let failedSuites = 0;

for (const file of browserFiles) {
  console.log(`\n>>> Running Browser Suite: ${file}`);
  const res = spawnSync(process.execPath, [tsxCli, '--test', '--test-reporter=spec', file], {
    stdio: 'inherit',
    cwd: path.resolve(testDir, '..')
  });
  if ((res.status ?? 1) !== 0) {
    console.error(`\n❌ Browser suite failed: ${file}`);
    if (res.error) console.error(res.error.message);
    if (res.signal) console.error('Browser test process terminated by signal:', res.signal);
    failedSuites++;
  }
}

if (failedSuites > 0) {
  console.error(`\n${failedSuites} of ${browserFiles.length} Playwright browser suites failed.`);
  process.exitCode = 1;
} else {
  console.log('\n✅ All Playwright Browser E2E Suites Passed!');
}
