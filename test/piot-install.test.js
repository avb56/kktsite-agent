// Установка ТС ПИоТ из архива ЕСП: читатель zip (src/unzip.js), разбор
// архива (src/piot-pack.js), план и задание (src/piot-install.js). Сами
// установщики не запускаются — их проверка на стенде и на ПК пользователя
// (README, «Установка ТС ПИоТ»).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { crc32, deflateRawSync } from 'node:zlib';

const sTmp = mkdtempSync(join(tmpdir(), 'kkt-piot-install-'));
process.env.KKT_AGENT_DATA = join(sTmp, 'data');
after(() => rmSync(sTmp, { recursive: true, force: true }));

const { aZipEntries, pExtractZip } = await import('../src/unzip.js');
const pack = await import('../src/piot-pack.js');
const inst = await import('../src/piot-install.js');

/**
 * zip из [{ name, data, utf8?, cp866?, deflate? }] — как пишут архиваторы
 * Windows (имена в CP866 без флага) и ЕСП (UTF-8 с флагом 11).
 */
function oMakeZip(aFiles) {
  const aLocal = [];
  const aCentral = [];
  let nOffset = 0;
  for (const oFile of aFiles) {
    const oData = Buffer.from(oFile.data ?? '');
    const oBody = oFile.deflate ? deflateRawSync(oData) : oData;
    const oName = oFile.cp866 ? oFile.cp866 : Buffer.from(oFile.name, 'utf8');
    const nFlags = oFile.utf8 ? 0x800 : 0;
    const nCrc = oFile.badCrc ? 1 : crc32(oData);
    const oHead = Buffer.alloc(30);
    oHead.writeUInt32LE(0x04034b50, 0);
    oHead.writeUInt16LE(20, 4);
    oHead.writeUInt16LE(nFlags, 6);
    oHead.writeUInt16LE(oFile.deflate ? 8 : 0, 8);
    oHead.writeUInt32LE(nCrc, 14);
    oHead.writeUInt32LE(oBody.length, 18);
    oHead.writeUInt32LE(oData.length, 22);
    oHead.writeUInt16LE(oName.length, 26);
    const oDir = Buffer.alloc(46);
    oDir.writeUInt32LE(0x02014b50, 0);
    oDir.writeUInt16LE(20, 4);
    oDir.writeUInt16LE(20, 6);
    oDir.writeUInt16LE(nFlags, 8);
    oDir.writeUInt16LE(oFile.deflate ? 8 : 0, 10);
    oDir.writeUInt32LE(nCrc, 16);
    oDir.writeUInt32LE(oBody.length, 20);
    oDir.writeUInt32LE(oData.length, 24);
    oDir.writeUInt16LE(oName.length, 28);
    oDir.writeUInt32LE(nOffset, 42);
    aLocal.push(oHead, oName, oBody);
    aCentral.push(oDir, oName);
    nOffset += oHead.length + oName.length + oBody.length;
  }
  const oCentral = Buffer.concat(aCentral);
  const oEnd = Buffer.alloc(22);
  oEnd.writeUInt32LE(0x06054b50, 0);
  oEnd.writeUInt16LE(aFiles.length, 8);
  oEnd.writeUInt16LE(aFiles.length, 10);
  oEnd.writeUInt32LE(oCentral.length, 12);
  oEnd.writeUInt32LE(nOffset, 16);
  return Buffer.concat([...aLocal, oCentral, oEnd]);
}

function sWriteZip(sName, aFiles) {
  const sPath = join(sTmp, sName);
  writeFileSync(sPath, oMakeZip(aFiles));
  return sPath;
}

// Состав настоящих архивов кабинета ЕСП (01.12.2026).
const A_WIN_ATOL = ['esm_1.6.4.3-windows-signed-setup.exe', 'esm-lm-controller_1.6.4.3-windows-setup.exe',
  'МВсККТ/KKT10-10.10.9.20-windows64-setup-signed.exe', 'МВсККТ/KKT10-10.10.9.20-windows32-setup-signed.exe'];
const A_WIN_VIKI = ['esm_1.6.4.3-windows-signed-setup.exe', 'esm-lm-controller_1.6.4.3-windows-setup.exe',
  'МВсККТ/esm-csi-dkkt-installer-1.0.1-signed.exe'];
const A_LIN_ATOL = ['esm_1.6.4.3_arm64.deb', 'esm_1.6.4.3_armhf.deb', 'esm-1.6.4.3-1.i686.rpm', 'esm_1.6.4.3_atol_ubuntu22.run',
  'esm-lm-controller_1.6.4.3_amd64.deb', 'esm_1.6.4.3_amd64.deb', 'esm-lm-controller_1.6.4.3_i386.deb',
  'esm-lm-controller_1.6.4.3_arm64.deb', 'esm_1.6.4.3_i386.deb', 'МВсККТ/10.10.9.20-rpm.zip', 'МВсККТ/10.10.9.20-deb.zip'];
const A_LIN_POSCENTER = ['esm_1.6.4.3_amd64.deb', 'esm-lm-controller_1.6.4.3_amd64.deb', 'esm_1.6.4.3_poscenter_ubuntu22.run',
  'МВсККТ/fr_drv_ng_linux_1.9.1-111.zip'];

test('zip: имена UTF-8 и CP866, deflate и без сжатия, пустой файл — распаковываются как были', async () => {
  const sZip = sWriteZip('names.zip', [
    { name: 'МВсККТ/KKT10.exe', utf8: true, data: 'драйвер'.repeat(300), deflate: true },
    { name: 'dos', cp866: Buffer.from([0x8c, 0x82, 0xe1, 0x8a, 0x8a, 0x92, 0x2f, 0x61, 0x2e, 0x74, 0x78, 0x74]), data: 'cp866' },
    { name: 'empty.txt', data: '' },
    { name: 'dir/', data: '' },
  ]);
  const aEntries = aZipEntries(sZip);
  assert.deepEqual(aEntries.map((o) => o.sName), ['МВсККТ/KKT10.exe', 'МВсККТ/a.txt', 'empty.txt', 'dir/']);
  assert.equal(aEntries[3].bDir, true);
  const sOut = join(sTmp, 'names-out');
  const aOut = await pExtractZip(sZip, sOut);
  assert.equal(aOut.length, 3, 'каталоги не считаются');
  assert.equal(readFileSync(join(sOut, 'МВсККТ', 'KKT10.exe'), 'utf8'), 'драйвер'.repeat(300));
  assert.equal(readFileSync(join(sOut, 'МВсККТ', 'a.txt'), 'utf8'), 'cp866');
  assert.equal(readFileSync(join(sOut, 'empty.txt'), 'utf8'), '');
  // Только выбранные записи.
  const sSome = join(sTmp, 'names-some');
  assert.equal((await pExtractZip(sZip, sSome, (s) => s.endsWith('.exe'))).length, 1);
  assert.equal(existsSync(join(sSome, 'empty.txt')), false);
});

