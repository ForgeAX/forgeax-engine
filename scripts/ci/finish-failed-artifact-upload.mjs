import { subscribe } from 'node:diagnostics_channel';
import { writeSync } from 'node:fs';
import process from 'node:process';
import { observeFinalization } from './recover-finalized-artifact.mjs';

// Bound the first metadata request at both ends of the blob upload. Later
// attempts retain the uploader's recovery window and must confirm the artifact.
const metadataTimeout = Number(process.env.FORGEAX_ARTIFACT_METADATA_TIMEOUT_MS);
if (Number.isSafeInteger(metadataTimeout) && metadataTimeout > 0) {
  const service = '/twirp/github.actions.results.api.v1.ArtifactService/';
  const paths = new Set([`${service}CreateArtifact`, `${service}FinalizeArtifact`]);
  subscribe('http.client.request.created', ({ request }) => {
    if (request.method !== 'POST' || !paths.has(request.path)) return;
    if (request.path === `${service}FinalizeArtifact`)
      observeFinalization(request, process.env.FORGEAX_ARTIFACT_RECEIPT);
    const timeout = setTimeout(() => {
      const error = Object.assign(new Error('Artifact metadata deadline exceeded'), {
        code: 'ETIMEDOUT',
      });
      request.destroy(error);
    }, metadataTimeout).unref();
    request.once('close', () => clearTimeout(timeout));
  });
}

// The uploader sets its final exit code before its network handles may close.
// Let its diagnostics flush, then release the runner so the next attempt can start.
let failedAt;
setInterval(() => {
  const exitCode = Number(process.exitCode ?? 0);
  if (exitCode === 0) {
    failedAt = undefined;
    return;
  }
  const now = performance.now();
  failedAt ??= now;
  if (now - failedAt < 5_000) return;
  try {
    writeSync(2, '[artifact-upload] Failed attempt still running after 5 seconds; exiting.\n');
  } finally {
    process.exit(exitCode);
  }
}, 1_000).unref();
