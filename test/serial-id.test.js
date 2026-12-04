import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sStablePort, bSamePort } from '../src/serial-id.js';

// Порт по устройству — только Linux (/dev/serial/by-id); символические ссылки
// во временной папке на Windows разрешаются иначе (CI windows-latest, 02.12.2026).
test('порт по устройству: /dev/ttyACM2 → ссылка by-id, без ссылки — как есть', { skip: process.platform !== 'linux' && 'только Linux' }, (t) => {
  const sRoot = mkdtempSync(join(tmpdir(), 'serial-id-'));
  t.after(() => rmSync(sRoot, { recursive: true, force: true }));
  const sDev = join(sRoot, 'dev') + '/';
  mkdirSync(join(sRoot, 'dev', 'serial', 'by-id'), { recursive: true });
  writeFileSync(join(sRoot, 'dev', 'ttyACM0'), '');
  writeFileSync(join(sRoot, 'dev', 'ttyACM2'), '');
  writeFileSync(join(sRoot, 'dev', 'ttyS0'), '');
  const sDir = join(sRoot, 'dev', 'serial', 'by-id');
  symlinkSync('../../ttyACM0', join(sDir, 'usb-ATOL_Group_ATOL_USB_device_00602382-if02'));
  symlinkSync('../../ttyACM2', join(sDir, 'usb-STMicroelectronics_STM32_Virtual_ComPort_in_FS_Mode_00000000050C-if00'));
  const o = { sDir, sPlatform: 'linux', sDev };

  const sViki = sStablePort(join(sRoot, 'dev', 'ttyACM2'), o);
  assert.equal(sViki, join(sDir, 'usb-STMicroelectronics_STM32_Virtual_ComPort_in_FS_Mode_00000000050C-if00'));
  assert.equal(sStablePort(sViki, o), sViki, 'уже по устройству — как есть');
  assert.equal(sStablePort(join(sRoot, 'dev', 'ttyS0'), o), join(sRoot, 'dev', 'ttyS0'), 'без ссылки — как есть');
  assert.equal(sStablePort('5', o), '5', 'номер COM — не путь');
  assert.equal(sStablePort(join(sRoot, 'dev', 'ttyACM2'), { ...o, sPlatform: 'win32' }), join(sRoot, 'dev', 'ttyACM2'), 'не Linux — как есть');
  assert.ok(bSamePort(sViki, join(sRoot, 'dev', 'ttyACM2')), 'ссылка и устройство — один порт');
  assert.ok(!bSamePort(sViki, join(sRoot, 'dev', 'ttyACM0')));
});