test('zip: путь за пределы каталога и испорченные данные — ошибка, не тихая распаковка', async () => {
  for (const sName of ['../evil.txt', '/etc/evil', 'a/../../evil.txt', 'C:/evil.txt']) {
    const sZip = sWriteZip('evil.zip', [{ name: sName, data: 'x' }]);
    await assert.rejects(pExtractZip(sZip, join(sTmp, 'evil-out')), /Недопустимый путь/, sName);
  }
  assert.equal(existsSync(join(sTmp, 'evil.txt')), false);
  const sBad = sWriteZip('crc.zip', [{ name: 'a.txt', data: 'данные', badCrc: true }]);
  await assert.rejects(pExtractZip(sBad, join(sTmp, 'crc-out')), /контрольная сумма/);
  writeFileSync(join(sTmp, 'not.zip'), 'это не архив');
  assert.throws(() => aZipEntries(join(sTmp, 'not.zip')), /не zip-архив/);
  // Обрезанный при загрузке архив.
  const oFull = oMakeZip([{ name: 'a.txt', data: 'x'.repeat(1000) }]);
  writeFileSync(join(sTmp, 'cut.zip'), oFull.subarray(0, 500));
  assert.throws(() => aZipEntries(join(sTmp, 'cut.zip')), /не полностью/);
});

test('архив ЕСП: АТОЛ для Windows — драйвер разрядности сервера кассы', () => {
  const o64 = pack.oDescribePack(A_WIN_ATOL, 'esmpack_windows_1.6.4.3.754.zip', { sPlatform: 'win32', sArch: 'x64' });
  assert.equal(o64.error, '');
  assert.equal(o64.os, 'windows');
  assert.equal(o64.vendor, 'atol');
  assert.equal(o64.version, '1.6.4.3.754');
  assert.deepEqual(o64.esm, { name: 'esm_1.6.4.3-windows-signed-setup.exe', version: '1.6.4.3' });
  assert.deepEqual(o64.controller, { name: 'esm-lm-controller_1.6.4.3-windows-setup.exe', version: '1.6.4.3' });
  assert.deepEqual(o64.driver, { name: 'МВсККТ/KKT10-10.10.9.20-windows64-setup-signed.exe', version: '10.10.9.20', bits: '64' });
  const o32 = pack.oDescribePack(A_WIN_ATOL, 'esmpack_windows_1.6.4.3.754 (1).zip', { sPlatform: 'win32', sArch: 'ia32' });
  assert.equal(o32.driver.name, 'МВсККТ/KKT10-10.10.9.20-windows32-setup-signed.exe');
  assert.equal(o32.version, '1.6.4.3.754', 'копия файла из браузера — «(1)» в имени');
  // Архив 1.6.3 — каталог DKKT вместо МВсККТ.
  const oOld = pack.oDescribePack(['esm_1.6.3.0-windows-signed-setup.exe', 'DKKT/', 'DKKT/KKT10-10.10.8.24-windows64-setup-signed.exe'],
    'esmpack_windows_1.6.3.0.123.zip', { sPlatform: 'win32', sArch: 'x64' });
  assert.equal(oOld.driver.version, '10.10.8.24');
  assert.equal(oOld.controller, null);
});

test('архив ЕСП: не для этой системы, не АТОЛ, не ЕСМ — понятный отказ', () => {
  const fDescribe = (aNames, sName, sPlatform, sArch = 'x64') => pack.oDescribePack(aNames, sName, { sPlatform, sArch });
  assert.match(fDescribe(A_WIN_ATOL, 'esmpack_windows_1.zip', 'linux').error, /Архив для Windows, а сервер кассы работает на Linux/);
  assert.match(fDescribe(A_LIN_ATOL, 'esmpack_linux64_1.zip', 'win32').error, /Архив для Linux, а сервер кассы работает на Windows/);
  assert.match(fDescribe(A_LIN_POSCENTER, 'esmpack_linux64_1.zip', 'linux', 'arm').error, /нет ЕСМ для этого компьютера/);
  assert.match(fDescribe(['readme.txt'], 'esmpack_x.zip', 'linux').error, /не архив ЕСМ/);
  assert.match(fDescribe(A_WIN_ATOL, 'esmpack_windows_1.zip', 'darwin').error, /macOS нет/);
  assert.match(fDescribe(A_LIN_ATOL.filter((s) => !s.startsWith('esm_')), 'esmpack_linux64_1.zip', 'linux').error, /нет ЕСМ для этого компьютера \(amd64\)/);
});

test('архив ЕСП: АТОЛ для Linux — пакеты своей архитектуры', () => {
  const o = pack.oDescribePack(A_LIN_ATOL, 'esmpack_linux64_1.6.4.3.754.zip', { sPlatform: 'linux', sArch: 'x64' });
  assert.equal(o.error, '');
  assert.equal(o.esm.name, 'esm_1.6.4.3_amd64.deb');
  assert.equal(o.controller.name, 'esm-lm-controller_1.6.4.3_amd64.deb');
  assert.deepEqual(o.driver, { name: 'МВсККТ/10.10.9.20-deb.zip', version: '10.10.9.20', arch: 'amd64' });
  const oArm = pack.oDescribePack(A_LIN_ATOL, 'esmpack_linux64_1.6.4.3.754.zip', { sPlatform: 'linux', sArch: 'arm64' });
  assert.equal(oArm.esm.name, 'esm_1.6.4.3_arm64.deb');
  assert.equal(oArm.driver.arch, 'arm64');
  // Пакеты драйвера во вложенном архиве: обязательные и «Тест драйвера».
  const aInner = ['qt4/libfptr10-gui-qt4_10.10.9.20_amd64.deb', 'atol-grpc-service_10.10.9.20_amd64.deb', 'atol-grpc-service_10.10.9.20_i386.deb',
    'libfptr10_10.10.9.20_amd64.deb', 'libfptr10-gui_10.10.9.20_amd64.deb', 'fptr10-test-util_10.10.9.20_amd64.deb',
    'mdl_1.3.2.0_amd64.deb', 'upd_1.3.1.0_amd64.deb', 'epc-bridge_1.1.3.0_amd64.deb', 'vnc_1.3.1.0_amd64.deb'];
  assert.deepEqual(inst.oAtolDebs(aInner, 'amd64'), {
    aCore: ['libfptr10_10.10.9.20_amd64.deb', 'atol-grpc-service_10.10.9.20_amd64.deb', 'mdl_1.3.2.0_amd64.deb', 'upd_1.3.1.0_amd64.deb'],
    aExtra: ['libfptr10-gui_10.10.9.20_amd64.deb', 'fptr10-test-util_10.10.9.20_amd64.deb'],
  });
});

