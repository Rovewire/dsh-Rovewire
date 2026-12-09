/**
 * TEST-ONLY Gateway command used as a spawn counter.
 *
 * Every execution appends one line to the file named by SPAWN_COUNTER_FILE.
 * A status check must leave the file absent; a real launch may create it.
 */
import { appendFileSync } from 'node:fs';

const file = process.env.SPAWN_COUNTER_FILE;
if (file !== undefined) appendFileSync(file, 'spawn\n');
setInterval(() => {}, 1000);
