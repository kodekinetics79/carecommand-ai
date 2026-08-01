import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const RECEPTIONIST_REHEARSAL_DIRECTORY = '.rehearsal' as const;
export const RECEPTIONIST_REHEARSAL_RECEIPT_NAME = 'receptionist-backend-control-rehearsal-receipt.json' as const;
export const RECEPTIONIST_REHEARSAL_MANIFEST_NAME = 'receptionist-backend-control-rehearsal-evidence.json' as const;

export function expectedReceptionistBackendRehearsalPaths(repositoryRoot: string) {
  const directory = join(resolve(repositoryRoot), RECEPTIONIST_REHEARSAL_DIRECTORY);
  return {
    directory,
    receipt: join(directory, RECEPTIONIST_REHEARSAL_RECEIPT_NAME),
    manifest: join(directory, RECEPTIONIST_REHEARSAL_MANIFEST_NAME),
  } as const;
}

export function assertExactReceptionistBackendRehearsalPath(
  candidate: string,
  expected: string,
  label: string,
): void {
  if (resolve(candidate) !== resolve(expected)) {
    throw new Error(`${label} must use the fixed contained receptionist rehearsal path`);
  }
}

async function assertSafeExistingOutput(path: string, label: string): Promise<void> {
  try {
    const state = await lstat(path);
    if (state.isSymbolicLink() || !state.isFile()) throw new Error(`${label} must be a regular file when it already exists`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Call only after the runner has proved that the committed worktree is clean. */
export async function prepareReceptionistBackendRehearsalPaths(repositoryRoot: string) {
  const paths = expectedReceptionistBackendRehearsalPaths(repositoryRoot);
  const rootRealPath = await realpath(resolve(repositoryRoot));
  try {
    const state = await lstat(paths.directory);
    if (state.isSymbolicLink() || !state.isDirectory()) throw new Error('Receptionist rehearsal directory must be a real directory, not a symlink');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(paths.directory, { mode: 0o700 });
  }
  const directoryRealPath = await realpath(paths.directory);
  if (directoryRealPath !== join(rootRealPath, RECEPTIONIST_REHEARSAL_DIRECTORY)) {
    throw new Error('Receptionist rehearsal directory escaped the repository root');
  }
  await assertSafeExistingOutput(paths.receipt, 'Rehearsal receipt');
  await assertSafeExistingOutput(paths.manifest, 'Rehearsal evidence manifest');
  return paths;
}
