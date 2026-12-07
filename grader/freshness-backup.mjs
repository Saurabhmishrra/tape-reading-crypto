import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repository = 'Saurabhmishrra/tape-reading-crypto';
const remote = `https://github.com/${repository}.git`;
const checkout = resolve(process.argv[2] ?? '.');
const env = { ...process.env, GH_PROMPT_DISABLED: '1', PYTHONDONTWRITEBYTECODE: '1' };
const minute = 60_000;
let lastAttempt = 0;
let previousNote = '';

async function gh(args) {
  return JSON.parse((await run('gh', args, { env, timeout: 20_000 })).stdout);
}

function note(message) {
  if (message === previousNote) return;
  previousNote = message;
  console.log(new Date().toISOString(), message);
}

async function localGrade() {
  const folder = await mkdtemp(join(tmpdir(), 'tape-grader-'));
  const options = { cwd: checkout, env, timeout: 35_000 };
  try {
    await run('git', ['clone', '-q', '--depth=1', '--branch=data', '--single-branch', remote, folder], options);
    const { stdout } = await run('git', ['-C', folder, 'rev-parse', 'HEAD'], options);
    await run(join(checkout, '.venv/bin/python'), ['-m', 'grader.run', '--data-dir', folder,
      '--max-seconds', '210', '--fast'], { ...options, timeout: 245_000 });
    await run('sh', ['grader/publish.sh', folder, remote, 'data'],
      { ...options, env: { ...env, DATA_BASE_SHA: stdout.trim() } });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function check() {
  const file = await gh(['api', `repos/${repository}/contents/meta.json?ref=data`]);
  const meta = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
  const now = Date.now();
  const publication = Math.min(meta.run_ended_ms, (meta.watermark_ms ?? 0) + minute);
  if (Number.isFinite(publication) && now - publication < 7 * minute) {
    note('The published grader has current candles and results.');
    return;
  }
  const recent = await gh(['run', 'list', '--repo', repository, '--workflow', 'grade.yml',
    '--limit', '6', '--json', 'status,createdAt']);
  const started = recent.some(job => job.status === 'in_progress' && now - Date.parse(job.createdAt) < 4 * minute);
  if (started && now - publication < 11 * minute) {
    note('A hosted grader is actively running.');
    return;
  }
  if (now - lastAttempt < 4 * minute) return;
  lastAttempt = now;
  note('Running the grader locally because the published data is late.');
  await localGrade();
  note('Published a fresh local grader bundle.');
}

const info = await gh(['repo', 'view', repository, '--json', 'isPrivate,defaultBranchRef']);
if (info.isPrivate || info.defaultBranchRef.name !== 'main') throw new Error('Backup requires the expected public repository');
if (process.argv.includes('--check')) {
  console.log('Backup can read the expected public repository.');
} else {
  while (true) {
    try { await check(); }
    catch (error) {
      // A concurrent publication rejects the lease. The next check reads the winner.
      note(`Grader check failed: ${error.stderr?.trim() || error.message}`);
    }
    await setTimeout(minute);
  }
}