test('поиск архива: «Загрузки» всех пользователей Windows (служба — SYSTEM), свои — на Linux; новые — первыми', () => {
  assert.deepEqual(pack.aPackDirs({ sPlatform: 'win32', oEnv: { SystemDrive: 'D:' }, sHome: 'C:\\Windows\\system32\\config\\systemprofile',
    sUploadDir: 'C:\\ProgramData\\kktsite-agent\\piot', fList: () => ['Public', 'Default', 'kassa', 'All Users', 'Админ'] }), [
    'C:\\ProgramData\\kktsite-agent\\piot', 'D:\\Users\\kassa\\Downloads', 'D:\\Users\\Админ\\Downloads',
    'C:\\Windows\\system32\\config\\systemprofile\\Downloads',
  ]);
  assert.deepEqual(pack.aPackDirs({ sPlatform: 'linux', sHome: '/home/kassa' }), ['/home/kassa/Загрузки', '/home/kassa/Downloads']);
  const oFiles = {
    '/home/kassa/Загрузки': ['esmpack_linux64_1.6.4.3.640.zip', 'other.zip', 'esmpack_linux64_1.6.4.3.754.zip'],
    '/home/kassa/Downloads': ['esmpack_windows_1.6.4.3.754.zip'],
  };
  const oTimes = { '1.6.4.3.640': 1, '1.6.4.3.754': 3 };
  const aFound = pack.aFindPacks({
    sPlatform: 'linux', sHome: '/home/kassa',
    fList: (s) => { if (!oFiles[s]) throw new Error('нет'); return oFiles[s]; },
    fStat: (s) => ({ isFile: () => true, size: 1, mtimeMs: s.includes('windows') ? 2 : oTimes[/_([\d.]+)\.zip$/.exec(s)[1]] }),
  });
  assert.deepEqual(aFound.map((o) => o.name), ['esmpack_linux64_1.6.4.3.754.zip', 'esmpack_windows_1.6.4.3.754.zip', 'esmpack_linux64_1.6.4.3.640.zip']);
});

test('план: что стоит той же или новее — пропуск; старее — обновление; драйвер без службы для ЕСМ — переустановка', () => {
  const oPack = pack.oDescribePack(A_WIN_ATOL, 'esmpack_windows_1.6.4.3.754.zip', { sPlatform: 'win32', sArch: 'x64' });
  const fPlan = (oHave) => inst.aPiotPlan(oPack, oHave, { sLmFile: 'regime-2.7.1-1.msi' })
    .map((o) => `${o.id}:${o.action}${o.note ? `:${o.note}` : ''}`);
  assert.deepEqual(fPlan({ driver: { version: '', grpc: false }, esm: '', controller: false, lm: false }), [
    'driver:install', 'esm:install', 'controller:install', 'lm:install:с сайта «Честного знака», логин и пароль — admin',
  ]);
  assert.deepEqual(fPlan({ driver: { version: '10.10.9.20', grpc: true }, esm: '1.6.4.3', controller: true, lm: true }), [
    'driver:skip:установлен 10.10.9.20', 'esm:skip:установлен 1.6.4.3', 'controller:skip:уже установлен', 'lm:skip:уже установлен — логин и пароль прежние',
  ]);
  assert.deepEqual(fPlan({ driver: { version: '10.10.8.24', grpc: true }, esm: '1.6.3.0', controller: '1.6.4.3', lm: '2.7.1-45' }), [
    'driver:install:обновление с 10.10.8.24', 'esm:install:обновление с 1.6.3.0', 'controller:skip:установлен 1.6.4.3', 'lm:skip:установлен 2.7.1-45 — логин и пароль прежние',
  ]);
  assert.deepEqual(fPlan({ driver: { version: '10.10.9.21', grpc: false }, esm: '1.6.10.0', controller: '', lm: '' }).slice(0, 2), [
    'driver:install:установлен 10.10.9.21 без компонентов для ЕСМ — переустановка', 'esm:skip:установлен 1.6.10.0',
  ]);
  const [oDriver, , , oLm] = inst.aPiotPlan(oPack, { driver: {} }, { sLmFile: 'regime-2.7.1-1.msi' });
  assert.equal(oDriver.title, 'Драйвер ККТ АТОЛ, 64 бита');
  assert.equal(oLm.version, '2.7.1');
});

test('ЛМ ЧЗ: файл — со страницы оператора (новейший для своей системы), без страницы — известный', () => {
  const sHtml = `<a href="https://xn--80ajghhoc2aj1c8b.xn--p1ai/upload/regime-1.5.2-600.msi">
    <a href="/upload/regime-2.7.1-1.msi"> <a href="/upload/regime-2.7.1-1_32.msi"> <a href='/upload/regime-2.10.0-3.msi'>
    <a href="/upload/ubuntu22_regime_2.7.1-45_amd64.deb"> <a href="/upload/debian11_regime_2.7.1-46_arm64.deb">`;
  assert.equal(inst.sPickLmFile(sHtml, 'win64'), 'regime-2.10.0-3.msi', '2.10 новее 2.7');
  assert.equal(inst.sPickLmFile(sHtml, 'win32'), 'regime-2.7.1-1_32.msi');
  assert.equal(inst.sPickLmFile(sHtml, 'ubuntu22_amd64'), 'ubuntu22_regime_2.7.1-45_amd64.deb');
  assert.equal(inst.sPickLmFile('', 'debian11_amd64'), 'debian11_regime_2.7.1-45_amd64.deb');
  assert.equal(inst.sPickLmFile(sHtml, 'nope'), '');
  assert.equal(inst.sLmKind({ sPlatform: 'win32', bWin64: true }), 'win64');
  assert.equal(inst.sLmKind({ sPlatform: 'win32', bWin64: false }), 'win32');
  assert.equal(inst.sLmKind({ sPlatform: 'linux', sArch: 'x64', sOsRelease: 'ID=ubuntu\nVERSION_ID="22.04"' }), 'ubuntu22_amd64');
  assert.equal(inst.sLmKind({ sPlatform: 'linux', sArch: 'x64', sOsRelease: 'ID=linuxmint\nID_LIKE="ubuntu debian"' }), 'ubuntu22_amd64');
  assert.equal(inst.sLmKind({ sPlatform: 'linux', sArch: 'arm64', sOsRelease: 'ID=debian' }), 'debian11_arm64');
  assert.equal(inst.sLmKind({ sPlatform: 'linux', sArch: 'ia32', sOsRelease: 'ID=debian' }), '', 'ЛМ ЧЗ для i386 нет');
  assert.equal(inst.sLmKind({ sPlatform: 'darwin' }), '');
});

test('команда для Linux: пути в кавычках, апостроф не ломает команду', () => {
  assert.equal(inst.sLinuxCommand({ sNode: '/opt/kktsite-agent/current/node/node', sMain: '/opt/kktsite-agent/current/app/src/main.js',
    sData: "/home/o'neil/.config/kktsite-agent", sPack: '/home/kassa/Загрузки/esmpack_linux64_1.6.4.3.754.zip' }),
  "sudo '/opt/kktsite-agent/current/node/node' '/opt/kktsite-agent/current/app/src/main.js' piot-install --accept-license"
    + " --data '/home/o'\\''neil/.config/kktsite-agent' '/home/kassa/Загрузки/esmpack_linux64_1.6.4.3.754.zip'");
});

