// Порт ККТ по устройству, а не по номеру (Linux). Номера /dev/ttyACM*,
// /dev/ttyUSB* раздаются при подключении по порядку и после перезагрузки
// бывают другими: 02.12.2026 у Вики был /dev/ttyACM0, а после перезагрузки им
// стал COM-интерфейс АТОЛ, и агент раз в 5 секунд ломился в чужой порт.
// Ссылки /dev/serial/by-id/… названы по производителю, модели и заводскому
// номеру USB-устройства и от порядка не зависят — их и сохраняем. Открывает
// serialport и ссылку (это обычный путь к устройству).
// На Windows номер COM-порта закреплён за устройством самой системой.

import { readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const S_BY_ID = '/dev/serial/by-id';

/** Настоящий путь устройства (ссылка by-id → /dev/ttyACM2); не вышло — как есть. */
export function sRealPort(sPath) {
  try {
    return realpathSync(String(sPath));
  } catch {
    return String(sPath ?? '');
  }
}

/** Устойчивый путь порта: /dev/ttyACM2 → /dev/serial/by-id/…; нет ссылки — как есть. */
export function sStablePort(sPath, { sDir = S_BY_ID, sPlatform = process.platform, sDev = '/dev/' } = {}) {
  const s = String(sPath ?? '');
  if (sPlatform !== 'linux' || !s.startsWith(sDev) || s.startsWith(sDir + '/')) return s;
  let aNames;
  try {
    aNames = readdirSync(sDir);
  } catch {
    return s; // ни одного USB-порта с заводским номером — каталога нет
  }
  const sReal = sRealPort(s);
  const sName = aNames.sort().find((n) => sRealPort(join(sDir, n)) === sReal);
  return sName ? join(sDir, sName) : s;
}

/** Один ли это порт: ссылка by-id и /dev/ttyACM2 — да. */
export const bSamePort = (a, b) => Boolean(a) && Boolean(b) && sRealPort(a) === sRealPort(b);
