/**
 * Prepack validation for the two distribution targets.
 *
 * Android (`ROVEWIRE_PACK_TARGET=android`, the default) ships the ELF64 relay
 * probe with mode 0755, so it is only valid when packed from Linux/WSL. The
 * desktop target ships the built entry point and the manifest only; it checks
 * neither the Android probe nor its executable mode.
 *
 * The switch is explicit: `ROVEWIRE_PACK_TARGET=desktop` or `--desktop`. Any
 * other value (including no value) keeps the Android release path and its
 * assertions exactly as CI expects them.
 */
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';

/** Explicit desktop target; absent means the Android release path. */
function desktopTarget() {
  if (process.argv.includes('--desktop')) return true;
  return process.env.ROVEWIRE_PACK_TARGET === 'desktop';
}

/** Reject an unknown explicit target so a typo cannot silently pick Android. */
function assertKnownTarget() {
  const value = process.env.ROVEWIRE_PACK_TARGET;
  if (value !== undefined && value !== '' && value !== 'android' && value !== 'desktop') {
    throw new Error('ROVEWIRE_PACK_TARGET must be "android" or "desktop", got ' + JSON.stringify(value));
  }
}

async function verifyEntry() {
  await access(new URL('../dist/index.js', import.meta.url));
}

/** Desktop: built entry plus the manifest's required publish inputs. */
async function verifyDesktop() {
  await verifyEntry();
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  if (manifest.main !== './dist/index.js') throw new Error('package.json main must point at ./dist/index.js');
  if (manifest.types !== './dist/index.d.ts') throw new Error('package.json types must point at ./dist/index.d.ts');
  if (!Array.isArray(manifest.files) || !manifest.files.includes('dist') || !manifest.files.includes('client.js')) {
    throw new Error('package.json files must publish dist and client.js');
  }
}

async function verifyAndroid() {
  if (process.platform === 'win32') {
    throw new Error('Pack the Android probe with Linux npm (including WSL) to preserve its executable mode. Use ROVEWIRE_PACK_TARGET=desktop for the desktop target.');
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
  await verifyEntry();
}

assertKnownTarget();
if (desktopTarget()) await verifyDesktop();
else await verifyAndroid();
