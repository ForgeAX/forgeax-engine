import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const archiveHash = /^sha256:[a-f0-9]{64}$/;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

// The v6 uploader sends a single JSON body on FinalizeArtifact after the blob
// upload has completed. Record only the archive identity submitted by that call.
export function observeFinalization(request, receiptPath) {
  if (!receiptPath) return;
  const write = request.write;
  request.write = function (chunk, ...args) {
    request.write = write;
    try {
      if (typeof chunk === 'string' && chunk.length <= 8192) {
        const { name, size, hash } = JSON.parse(chunk);
        const digest = typeof hash === 'string' ? hash : hash?.value;
        if (typeof name === 'string' && archiveHash.test(digest) && positiveInteger(Number(size))) {
          writeFileSync(receiptPath, JSON.stringify({ name, digest, size: Number(size) }));
        }
      }
    } catch {
      // An unavailable receipt leaves the existing same-name transport retry in charge.
    }
    return Reflect.apply(write, this, [chunk, ...args]);
  };
}

export function confirmedArtifactId(receipt, name, run, inventory) {
  if (
    !positiveInteger(run.id) ||
    !/^[a-f0-9]{40}$/.test(run.head_sha) ||
    receipt.name !== name ||
    !archiveHash.test(receipt.digest) ||
    !positiveInteger(receipt.size) ||
    inventory.total_count !== 1 ||
    inventory.artifacts?.length !== 1
  )
    return undefined;
  const [row] = inventory.artifacts;
  if (
    row.name === name &&
    positiveInteger(row.id) &&
    row.expired === false &&
    row.digest === receipt.digest &&
    row.size_in_bytes === receipt.size &&
    row.workflow_run?.id === run.id &&
    row.workflow_run.head_sha === run.head_sha
  )
    return row.id;
}

async function recover() {
  const env = process.env;
  const saved = readFileSync(env.FORGEAX_ARTIFACT_RECEIPT, 'utf8');
  if (!saved) return;
  const run = { id: Number(env.GITHUB_RUN_ID), head_sha: env.FORGEAX_ARTIFACT_EXPECTED_SHA };
  const name = env.FORGEAX_ARTIFACT_NAME;
  const url = new URL(
    `repos/${env.GITHUB_REPOSITORY}/actions/runs/${run.id}/artifacts`,
    `${env.GITHUB_API_URL}/`,
  );
  url.searchParams.set('name', name);
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return;
  const id = confirmedArtifactId(JSON.parse(saved), name, run, await response.json());
  if (id === undefined) return;
  appendFileSync(env.GITHUB_OUTPUT, `artifact-id=${id}\n`);
  console.log(`Confirmed previously uploaded archive ${id} by run, commit, size and digest.`);
}

if (import.meta.main) {
  try {
    await recover();
  } catch {
    console.log('Artifact confirmation unavailable. Continuing the transport retry.');
  }
}