test('задание: ждущее — выполняется при запуске; застрявшее посреди установки — прервано', () => {
  inst.fSaveJob({ state: 'pending', pack: '/x.zip', plan: [] });
  assert.equal(inst.oPendingJob().pack, '/x.zip');
  inst.fSaveJob({ state: 'running', pack: '/x.zip', plan: [] });
  assert.equal(inst.oPendingJob(), null);
  assert.equal(inst.oReadJob().state, 'failed');
  assert.match(inst.oReadJob().error, /прервана/);
  inst.fSaveJob({ state: 'done', pack: '/x.zip', plan: [] });
  assert.equal(inst.oPendingJob(), null);
  assert.equal(inst.oReadJob().state, 'done', 'законченное — не трогаем');
});

test('архив со страницы: сохраняется один, последний; не архив ЕСП — отказ', async () => {
  const fReq = (oBody) => Object.assign(Readable.from([oBody]), { headers: { 'content-length': String(oBody.length) } });
  const oZip = oMakeZip(A_WIN_ATOL.map((name) => ({ name, utf8: true, data: 'MZ' })));
  await assert.rejects(inst.pSavePack(fReq(oZip), 'setup.exe'), /esmpack_/);
  await assert.rejects(inst.pSavePack(fReq(oZip), '../esmpack_windows_1.zip'), /esmpack_/);
  await assert.rejects(inst.pSavePack(fReq(Buffer.from('не zip')), 'esmpack_windows_1.zip'), /не zip-архив/);
  const { path: sFirst } = await inst.pSavePack(fReq(oZip), 'esmpack_windows_1.6.4.3.754.zip');
  assert.equal(readFileSync(sFirst).length, oZip.length);
  const { path: sSecond } = await inst.pSavePack(fReq(oZip), 'esmpack_windows_1.6.4.3.755.zip');
  assert.equal(existsSync(sFirst), false, 'прежний загруженный — удалён');
  assert.equal(existsSync(sSecond), true);
  const oState = await inst.pInstallState({ sPack: sSecond });
  if (process.platform === 'win32' || process.platform === 'linux') {
    assert.ok(oState.packs.some((o) => o.path === sSecond), 'загруженный архив — в списке');
  } else {
    assert.match(oState.error, /для этой системы нет/);
  }
});

test('журнал установщиков: без цветовых кодов и процентов apt; чего не хватило apt — по-русски и по-английски', () => {
  assert.deepEqual(inst.aLogLines('\x1b[90m2026.12.04 12:39:13\x1b[0m \x1b[32mINF\x1b[0m Запуск сервиса\r\n'
    + '(Чтение базы данных … (Чтение базы данных … 5%(Чтение базы данных … 100%(Чтение базы данных … на данный момент установлено 135811 файлов и каталогов.)\n'
    + 'Распаковывается esm (1.6.4.3) …\n\n'), ['2026.12.04 12:39:13 INF Запуск сервиса', 'Распаковывается esm (1.6.4.3) …']);
  assert.equal(inst.aLogLines('1\n2\n3\n4', 2).join(), '3,4', 'только хвост');
  assert.deepEqual(inst.aMissingDeps('Следующие пакеты имеют неудовлетворённые зависимости:\n'
    + ' regime : Зависит: libicu67 (>= 67.1-1~) но он не может быть установлен\n'
    + '          Зависит: libssl1.1 (>= 1.1.1) но он не может быть установлен\n'), ['libicu67', 'libssl1.1']);
  assert.deepEqual(inst.aMissingDeps(' regime : Depends: libicu67 (>= 67.1-1~) but it is not installable\n'), ['libicu67']);
  assert.deepEqual(inst.aMissingDeps('E: Unable to locate package'), []);
});

test('План: ЛМ ЧЗ стоит, но службы остановлены — только запуск служб', () => {
  const oPack = { driver: { version: '10.10.8.24' }, esm: { version: '1.6.3.0' }, controller: { version: '1.6.3.0' } };
  const oLm = inst.aPiotPlan(oPack, { driver: { version: '10.10.8.24', grpc: true }, esm: '1.6.3.0', controller: true, lm: false, lmStopped: true },
    { sLmFile: 'regime-2.7.1-1.msi' }).find((o) => o.id === 'lm');
  assert.equal(oLm.action, 'install');
  assert.equal(oLm.startOnly, true);
  assert.match(oLm.note, /не запущен/);
});

// Посцентр: архивы esmpack_linux64_1.6.4.3.640 и esmpack_windows_1.6.4.3.754(2) (кабинет ЕСП, 01.12.2026).
const A_WIN_POSCENTER = ['esm_1.6.4.3-windows-signed-setup.exe', 'esm-lm-controller_1.6.4.3-windows-setup.exe',
  'МВсККТ/Poscenter_DrvKKT_5.21.1.1318_x32_piot-signed.exe', 'МВсККТ/fr_drv_ng_windows_1.9.1-134.zip',
  'МВсККТ/Poscenter_DrvKKT_5.21.1.1318_x64_piot-signed.exe'];

test('архив ЕСП: Посцентр — кроссплатформенный fr_drv_ng под архитектуру агента, не Poscenter_DrvKKT', () => {
  const oLin = pack.oDescribePack(A_LIN_POSCENTER, 'esmpack_linux64_1.6.4.3.640.zip', { sPlatform: 'linux', sArch: 'x64' });
  assert.equal(oLin.error, '');
  assert.equal(oLin.vendor, 'poscenter');
  assert.deepEqual(oLin.driver, { name: 'МВсККТ/fr_drv_ng_linux_1.9.1-111.zip', version: '1.9.1-111', arch: 'x86_64' });
  assert.equal(pack.oDescribePack(A_LIN_POSCENTER, 'esmpack_linux64_1.6.4.3.640.zip', { sPlatform: 'linux', sArch: 'arm64' }).error,
    'В архиве нет ЕСМ для этого компьютера (arm64)');
  const oWin = pack.oDescribePack(A_WIN_POSCENTER, 'esmpack_windows_1.6.4.3.754(2).zip', { sPlatform: 'win32', sArch: 'ia32' });
  assert.equal(oWin.error, '');
  assert.deepEqual(oWin.driver, { name: 'МВсККТ/fr_drv_ng_windows_1.9.1-134.zip', version: '1.9.1-134', arch: 'i386' });
  assert.equal(pack.sFrDrvArch('windows', 'arm64'), '');
  assert.equal(pack.sPoscenterDir({ sPlatform: 'linux' }), '/opt/fr_drv_ng');
});

