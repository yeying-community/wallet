// Node 24 can fail to deserialize test-runner messages from a child process
// during verbose wallet tests. Keep each file's Chrome mocks isolated, but
// let the child report directly to the terminal without runner IPC.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const files = readdirSync('tests')
  .filter(file => file.endsWith('.test.mjs') && file !== 'sync-service.test.mjs')
  .sort();
if (!files.length) throw new Error('No unit tests found');
const failed = [];
for (const file of files) {
  console.log('Running', file);
  const run = spawnSync(process.execPath, [
    '--test', '--test-force-exit', '--test-concurrency=1',
    '--experimental-test-isolation=none', 'tests/' + file
  ], { stdio: 'inherit' });
  if (run.error) throw run.error;
  if (run.signal) throw new Error(file + ' terminated by ' + run.signal);
  if (run.status !== 0) failed.push(file);
}
console.log(files.length - failed.length, 'of', files.length, 'unit test files passed');
if (failed.length) {
  console.error('Failed test files', failed);
  process.exitCode = 1;
}
