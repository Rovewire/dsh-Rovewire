import { createHash } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

type Admission = { accepted: boolean };

export class DshSubmissionStateError extends Error {
  constructor(readonly code: 'conflict' | 'gateway_unavailable', message: string) {
    super(message);
  }
}

const uncertain = () => new DshSubmissionStateError(
  'gateway_unavailable', 'DSH submission outcome is not confirmed; check the original conversation before attempting another turn',
);

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function syncDirectory(path: string): Promise<void> {
  // Node does not support opening a directory for fsync on Windows.
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Persist a reservation before invoking DSH; never invoke it again for that ID. */
export class DshSubmitJournal {
  constructor(private readonly directory: string) {}

  async init(): Promise<void> {
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    await syncDirectory(dirname(this.directory));
  }

  async submit(
    peer: string,
    requestId: string,
    sessionId: string,
    prompt: string | Record<string, unknown>,
    admit: () => Promise<Admission>,
  ): Promise<Admission> {
    const path = join(this.directory, digest([peer, requestId]));
    const fingerprint = digest([sessionId, prompt]);
    let file;
    try { file = await open(path, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw uncertain();
      return this.replay(path, fingerprint);
    }
    try {
      await file.writeFile(fingerprint + '\n');
      await file.sync();
      await syncDirectory(this.directory);
      const result = await admit();
      if (typeof result.accepted !== 'boolean') throw uncertain();
      await file.writeFile((result.accepted ? 'accepted' : 'refused') + '\n');
      await file.sync();
      return { accepted: result.accepted };
    } catch {
      // An error after admission began does not prove there was no side effect.
      throw uncertain();
    } finally {
      await file.close();
    }
  }

  private async replay(path: string, fingerprint: string): Promise<Admission> {
    let contents: string;
    try { contents = await readFile(path, 'utf8'); }
    catch { throw uncertain(); }
    const lines = contents.split('\n');
    const [saved, result, tail] = lines;
    if (saved && /^[a-f0-9]{64}$/.test(saved) && saved !== fingerprint) {
      throw new DshSubmissionStateError('conflict', 'DSH submission ID already refers to another turn');
    }
    if (saved === fingerprint && lines.length === 3 && tail === '' && (result === 'accepted' || result === 'refused')) {
      return { accepted: result === 'accepted' };
    }
    throw uncertain();
  }
}