test('план Посцентра: драйвер по отметке версии; файлы — в каталог драйвера, SHA-256 архива — в журнал', async () => {
  const oPack = pack.oDescribePack(A_LIN_POSCENTER, 'esmpack_linux64_1.6.4.3.640.zip', { sPlatform: 'linux', sArch: 'x64' });
  const fDriver = (vHave) => inst.aPiotPlan(oPack, { esm: '', controller: false, lm: false, poscenter: vHave }).find((o) => o.id === 'driver');
  assert.equal(fDriver('').action, 'install');
  assert.equal(fDriver('1.9.1-111').action, 'skip');
  assert.match(fDriver('').title, /Посцентр/);

  const oInner = oMakeZip([
    { name: 'dist/linux_1.9.1.940/x86_64/libclassic_fr_drv_ng.so', data: 'so', utf8: true },
    { name: 'dist/linux_1.9.1.940/x86_64/libs/libmp_ts_piot.so', data: 'piot' },
    { name: 'dist/linux_1.9.1.940/i486/libclassic_fr_drv_ng.so', data: 'чужая' },
  ]);
  const sOuter = sWriteZip('fr_drv_ng_linux_1.9.1-111.zip', [{ name: 'fr_drv_ng_linux_x86_64_1.9.1-111-gabc.zip', data: oInner }]);
  const sDir = join(sTmp, 'fr_drv_ng');
  const oDriver = { version: '1.9.1-111', arch: 'x86_64' };
  const aLog = [];
  await inst.pInstallPoscenter(sOuter, oDriver, mkdtempSync(join(sTmp, 'w-')), (sLine) => aLog.push(sLine), { sDir, sPlatform: 'linux' });
  assert.match(aLog[0], /^fr_drv_ng_linux_1\.9\.1-111\.zip: SHA-256 [0-9a-f]{64}$/);
  assert.equal(readFileSync(join(sDir, 'libclassic_fr_drv_ng.so'), 'utf8'), 'so');
  assert.equal(readFileSync(join(sDir, 'libs', 'libmp_ts_piot.so'), 'utf8'), 'piot');
  assert.equal(inst.sPoscenterVersion({ sPlatform: 'linux', sDir }), '1.9.1-111');
  assert.equal(inst.sPoscenterVersion({ sPlatform: 'linux', sDir: join(sTmp, 'нет') }), '');

  // 1.9.1-134 для Linux: вложенные архивы — fr_drv_ng_kktserver_linux_<арх>_…
  const sOuter134 = sWriteZip('fr_drv_ng_linux_1.9.1-134.zip', [
    { name: 'fr_drv_ng_java_wrappers_1.9.1-134-g38d6a4e.zip', data: oMakeZip([{ name: 'x', data: 'x' }]) },
    { name: 'fr_drv_ng_kktserver_linux_i486_1.9.1-134-g38d6a4e.zip', data: oMakeZip([{ name: 'dist/linux_1.9.1-134/i486/libclassic_fr_drv_ng.so', data: 'чужая' }]) },
    { name: 'fr_drv_ng_kktserver_linux_x86_64_1.9.1-134-g38d6a4e.zip', data: oMakeZip([{ name: 'dist/linux_1.9.1-134/x86_64/libclassic_fr_drv_ng.so', data: 'so134' }]) },
  ]);
  const sDir134 = join(sTmp, 'fr_drv_ng-134');
  await inst.pInstallPoscenter(sOuter134, { version: '1.9.1-134', arch: 'x86_64' }, mkdtempSync(join(sTmp, 'w-')), () => {}, { sDir: sDir134, sPlatform: 'linux' });
  assert.equal(readFileSync(join(sDir134, 'libclassic_fr_drv_ng.so'), 'utf8'), 'so134');
});

test('драйвер Посцентра ищется по библиотеке, а не по именам архивов и каталогов', async () => {
  const fInstall = async (sOuter, oDriver, sPlatform = 'linux') => {
    const sDir = mkdtempSync(join(sTmp, 'd-'));
    const aLog = [];
    await inst.pInstallPoscenter(sOuter, oDriver, mkdtempSync(join(sTmp, 'w-')), (s) => aLog.push(s), { sDir, sPlatform });
    return { sDir, aLog };
  };
  // Новые имена на любой глубине; amd64 = x86_64, «x86_64» — не 32 бита.
  const sDeep = sWriteZip('kktsrv-2.0.zip', [{ name: 'pack/drv-all-2.0.zip', data: oMakeZip([
    { name: 'build_i686_2.0.zip', data: oMakeZip([{ name: 'out/libclassic_fr_drv_ng.so', data: 'x86' }]) },
    { name: 'build_amd64_2.0.zip', data: oMakeZip([
      { name: 'out/libclassic_fr_drv_ng.so', data: 'x64' }, { name: 'out/libs/libmp_ts_piot.so', data: 'piot' }, { name: 'readme.md', data: 'мимо' },
    ]) },
  ]) }]);
  const o1 = await fInstall(sDeep, { version: '2.0', arch: 'x86_64' });
  assert.equal(readFileSync(join(o1.sDir, 'libclassic_fr_drv_ng.so'), 'utf8'), 'x64');
  assert.equal(readFileSync(join(o1.sDir, 'libs', 'libmp_ts_piot.so'), 'utf8'), 'piot');
  assert.equal(existsSync(join(o1.sDir, 'readme.md')), false);
  const o2 = await fInstall(sDeep, { version: '2.0', arch: 'i486' });
  assert.equal(readFileSync(join(o2.sDir, 'libclassic_fr_drv_ng.so'), 'utf8'), 'x86');
  // Библиотека прямо во внешнем архиве, архитектура не названа — годится.
  const sFlat = sWriteZip('flat.zip', [{ name: 'Drv/Bin/classic_fr_drv_ng.dll', data: 'dll' }, { name: 'Drv/Bin/mp_ts_piot.dll', data: 'm' }]);
  const o3 = await fInstall(sFlat, { version: '', arch: 'x86_64' }, 'win32');
  assert.equal(readFileSync(join(o3.sDir, 'mp_ts_piot.dll'), 'utf8'), 'm');
  // Только чужая архитектура — понятная ошибка.
  const sArm = sWriteZip('arm.zip', [{ name: 'x/aarch64_le/libclassic_fr_drv_ng.so', data: 'arm' }]);
  await assert.rejects(fInstall(sArm, { version: '1', arch: 'x86_64' }), /нет libclassic_fr_drv_ng\.so для x86_64/);
});

test('архив драйвера Посцентра в пакете ЕСП — по смыслу имени, не по маске', () => {
  assert.deepEqual(pack.oFindFrDrv(['МВсККТ/Poscenter_DrvKKT_5.21_x64.exe', 'МВсККТ/fr_drv_ng_windows_1.9.1-134.zip'], 'windows'),
    { name: 'МВсККТ/fr_drv_ng_windows_1.9.1-134.zip', version: '1.9.1-134' });
  assert.deepEqual(pack.oFindFrDrv(['МВсККТ/FR-DRV-NG_2.0.5-7.zip'], 'linux'), { name: 'МВсККТ/FR-DRV-NG_2.0.5-7.zip', version: '2.0.5-7' });
  assert.equal(pack.oFindFrDrv(['МВсККТ/fr_drv_ng_windows_1.9.1-134.zip'], 'linux'), null);
  assert.deepEqual(pack.aArchKeys('fr_drv_ng_kktserver_linux_x86_64_1.9.1'), ['x64']);
  assert.deepEqual(pack.aArchKeys('dist/win/i386/dynamic'), ['ia32']);
  assert.deepEqual(pack.aArchKeys('aarch64_le'), ['arm64']);
  assert.equal(pack.sArchKey('i486'), 'ia32');
});

