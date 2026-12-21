import { spawnSync, execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const testDir = path.resolve(import.meta.dirname, '..');
const rootDir = path.resolve(testDir, '../..');
const files = fs
  .readdirSync(testDir)
  .filter((f) => f.endsWith('.test.ts') && !f.includes('_browser_'))
  .sort()
  .map((f) => path.join('test', f));

if (files.length === 0) {
  console.error('No backend test files were discovered.');
  process.exit(1);
}

let commitHash = 'N/A';
try {
  commitHash = execSync('git rev-parse HEAD', { cwd: rootDir, encoding: 'utf8' }).trim();
} catch {}

console.log('='.repeat(80));
console.log('SkoolSys 2.0 PR-004: Server & Unit Test Suite Execution');
console.log(`Commit Hash: ${commitHash}`);
console.log(`Working Dir: ${rootDir}`);
console.log(`Discovered Backend Test Files (${files.length} suites):`);
files.forEach((f, idx) => {
  console.log(`  [${String(idx + 1).padStart(2, '0')}] ${f}`);
});
console.log('='.repeat(80));

const require = createRequire(import.meta.url);
const tsxCli = path.join(path.dirname(require.resolve('tsx')), 'cli.mjs');

const res = spawnSync(process.execPath, [tsxCli, '--test', ...files], {
  stdio: 'inherit',
  cwd: path.resolve(testDir, '..')
});

if (res.error) console.error('Could not start backend tests:', res.error.message);
if (res.signal) console.error('Backend tests terminated by signal:', res.signal);
process.exit(res.status ?? 1);
