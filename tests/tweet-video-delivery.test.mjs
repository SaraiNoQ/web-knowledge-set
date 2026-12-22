import assert from 'node:assert/strict';
import test from 'node:test';
import { activationDiagnostic, checkVideoAcceptance, cronEntry, mergeWorkerCron, verifyVideoHealth, workerOutcome } from '../scripts/configure-tweet-video-worker.mjs';
test('video background schedule is idempotent and preserves unrelated user jobs', () => {
  const entry = cronEntry('/opt/node/bin/node', '/srv/worker/server/tweet-video-worker.js', '/srv/worker/config.json');
  const first = mergeWorkerCron('5 0 * * * /usr/bin/true\n', entry);
  assert.equal(mergeWorkerCron(first, entry), first);
  assert.match(first, /^5 0 \* \* \* \/usr\/bin\/true\n/u);
  assert.equal(first.split('# zhiye-tweet-video-worker').length, 2);
  assert.throws(() => cronEntry('/tmp/a;uname', '/srv/worker.js', '/srv/config.json'));
});

test('authenticated health diagnostics record only the phase and status', async () => {
  const privateValue = 'private-test-value';
  await assert.rejects(
    verifyVideoHealth({ token: privateValue }, async () => new Response(privateValue, { status: 401 })),
    error => {
      assert.deepEqual(activationDiagnostic(error), { phase: 'authenticated-health', httpStatus: 401 });
      return true;
    },
  );
  await assert.rejects(
    verifyVideoHealth({ token: privateValue }, async () => { throw new Error(privateValue); }),
    error => {
      assert.deepEqual(activationDiagnostic(error), { phase: 'authenticated-health' });
      return true;
    },
  );
  await verifyVideoHealth({ token: privateValue }, async () => Response.json({ ok: true }));
});

test('live acceptance preserves the original phase when cleanup also fails', async () => {
  const operations = [];
  await assert.rejects(
    checkVideoAcceptance('live-download', () => {
      operations.push('process');
      return { status: 'failed', errorCode: 'VIDEO_DOWNLOAD_FAILED' };
    }, () => {
      operations.push('verify');
      throw new Error('private verification details');
    }, () => {
      operations.push('cleanup');
      throw new Error('private cleanup details');
    }),
    error => {
      assert.deepEqual(activationDiagnostic(error), { phase: 'live-download-verify', cleanup: 'failed' });
      return true;
    },
  );
  assert.deepEqual(operations, ['process', 'verify', 'cleanup']);
});

test('live acceptance identifies cleanup failure and allowlists known worker error codes', async () => {
  const classify = (operation, expected) => () => assert.rejects(operation, error => {
    assert.deepEqual(activationDiagnostic(error), expected);
    return true;
  });
  await classify(
    checkVideoAcceptance('live-budget', () => ({ status: 'skipped' }), () => {}, () => { throw new Error('private cleanup output'); }),
    { phase: 'live-budget-cleanup' },
  )();
  await classify(
    checkVideoAcceptance('live-download', () => { throw Object.assign(new Error('private worker output'), { code: 'VIDEO_COMPLETION_FAILED' }); }, () => {}, () => {}),
    { phase: 'live-download-process', workerCode: 'VIDEO_COMPLETION_FAILED' },
  )();
  await classify(
    checkVideoAcceptance('live-download', () => { throw Object.assign(new Error('private worker output'), { code: 'PRIVATE' }); }, () => {}, () => {}),
    { phase: 'live-download-process' },
  )();
});

test('video acceptance evidence preserves stage and HTTP status but excludes provider output', () => {
  assert.deepEqual(workerOutcome({ status: 'failed', errorCode: 'VIDEO_METADATA_ACCESS_DENIED', diagnostic: {
    stage: 'metadata', httpStatus: 403, metadataProvider: 'x-api-v2', body: 'private',
  } }), { workerStatus: 'failed', workerCode: 'VIDEO_METADATA_ACCESS_DENIED', workerStage: 'metadata', upstreamStatus: 403, metadataProvider: 'x-api-v2' });
  assert.deepEqual(workerOutcome({ diagnostic: { stage: 'private', httpStatus: 999, metadataProvider: 'secret' } }), {});
});