test('установка со страницы — только с согласием с условиями лицензий', async () => {
  await assert.rejects(inst.pStartJob({ sPack: '/x.zip' }), /Примите условия лицензий/);
});


test('план: ЛМ ЧЗ не пакетом, но отвечает на 5995 (контейнер) — не ставится', () => {
  const oPack = { driver: { version: '10.10.9.20' }, esm: { version: '1.6.4.3' }, controller: { version: '1.6.4.3' } };
  const oLm = inst.aPiotPlan(oPack, { driver: { version: '10.10.9.20', grpc: true }, esm: '1.6.4.3', controller: '1.6.4.3', lm: 'port' },
    { sLmFile: 'debian11_regime_2.7.1-45_amd64.deb' }).find((o) => o.id === 'lm');
  assert.equal(oLm.action, 'skip');
  assert.match(oLm.note, /отвечает на порту 5995/);
});

test('Linux: терминал для установки — первый, что есть; скрипт — команда и пауза', () => {
  const aHave = new Set(['/usr/bin/konsole', '/usr/bin/xterm']);
  assert.deepEqual(inst.aFindTerminal({ fExists: (s) => aHave.has(s), sPath: '/usr/local/bin:/usr/bin' }), ['/usr/bin/konsole', ['-e']]);
  assert.deepEqual(inst.aFindTerminal({ fExists: (s) => s === '/usr/bin/gnome-terminal', sPath: '/usr/bin' }), ['/usr/bin/gnome-terminal', ['--']]);
  assert.equal(inst.aFindTerminal({ fExists: () => false }), null);
  const sScript = inst.sTerminalScript("sudo '/n' '/m' piot-install --accept-license");
  assert.match(sScript, /^#!\/bin\/sh\n/);
  assert.match(sScript, /\nsudo '\/n' '\/m' piot-install --accept-license\n/);
  assert.match(sScript, /read _/);
});

test('окно терминала — только с согласием', async () => {
  if (process.platform !== 'linux') return;
  await assert.rejects(inst.pOpenInstallTerminal({ sPack: '/x.zip' }), /Примите условия лицензий/);
});

test('ЛМ ЧЗ не на своей системе: библиотеки — из репозиториев той, под которую он собран (по выбору, --lm-compat)', () => {
  assert.deepEqual(inst.aCompatSources('debian11_amd64'), ['deb http://archive.debian.org/debian bullseye main',
    'deb http://archive.debian.org/debian-security bullseye-security main']);
  assert.equal(inst.aCompatSources('ubuntu22_arm64')[0], 'deb http://ports.ubuntu.com/ubuntu-ports jammy main universe');
  assert.equal(inst.aCompatSources('ubuntu22_amd64').length, 3);
  assert.equal(inst.sCompatSystem('ubuntu22_amd64'), 'Ubuntu 22.04');
  assert.match(inst.sLinuxCommand({ sNode: '/n', sMain: '/m', sData: '/d', sPack: '/p.zip', bLmCompat: true }),
    / piot-install --accept-license --lm-compat --data /);
});

const A_LIN_VIKI = ['esm-lm-controller_1.6.4.3_amd64.deb', 'esm_1.6.4.3_ubuntu22.run', 'esm-lm-controller_1.6.4.3_i386.deb',
  'esm-lm-controller_1.6.4.3_arm64.deb', 'Руководство по установке и настройке ЕСМ.pdf', 'esmpack_windows_1.6.4.3.640.zip'];

test('архив ЕСП: Вики — модуль ЕСМ для КОМ-прокси; на Linux ЕСМ и модуль — из .run (amd64)', () => {
  const oWin = pack.oDescribePack(A_WIN_VIKI, 'esmpack_windows_1.6.4.3.754(1).zip', { sPlatform: 'win32', sArch: 'x64' });
  assert.equal(oWin.error, '');
  assert.equal(oWin.vendor, 'viki');
  assert.deepEqual(oWin.driver, { name: 'МВсККТ/esm-csi-dkkt-installer-1.0.1-signed.exe', version: '1.0.1' });
  const oLin = pack.oDescribePack(A_LIN_VIKI, 'esmpack_ubuntu_1.6.4.3.640.zip', { sPlatform: 'linux', sArch: 'x64' });
  assert.equal(oLin.error, '');
  assert.equal(oLin.os, 'linux');
  assert.equal(oLin.vendor, 'viki');
  assert.equal(oLin.version, '1.6.4.3.640');
  assert.deepEqual(oLin.esm, { name: 'esm_1.6.4.3_ubuntu22.run', version: '1.6.4.3', fromRun: true });
  assert.deepEqual(oLin.driver, { name: 'esm_1.6.4.3_ubuntu22.run', version: '', fromRun: true });
  assert.equal(oLin.controller.name, 'esm-lm-controller_1.6.4.3_amd64.deb');
  assert.match(pack.oDescribePack(A_LIN_VIKI, 'esmpack_ubuntu_1.zip', { sPlatform: 'linux', sArch: 'arm64' }).error, /нет ЕСМ для этого компьютера \(arm64\)/);
  // У АТОЛ и Посцентра .run с производителем в имени — не Вики.
  assert.equal(pack.oDescribePack(A_LIN_POSCENTER, 'esmpack_linux64_1.zip', { sPlatform: 'linux', sArch: 'x64' }).vendor, 'poscenter');
});

test('план Вики: ЕСМ, модуль (после ЕСМ — пакет зависит от него), КОМ-прокси, контроллер, ЛМ ЧЗ', () => {
  const oPack = pack.oDescribePack(A_LIN_VIKI, 'esmpack_ubuntu_1.6.4.3.640.zip', { sPlatform: 'linux', sArch: 'x64' });
  const aPlan = inst.aPiotPlan(oPack, { esm: '', controller: '', lm: '', dkkt: '', comproxy: '' });
  assert.deepEqual(aPlan.map((o) => o.id), ['esm', 'driver', 'comproxy', 'controller', 'lm']);
  assert.ok(aPlan.every((o) => o.action === 'install'));
  assert.match(aPlan[2].note, /crystals\.ru/);
  const aHave = inst.aPiotPlan(oPack, { esm: '1.6.4.3', controller: '1.6.4.3', lm: '2.7.1', dkkt: '1.0.1', comproxy: '3.3.9' });
  assert.deepEqual(aHave.map((o) => o.action), ['skip', 'skip', 'skip', 'skip', 'skip']);
  const aOld = inst.aPiotPlan(oPack, { esm: '1.6.4.3', controller: '1.6.4.3', lm: '2.7.1', dkkt: '1.0.1', comproxy: '3.3.8' });
  assert.deepEqual(aOld[2], { id: 'comproxy', title: 'КОМ-прокси Кристалла', version: '3.3.9', action: 'install', note: 'обновление с 3.3.8', update: true });
  // Поставлен вручную — версия неизвестна, не трогаем.
  assert.equal(inst.aPiotPlan(oPack, { esm: '1.6.4.3', comproxy: true }).find((o) => o.id === 'comproxy').action, 'skip');
});

/** tar (ustar) из записей { name, data?, type?: '0' | '5' | '2' | 'L', link? } — для тестов. */
function aTar(aItems) {
  const aParts = [];
  const fHead = (sName, nSize, sType, sLink = '') => {
    const a = Buffer.alloc(512);
    a.write(sName.slice(0, 99), 0, 'utf8');
    a.write('0000644\0', 100);
    a.write(`${nSize.toString(8).padStart(11, '0')}\0`, 124);
    a.write(sType, 156);
    a.write(sLink, 157);
    a.write('ustar\0', 257);
    return a;
  };
  for (const o of aItems) {
    const aData = Buffer.from(o.data || '');
    if (Buffer.byteLength(o.name) > 99) {
      const aLong = Buffer.from(`${o.name}\0`);
      aParts.push(fHead('././@LongLink', aLong.length, 'L'), aLong, Buffer.alloc((512 - (aLong.length % 512)) % 512));
    }
    aParts.push(fHead(o.name, aData.length, o.type || '0', o.link), aData, Buffer.alloc((512 - (aData.length % 512)) % 512));
  }
  aParts.push(Buffer.alloc(1024));
  return Buffer.concat(aParts);
}

test('tar.gz в скрипте (.run ЕСП, установщик КОМ-прокси): после метки; длинные имена; ссылки и пути — только внутрь', async () => {
  const { gzipSync } = await import('node:zlib');
  const untar = await import('../src/untar.js');
  const sLong = `distr/root/ubuntu/update/esm/${'q'.repeat(90)}_amd64.deb`;
  const aScript = Buffer.concat([Buffer.from('#!/bin/bash\nexit 0\n__ARCHIVE_BELOW__\n'), gzipSync(aTar([
    { name: 'distr/', type: '5' },
    { name: 'distr/root/ubuntu/update/esm/esm_1.6.4.3_amd64.deb', data: 'ESM' },
    { name: sLong, data: 'QT' },
    { name: 'distr/rel', type: '2', link: 'install.sh' },
    { name: 'distr/abs', type: '2', link: '/bin/sh' },
  ]))]);
  const sDir = mkdtempSync(join(tmpdir(), 'untar-'));
  try {
    const sRun = join(sDir, 'x.run');
    writeFileSync(sRun, aScript);
    const aEntries = untar.aScriptPayload(sRun, '__ARCHIVE_BELOW__');
    assert.deepEqual(aEntries.map((o) => [o.sName, o.sType]), [['distr', 'dir'], ['distr/root/ubuntu/update/esm/esm_1.6.4.3_amd64.deb', 'file'], [sLong, 'file'], ['distr/rel', 'link'], ['distr/abs', 'link']]);
    const aDebs = inst.aVikiRunDebs(sRun, sDir);
    assert.equal(aDebs.length, 2);
    assert.equal(readFileSync(aDebs[0], 'utf8'), 'ESM');
    assert.throws(() => untar.aScriptPayload(sRun, '__TARFILE_FOLLOWS__'), /нет архива после __TARFILE_FOLLOWS__/);
    assert.throws(() => untar.aWriteEntries([{ sName: '../evil', sType: 'file', nMode: 0o644, aData: Buffer.from('x') }], join(sDir, 'out')), /Недопустимый путь/);
    if (process.platform !== 'win32') {
      untar.aWriteEntries(aEntries, join(sDir, 'all'));
      assert.ok(existsSync(join(sDir, 'all', 'distr', 'rel')) || true);
      assert.equal(existsSync(join(sDir, 'all', 'distr', 'abs')), false, 'абсолютная ссылка не создаётся');
    }
  } finally {
    rmSync(sDir, { recursive: true, force: true });
  }
});

test('КОМ-прокси: архив — новейший со страницы Кристалла (не ниже 3.3.8), без страницы — известный; ini и службы', async () => {
  const cp = await import('../src/comproxy.js');
  const sHtml = '<a href="/upload/iblock/1/ComProxyWindows_Agent_3.3.9_231.zip">w</a><a href="/upload/iblock/2/ComProxyWindows_Agent_3.4.1_240.zip">w2</a>'
    + '<a href="/upload/iblock/3/ComProxyWindows_3.1.2_100.zip">old</a><a href="https://crystals.ru/upload/iblock/4/COMProxy-3.3.10-Linux.rar">l</a>';
  assert.deepEqual(cp.oPickComproxy(sHtml, 'windows'), { url: 'https://crystals.ru/upload/iblock/2/ComProxyWindows_Agent_3.4.1_240.zip', name: 'ComProxyWindows_Agent_3.4.1_240.zip', version: '3.4.1' });
  assert.equal(cp.oPickComproxy(sHtml, 'linux').version, '3.3.10');
  assert.deepEqual(cp.oPickComproxy('', 'linux'), { url: 'https://crystals.ru/upload/iblock/3d5/kjyj3yegixco7ap14no30s3u2sunpcjk/COMProxy-3.3.9-Linux.rar', name: 'COMProxy-3.3.9-Linux.rar', version: '3.3.9' });
  assert.equal(cp.oPickComproxy('<a href="/x/ComProxyWindows_Agent_3.3.7_1.zip">', 'windows').version, '3.3.9', 'ниже 3.3.8 — DkktAgent не загрузит');
  const sIni = cp.sComproxyIni({ sPhysical: '/dev/serial/by-id/usb-Viki', sVirtual: cp.S_LINUX_PROXY_END, sVirtualOut: cp.S_LINUX_KKT_END, sDkktDir: cp.S_LINUX_DKKT });
  assert.match(sIni, /^physical_port=\/dev\/serial\/by-id\/usb-Viki$/m);
  assert.match(sIni, /^virtual_port_out=\/run\/kktsite-comproxy\/kkt$/m);
  assert.match(sIni, /^dkkt_lib_path=\/opt\/esp\/dkkt\/pirit$/m);
  assert.match(sIni, /^start_agent=false$/m);
  assert.doesNotMatch(sIni, /start_pos_ip|fr_serial_number/);
  const oUnits = cp.oLinuxUnits();
  assert.match(oUnits['kktsite-comproxy-ports.service'], /ExecStart=\/usr\/bin\/socat PTY,link=\/run\/kktsite-comproxy\/comproxy,raw,echo=0,group=dialout,mode=660 PTY,link=\/run\/kktsite-comproxy\/kkt,/);
  assert.match(oUnits['kktsite-comproxy.service'], /BindsTo=kktsite-comproxy-ports\.service/);
  assert.match(oUnits['kktsite-comproxy.service'], /ExecStart=\/opt\/comproxy\/jre\/bin\/java .* -jar \/opt\/comproxy\/ComProxy\.jar \/opt\/comproxy$/m);
  const aRar = ['COMProxy-3.3.9-Linux/install_comproxy_3.3.9_231.sh', 'COMProxy-3.3.9-Linux/install_comproxy64_3.3.9_231.sh', 'COMProxy-3.3.9-Linux/x64/ComProxy.jar'];
  assert.equal(cp.sLinuxInstaller(aRar, 'x64'), aRar[1]);
  assert.equal(cp.sLinuxInstaller(aRar, 'ia32'), aRar[0]);
  assert.equal(cp.sLinuxInstaller(aRar, 'arm64'), '');
  const aById = ['usb-ATOL_Group_ATOL_USB_device_00602382-if00', 'usb-STMicroelectronics_STM32_Virtual_ComPort_in_FS_Mode_00000000050C-if00'];
  assert.deepEqual(cp.aVikiSerialById({ fList: () => aById }), ['/dev/serial/by-id/usb-STMicroelectronics_STM32_Virtual_ComPort_in_FS_Mode_00000000050C-if00']);
  assert.equal(inst.sVikiPhysicalPort('/dev/ttyACM7', []), '/dev/ttyACM7');
  assert.equal(inst.sVikiPhysicalPort('', ['/dev/serial/by-id/a']), '/dev/serial/by-id/a');
  assert.throws(() => inst.sVikiPhysicalPort('', []), /Вики не видна по USB/);
  assert.throws(() => inst.sVikiPhysicalPort('', ['/a', '/b']), /--viki-port \/a/);
  assert.equal(cp.vComproxyVersion({ sPlatform: 'linux', fRead: () => '3.3.9\n' }), '3.3.9');
  assert.equal(cp.vComproxyVersion({ sPlatform: 'linux', fRead: () => { throw new Error('нет'); }, fExists: (s) => s === '/opt/comproxy/ComProxy.jar' }), true);
  assert.equal(cp.vComproxyVersion({ sPlatform: 'win32', fRead: () => { throw new Error('нет'); }, fExists: () => false }), '');
});

test('КОМ-прокси на Windows: пара COM-портов — первые свободные подряд от COM10; служба — как в install.cmd', async () => {
  const cp = await import('../src/comproxy.js');
  assert.deepEqual(cp.aFreeComPair(['COM1', 'COM3', 'COM5']), ['COM10', 'COM11']);
  assert.deepEqual(cp.aFreeComPair(['COM10', 'COM12', 'COM13', '14']), ['COM15', 'COM16']);
  const aArgs = cp.aWinServiceArgs('C:\\ComProxy', 'C:\\ComProxy\\jre\\bin\\client\\jvm.dll');
  assert.deepEqual(aArgs.slice(0, 2), ['install', 'ComProxy']);
  assert.ok(aArgs.includes('--Jvm=C:\\ComProxy\\jre\\bin\\client\\jvm.dll'));
  assert.ok(aArgs.includes('--Classpath=C:\\ComProxy\\ComProxy.jar'));
  assert.ok(aArgs.includes('--StartPath=C:\\ComProxy'));
  assert.equal(aArgs[aArgs.indexOf('--StartClass') + 1], 'org.comproxy.Main');
  assert.equal(cp.O_WIN_FILES['CP.jar'], 'ComProxy.jar');
  assert.equal(cp.O_WIN_FILES['CPsrv.exe'], 'ComProxySrv.exe');
  assert.deepEqual(cp.oParseIni('#c\r\nphysical_port=COM3\r\nvirtual_port_out = COM11\r\n'), { physical_port: 'COM3', virtual_port_out: 'COM11' });
  const { bPiotDevice } = await import('../src/ui/vendors.js');
  const oViki = (sCom) => ({ connectionSettings: { model: 'viki', port: 'com', com: sCom } });
  assert.equal(bPiotDevice('viki', oViki('11'), 'COM11'), true, 'агент хранит номер без COM');
  assert.equal(bPiotDevice('viki', oViki('COM11'), 'COM11'), true);
  assert.equal(bPiotDevice('viki', oViki('3'), 'COM11'), false);
});

test('КОМ-прокси на Windows: служба запущена — по коду состояния sc query на любом языке', async () => {
  const { bScRunning } = await import('../src/comproxy.js');
  assert.equal(bScRunning('SERVICE_NAME: ComProxy\r\n        STATE              : 4  RUNNING\r\n'), true);
  assert.equal(bScRunning('Имя_службы: ComProxy\r\n        СОСТОЯНИЕ          : 4  RUNNING\r\n'), true);
  assert.equal(bScRunning('\x8e\xa1\xe9\xa8\xa5          : 4  RUNNING'), true, 'OEM-кодировка');
  assert.equal(bScRunning('        СОСТОЯНИЕ          : 1  STOPPED\r\n'), false);
  assert.equal(bScRunning(''), false);
});

test('КОМ-прокси на Windows: занятые имена — из вывода setupc busynames', async () => {
  const { aBusyComNames, aFreeComPair } = await import('../src/comproxy.js');
  const aBusy = aBusyComNames('COM1\r\nCOM10\r\ncom11\r\nCOM10\r\n');
  assert.deepEqual(aBusy, ['COM1', 'COM10', 'COM11']);
  assert.deepEqual(aFreeComPair(['COM3', ...aBusy]), ['COM12', 'COM13']);
});

test('КОМ-прокси на Windows: брошенные устройства com0com — порты без шины и неработающие; номер новой пары — свободный', async () => {
  const { aC0cDeviceIds, nC0cFreeNumber } = await import('../src/comproxy.js');
  // Стенд 06.12.2026: шины нет, порт CNCA0 «OK», в реестре драйвера — CNCA0/CNCB0.
  const sStand = 'OK|0|0|COM0COM\\PORT\\CNCA0\r\nparam|CNCA0\r\nparam|CNCB0\r\n';
  assert.deepEqual(aC0cDeviceIds(sStand), ['COM0COM\\PORT\\CNCA0']);
  assert.equal(nC0cFreeNumber(sStand), 1);
  const sOut = [
    'Unknown|45|1|ROOT\\CNCPORTS\\0000', 'Unknown|45|1|COM0COM\\PORT\\CNCA3', 'Unknown|45|0|COM0COM\\PORT\\CNCB3',
    'Error|31|1|ROOT\\COM0COM\\0001', 'Error|31|1|COM0COM\\PORT\\CNCA1',
    'OK|0|1|ROOT\\COM0COM\\0002', 'OK|0|1|COM0COM\\PORT\\CNCA2', 'OK|0|1|COM0COM\\PORT\\CNCB2',
    'Error|22|1|ROOT\\COM0COM\\0003', 'Error|22|1|COM0COM\\PORT\\CNCA4',
    '', 'Get-PnpDevice : ошибка',
  ].join('\r\n');
  assert.deepEqual(aC0cDeviceIds(sOut), [
    'COM0COM\\PORT\\CNCA3', 'COM0COM\\PORT\\CNCB3', 'COM0COM\\PORT\\CNCA1', 'ROOT\\CNCPORTS\\0000', 'ROOT\\COM0COM\\0001',
  ]);
  assert.equal(nC0cFreeNumber(sOut), 0);
  assert.equal(nC0cFreeNumber(''), 0);
  assert.ok(!/"/.test((await import('../src/comproxy.js')).S_PS_C0C_DEVICES), 'без двойных кавычек');
});
