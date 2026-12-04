// Чтение zip без зависимостей: архив дистрибутива ТС ПИоТ из кабинета ЕСП
// (esmpack_<ос>_<версия>.zip, до 600 МБ) и вложенный в него архив пакетов
// драйвера АТОЛ для Linux. Писатель zip у сборки свой (scripts/zip.mjs), а
// читателя в Node нет — ни в 12 (Windows 7), ни в новых.
//
// Что умеет: центральный каталог, методы «без сжатия» (0) и deflate (8),
// имена в UTF-8 (флаг 11) или в CP866 (старые архиваторы Windows), проверка
// CRC-32 и размера. Zip64 (архивы и файлы больше 4 ГБ) — нет: дистрибутивы
// меньше. Распаковка — потоком, файл целиком в память не читается. Путь с «..»
// или абсолютный — ошибка: архив не может писать за пределы каталога.

import { closeSync, createReadStream, createWriteStream, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { createInflateRaw } from 'node:zlib';
import { pipeline } from './fsx.js';

const N_EOCD = 0x06054b50;
const N_CENTRAL = 0x02014b50;
const N_LOCAL = 0x04034b50;

// CP866: 0x80–0xAF — А…п, 0xE0–0xEF — р…я, 0xF0/0xF1 — Ё/ё; прочее — «?».
function sCp866(oBuf) {
  let s = '';
  for (const n of oBuf) {
    if (n < 0x80) s += String.fromCharCode(n);
    else if (n <= 0xaf) s += String.fromCharCode(0x410 + n - 0x80);
    else if (n >= 0xe0 && n <= 0xef) s += String.fromCharCode(0x440 + n - 0xe0);
    else if (n === 0xf0) s += 'Ё';
    else if (n === 0xf1) s += 'ё';
    else s += '?';
  }
  return s;
}

function oReadAt(nFd, nPos, nLen) {
  const o = Buffer.alloc(nLen);
  const nRead = readSync(nFd, o, 0, nLen, nPos);
  return o.subarray(0, nRead);
}

/**
 * Записи архива: [{ sName, bDir, nMethod, nSize, nCompSize, nCrc, nOffset }].
 * Не zip или повреждён — ошибка с понятным текстом.
 */
export function aZipEntries(sFile) {
  const nFd = openSync(sFile, 'r');
  try {
    const nFileSize = fstatSync(nFd).size;
    // Конец центрального каталога: 22 байта + комментарий до 64 КБ.
    const nTail = Math.min(nFileSize, 22 + 0xffff);
    const oTail = oReadAt(nFd, nFileSize - nTail, nTail);
    let nEocd = -1;
    for (let n = oTail.length - 22; n >= 0; n -= 1) {
      if (oTail.readUInt32LE(n) === N_EOCD) { nEocd = n; break; }
    }
    if (nEocd < 0) throw new Error('Это не zip-архив или он загружен не полностью');
    const nCount = oTail.readUInt16LE(nEocd + 10);
    const nDirSize = oTail.readUInt32LE(nEocd + 12);
    const nDirOffset = oTail.readUInt32LE(nEocd + 16);
    if (nCount === 0xffff || nDirSize === 0xffffffff || nDirOffset === 0xffffffff) throw new Error('Архив zip64 (больше 4 ГБ) не поддерживается');
    if (nDirOffset + nDirSize > nFileSize) throw new Error('Архив загружен не полностью');
    const oDir = oReadAt(nFd, nDirOffset, nDirSize);
    const aEntries = [];
    let nPos = 0;
    for (let i = 0; i < nCount; i += 1) {
      if (nPos + 46 > oDir.length || oDir.readUInt32LE(nPos) !== N_CENTRAL) throw new Error('Архив повреждён: центральный каталог');
      const nFlags = oDir.readUInt16LE(nPos + 8);
      const nNameLen = oDir.readUInt16LE(nPos + 28);
      const nExtraLen = oDir.readUInt16LE(nPos + 30);
      const nCommentLen = oDir.readUInt16LE(nPos + 32);
      const oName = oDir.subarray(nPos + 46, nPos + 46 + nNameLen);
      const sName = (nFlags & 0x800 ? oName.toString('utf8') : sCp866(oName)).replace(/\\/g, '/');
      const oEntry = {
        sName,
        bDir: sName.endsWith('/'),
        nFlags,
        nMethod: oDir.readUInt16LE(nPos + 10),
        nCrc: oDir.readUInt32LE(nPos + 16),
        nCompSize: oDir.readUInt32LE(nPos + 20),
        nSize: oDir.readUInt32LE(nPos + 24),
        nOffset: oDir.readUInt32LE(nPos + 42),
      };
      if (oEntry.nCompSize === 0xffffffff || oEntry.nSize === 0xffffffff || oEntry.nOffset === 0xffffffff) {
        throw new Error(`Файл больше 4 ГБ в архиве не поддерживается: ${sName}`);
      }
      aEntries.push(oEntry);
      nPos += 46 + nNameLen + nExtraLen + nCommentLen;
    }
    return aEntries;
  } finally {
    closeSync(nFd);
  }
}

const A_CRC_TABLE = (() => {
  const a = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    a[n] = c;
  }
  return a;
})();

