/**
 * TEST-ONLY Gateway command that never announces readiness.
 *
 * It spawns a grandchild which inherits the piped stdio descriptors, so the
 * direct child's `close` event never fires after it exits. This reproduces the
 * pipe-holding descendant that used to make OwnedExchange.dispose() wait
 * forever. The grandchild self-terminates after 20 s so a failed run cannot
 * leak it permanently.
 */
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 20000)'],
  { stdio: ['ignore', 'inherit', 'inherit'] });
child.unref();
setInterval(() => {}, 1000);
