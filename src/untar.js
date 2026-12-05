// tar.gz, приклеенный к shell-скрипту: так устроены установщики для Linux,
// которые мастер ТС ПИоТ Вики разбирает сам, не запуская их:
//   — esm_<в>_ubuntu22.run из архива ЕСП (после строки __ARCHIVE_BELOW__):
//     внутри root/ubuntu/update/esm/*.deb — ЕСМ, esm-csi-dkkt и Qt5. Сам .run
//     рассчитан на кассовые образы Кристалла (запускает их update_ubuntu.sh,
//     на обычной системе ничего не ставит) и подменяет /bin/sh на busybox;
//   — install_comproxy[64]_<в>.sh КОМ-прокси Кристалла (после
//     __TARFILE_FOLLOWS__): каталог /opt/comproxy. Скрипт написан под bash, но
//     с #!/bin/sh — на Debian (dash) его ветка установки не срабатывает.
// Файлы — десятки мегабайт, читаются в память целиком (команда установки,
// не агент); Node 12 — без новых API.

import { readFileSync, writeFileSync, mkdirSync, chmodSync, symlinkSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname } from 'node:path';
import { rmSync } from './fsx.js';
import { sZipSafePath } from './unzip.js';

/** Смещение tar.gz после строки-метки (sMarker + \n) в скрипте; -1 — метки нет. */
export function nPayloadOffset(aScript, sMarker) {
  const aNeedle = Buffer.from(`\n${sMarker}\n`);
  const n = aScript.indexOf(aNeedle);
  return n < 0 ? -1 : n + aNeedle.length;
}

const sField = (a, nFrom, nLen) => {
  const aPart = a.subarray(nFrom, nFrom + nLen);
  const nZero = aPart.indexOf(0);
  return aPart.subarray(0, nZero < 0 ? nLen : nZero).toString('utf8');
};
const nOctal = (a, nFrom, nLen) => parseInt(sField(a, nFrom, nLen).trim() || '0', 8) || 0;

/**
 * Записи tar: [{ sName, sType: 'file' | 'dir' | 'link', nMode, sLink, aData }].
 * Понимает ustar (prefix) и длинные имена GNU (тип L); остальное пропускает.
 */
export function aTarEntries(aTar) {
  const aOut = [];
  let nPos = 0;
  let sLongName = '';
  while (nPos + 512 <= aTar.length) {
    const aHead = aTar.subarray(nPos, nPos + 512);
    if (aHead.every((n) => n === 0)) break;
    const nSize = nOctal(aHead, 124, 12);
    const sFlag = String.fromCharCode(aHead[156] || 48);
    const aData = aTar.subarray(nPos + 512, nPos + 512 + nSize);
    nPos += 512 + Math.ceil(nSize / 512) * 512;
    if (sFlag === 'L') { sLongName = sField(aData, 0, aData.length); continue; }
    const sPrefix = aHead.subarray(257, 263).toString('latin1').startsWith('ustar') ? sField(aHead, 345, 155) : '';
    let sName = sLongName || (sPrefix ? `${sPrefix}/${sField(aHead, 0, 100)}` : sField(aHead, 0, 100));
    sLongName = '';
    sName = sName.replace(/^\.\//, '');
    if (!sName || sName === '.') continue;
    const nMode = nOctal(aHead, 100, 8);
    if (sFlag === '0' || sFlag === '\0' || sFlag === '7') aOut.push({ sName, sType: 'file', nMode, sLink: '', aData });
    else if (sFlag === '5') aOut.push({ sName: sName.replace(/\/$/, ''), sType: 'dir', nMode, sLink: '', aData: null });
    else if (sFlag === '2') aOut.push({ sName, sType: 'link', nMode, sLink: sField(aHead, 157, 100), aData: null });
  }
  return aOut;
}

/** Записи tar.gz, приклеенного к скрипту sFile после метки. Нет метки — ошибка. */
export function aScriptPayload(sFile, sMarker) {
  const aScript = readFileSync(sFile);
  const nAt = nPayloadOffset(aScript, sMarker);
  if (nAt < 0) throw new Error(`${sFile}: нет архива после ${sMarker}`);
  return aTarEntries(gunzipSync(aScript.subarray(nAt)));
}

/**
 * Записать записи в каталог (пути — только внутрь него, как в zip). fWant(sName)
 * — какие брать. Символьные ссылки — только относительные внутрь каталога.
 * Возвращает имена записанных файлов.
 */
export function aWriteEntries(aEntries, sDest, fWant = () => true) {
  const aWritten = [];
  for (const o of aEntries) {
    if (!fWant(o.sName)) continue;
    const sTo = sZipSafePath(sDest, o.sName);
    if (o.sType === 'dir') { mkdirSync(sTo, { recursive: true }); continue; }
    mkdirSync(dirname(sTo), { recursive: true });
    if (o.sType === 'link') {
      if (o.sLink.startsWith('/') || o.sLink.split('/').includes('..')) continue;
      try { rmSync(sTo, { force: true }); } catch { /* нет — и ладно */ }
      symlinkSync(o.sLink, sTo);
      continue;
    }
    writeFileSync(sTo, o.aData);
    if (process.platform !== 'win32') chmodSync(sTo, (o.nMode & 0o777) | 0o600);
    aWritten.push(o.sName);
  }
  return aWritten;
}