/** Поток-счётчик: CRC-32 и размер того, что прошло через него. */
function oCrcCounter() {
  let nCrc = -1;
  const oStream = new Transform({
    transform(oChunk, _sEnc, fDone) {
      for (let n = 0; n < oChunk.length; n += 1) nCrc = A_CRC_TABLE[(nCrc ^ oChunk[n]) & 0xff] ^ (nCrc >>> 8);
      oStream.nSize += oChunk.length;
      fDone(null, oChunk);
    },
  });
  oStream.nSize = 0;
  oStream.nCrc = () => (nCrc ^ -1) >>> 0;
  return oStream;
}

/** Безопасный путь записи sName внутри sDestDir (без «..» и абсолютных путей). */
export function sZipSafePath(sDestDir, sName) {
  const aParts = sName.split('/').filter((s) => s && s !== '.');
  if (sName.startsWith('/') || /^[A-Za-z]:/.test(sName) || aParts.includes('..') || !aParts.length) {
    throw new Error(`Недопустимый путь в архиве: ${sName}`);
  }
  const sDest = resolve(sDestDir);
  const sPath = resolve(sDest, ...aParts);
  if (relative(sDest, sPath).startsWith('..')) throw new Error(`Недопустимый путь в архиве: ${sName}`);
  return sPath;
}

/** Распаковать одну запись архива sFile в файл sOut (каталоги создаются). */
export async function pExtractZipEntry(sFile, oEntry, sOut) {
  if (oEntry.nFlags & 1) throw new Error(`Файл в архиве зашифрован: ${oEntry.sName}`);
  if (oEntry.nMethod !== 0 && oEntry.nMethod !== 8) throw new Error(`Неизвестный метод сжатия ${oEntry.nMethod}: ${oEntry.sName}`);
  const nFd = openSync(sFile, 'r');
  let nData;
  try {
    const oLocal = oReadAt(nFd, oEntry.nOffset, 30);
    if (oLocal.length < 30 || oLocal.readUInt32LE(0) !== N_LOCAL) throw new Error(`Архив повреждён: ${oEntry.sName}`);
    nData = oEntry.nOffset + 30 + oLocal.readUInt16LE(26) + oLocal.readUInt16LE(28);
  } finally {
    closeSync(nFd);
  }
  mkdirSync(dirname(sOut), { recursive: true });
  const oCounter = oCrcCounter();
  if (oEntry.nCompSize === 0) {
    // Пустой файл без сжатия: читать нечего (у deflate даже пустой поток — 2 байта).
    writeFileSync(sOut, '');
  } else {
    const aStreams = [createReadStream(sFile, { start: nData, end: nData + oEntry.nCompSize - 1 })];
    if (oEntry.nMethod === 8) aStreams.push(createInflateRaw());
    aStreams.push(oCounter, createWriteStream(sOut));
    await pipeline(...aStreams);
  }
  if (oCounter.nSize !== oEntry.nSize || oCounter.nCrc() !== oEntry.nCrc) {
    throw new Error(`Архив повреждён (контрольная сумма не сходится): ${oEntry.sName}`);
  }
}

/**
 * Распаковать из sFile записи, для которых fWant(sName) — true, в sDestDir с
 * теми же путями. Возвращает пути распакованных файлов.
 */
export async function pExtractZip(sFile, sDestDir, fWant = () => true) {
  const aOut = [];
  for (const oEntry of aZipEntries(sFile)) {
    if (oEntry.bDir || !fWant(oEntry.sName)) continue;
    const sOut = sZipSafePath(sDestDir, oEntry.sName);
    await pExtractZipEntry(sFile, oEntry, sOut);
    aOut.push(sOut);
  }
  return aOut;
}
