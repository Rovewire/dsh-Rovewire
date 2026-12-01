import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';

if (process.platform === 'win32') {
  throw new Error('Pack the Android probe with Linux npm (including WSL) to preserve its executable mode.');
}

const probe = new URL('../bin/relay-probe', import.meta.url);
await access(probe, constants.X_OK);
const image = await readFile(probe);
const elf64LittleEndian = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
if (image.length < 64 || !image.subarray(0, 6).equals(elf64LittleEndian)
    || image.readUInt16LE(16) !== 3 || image.readUInt16LE(18) !== 62) {
  throw new Error('Expected an Android x86_64 relay probe in bin/relay-probe');
}
const table = Number(image.readBigUInt64LE(32));
const entrySize = image.readUInt16LE(54);
const entries = image.readUInt16LE(56);
const androidLoader = Buffer.from('/system/bin/linker64\0');
let validInterpreter = false;
if (entrySize >= 56 && table + entries * entrySize <= image.length) {
  for (let index = 0; index < entries; index++) {
    const header = table + index * entrySize;
    if (image.readUInt32LE(header) !== 3) continue; // PT_INTERP
    const start = Number(image.readBigUInt64LE(header + 8));
    const size = Number(image.readBigUInt64LE(header + 32));
    validInterpreter = size === androidLoader.length
      && image.subarray(start, start + size).equals(androidLoader);
    break;
  }
}
if (!validInterpreter) throw new Error('Relay probe has no Android 64-bit interpreter');
await access(new URL('../dist/index.js', import.meta.url));
