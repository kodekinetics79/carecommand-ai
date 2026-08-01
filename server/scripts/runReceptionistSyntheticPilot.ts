import 'dotenv/config';

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DISPOSABLE_ACK, withDisposableRlsDatabase } from './withDisposableRlsDatabase';
import { readSyntheticReceptionistReceipt } from './receptionistSyntheticPilotReceipt';

const DEFAULT_RECEIPT_PATH = '.pilot/receptionist-synthetic-receipt.json';

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Synthetic receptionist pilot is disabled in NODE_ENV=production');
  const outputPath = resolve(process.env.RECEPTIONIST_PILOT_RECEIPT_PATH?.trim() || DEFAULT_RECEIPT_PATH);
  process.env.RLS_DISPOSABLE_DB_ACK = DISPOSABLE_ACK;
  process.env.RECEPTIONIST_PILOT_RECEIPT_PATH = outputPath;
  await withDisposableRlsDatabase(process.platform === 'win32' ? 'npx.cmd' : 'npx', [
    'vitest',
    'run',
    'server/test/receptionistSyntheticPilot.integration.test.ts',
    '--reporter=verbose',
  ]);
  const receipt = await readSyntheticReceptionistReceipt(outputPath);
  console.log(JSON.stringify({
    command: 'pilot:receptionist:simulate',
    status: 'passed',
    mode: receipt.mode,
    receiptPath: outputPath,
    receiptSha256: receipt.integrity.canonicalPayloadSha256,
    externalActivationBlockers: receipt.externalActivationBlockers,
  }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
