// ЕСМ «под ключ» (src/esm.js) — против поддельного оркестратора: ответы — как у
// ЕСМ 1.6.4.3 на стенде 04.12.2026.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const oFake = {
  bShiftOpened: false,
  aInstances: [],
  aCalls: [],
  bRegistered: false,
  bNoLicense: false, // сервер ЕСП лицензии не выдал (боевая АТОЛ 30Ф, 07.12.2026)
};

const oServer = createServer((oReq, oRes) => {
  let sBody = '';
  oReq.on('data', (c) => { sBody += c; });
  oReq.on('end', () => {
    const oBody = sBody ? JSON.parse(sBody) : null;
    oFake.aCalls.push([oReq.method, oReq.url, oBody]);
    const fJson = (n, o) => { oRes.writeHead(n, { 'Content-Type': 'application/json' }); oRes.end(JSON.stringify(o)); };
    if (oReq.url === '/api/v1/info') return fJson(200, { version: '1.6.4.3' });
    if (oReq.url === '/api/v1/dkktList') {
      return fJson(200, { kkt: [{ kktSerial: '00106106023823', fnSerial: '9999999999999999', kktInn: '560905909002', kktRnm: '0000000001014825',
        modelName: 'АТОЛ 30Ф', dkktVersion: '10.10.9.20', dkktPort: '4042', manufacturer: 'АТОЛ', shiftState: oFake.bShiftOpened ? 'Открыта' : 'Закрыта' }] });
    }
    if (oReq.url === '/api/v1/instances/info') {
      if (!oFake.aInstances.length) { oRes.writeHead(204); return oRes.end(); }
      return fJson(200, { instances: oFake.aInstances });
    }
    if (oReq.method === 'POST' && oReq.url === '/api/v1/tspiot') {
      oFake.aInstances.push({ ...oBody, serviceState: 'Работает' });
      return fJson(201, { ...oBody, serviceState: 'Работает' });
    }
    if (oReq.method === 'PUT' && oReq.url === '/api/v1/tspiot') {
      // Без лицензии ЕСМ отвечает так же, но регистрации нет.
      if (oFake.bNoLicense) return fJson(200, {});
      oFake.bRegistered = true;
      return fJson(201, { tspiotId: 'test-tspiot-id' });
    }
    if (oReq.url.startsWith('/api/v1/instances/info/')) {
      return fJson(200, { state: oFake.bRegistered ? 'Зарегистрирован' : 'Не зарегистрирован', clientPort: 51401,
        licenses: oFake.bNoLicense ? [] : [{ isActive: true, activeTill: '2027-01-03 23:59:59' }],
        regData: oFake.bRegistered ? { tspiotId: 'test-tspiot-id', kktSerial: '00106106023823' } : {} });
    }
    if (oReq.url.startsWith('/api/v1/status/')) {
      return fJson(200, { esp: { code: 0, error: '' }, gismt: { code: 1, error: 'Ошибка регистрации в ГИС МТ' },
        lm: { code: 1, error: 'ЛМ ЧЗ не найден' }, controlModule: { code: 4, status: 'ЕСМ в процессе регистрации в ГИС МТ' } });
    }
    if (oReq.url.startsWith('/api/v1/instances/lm/')) {
      // Как у ЕСМ 1.6.4.3 и ЛМ ЧЗ 2.7.1 на стенде 05.12.2026.
      return fJson(200, { controllerVersion: '1.6.4.3', code: 0,
        lmStatus: { dbState: {}, name: 'regime', operationMode: 'active', serviceUrl: 'https://rsapi.crpt.ru', status: 'not_configured', version: '2.7.1-45' } });
    }
    if (oReq.url === '/api/v2/status') {
      // Сам ЛМ ЧЗ (:5995) — как на Windows 05.12.2026 после запуска служб.
      return fJson(200, { serviceUrl: 'https://rsapi.crpt.ru', operationMode: 'active', lastSync: 0, dbState: {}, inst: '', version: '2.7.1-1', status: 'not_configured', name: 'regime' });
    }
    if (oReq.method === 'POST' && oReq.url.startsWith('/api/v1/notifications/')) {
      // Как в журнале оркестратора 07.12.2026.
      return fJson(200, { notifications: oFake.bNoLicense
        ? [{ id: 6, dateTime: '2026-12-07T14:15:42Z', notificationModule: 'ESP', header: 'ЕСМ', message: 'Ошибка проверки лицензии', isRead: false }]
        : [] });
    }
    if (oReq.url.startsWith('/api/v1/settings/lm/')) {
      if (oReq.method === 'PUT') return fJson(200, {});
      return fJson(200, { address: '127.0.0.1', port: 50063, login: 'admin', password: 'admin' });
    }
    fJson(400, { error: { code: 1001, text: 'Некорректное тело запроса' } });
  });
});

let esm;
before(async () => {
  await new Promise((f) => oServer.listen(0, '127.0.0.1', f));
  process.env.KKT_AGENT_ESM_URL = `http://127.0.0.1:${oServer.address().port}`;
  process.env.KKT_AGENT_LM_URL = process.env.KKT_AGENT_ESM_URL;
  esm = await import('../src/esm.js');
});
after(() => oServer.close());

test('ЕСМ: ККТ по заводскому номеру, без экземпляра — не зарегистрирован', async () => {
  const oState = await esm.pEsmState('106106023823');
  assert.equal(oState.available, true);
  assert.equal(oState.kkt.serial, '00106106023823', 'ведущие нули номера не мешают');
  assert.equal(oState.kkt.shiftOpened, false);
  assert.equal(oState.instance, null);
  assert.equal((await esm.pEsmState('123')).kkt, null, 'чужая ККТ — не найдена');
});

test('ЕСМ: регистрация — только при открытой смене; экземпляр создаётся, затем регистрируется', async () => {
  await assert.rejects(esm.pEsmRegister('00106106023823'), /Смена на ККТ закрыта/);
  oFake.bShiftOpened = true;
  oFake.aCalls = [];
  const { tspiotId, state: oState } = await esm.pEsmRegister('00106106023823');
  assert.equal(tspiotId, 'test-tspiot-id');
  const oPost = oFake.aCalls.find(([m, u]) => m === 'POST' && u === '/api/v1/tspiot');
  assert.deepEqual(oPost[2], { id: '00106106023823', port: 50401, softPort: 51401, dkktPort: 4042 });
  const oPut = oFake.aCalls.find(([m, u]) => m === 'PUT' && u === '/api/v1/tspiot');
  assert.deepEqual(oPut[2], { id: '00106106023823', kktSerial: '00106106023823', fnSerial: '9999999999999999', kktInn: '560905909002' });
  assert.equal(oState.instance.registered, true);
  assert.equal(oState.instance.license.till, '2027-01-03 23:59:59');
  assert.equal(oState.status.gismt.ok, false);
  assert.equal(oState.status.esp.ok, true);
  assert.equal(oState.piotUrl, 'https://localhost:51401');
  assert.deepEqual(oState.lm, { address: '127.0.0.1', port: 50063, login: 'admin' }, 'пароль ЛМ ЧЗ наружу не отдаётся');
  assert.deepEqual(oState.lmState, { status: 'not_configured', version: '2.7.1-45', lastSync: '', error: '' });
  // Повторная регистрация — без второго экземпляра.
  oFake.aCalls = [];
  await esm.pEsmRegister('00106106023823');
  assert.equal(oFake.aCalls.filter(([m, u]) => m === 'POST' && u === '/api/v1/tspiot').length, 0);
});

test('ЕСМ: смена у ККТ важнее текста ЕСМ — истекла: отказ без запроса в ЕСМ, открыта: регистрирует', async () => {
  oFake.bShiftOpened = false;
  oFake.aCalls = [];
  await assert.rejects(esm.pEsmRegister('00106106023823', { sShift: 'expired' }), /больше 24 часов/);
  assert.equal(oFake.aCalls.length, 0, 'в ЕСМ не обращались');
  await assert.rejects(esm.pEsmRegister('00106106023823', { sShift: 'closed' }), /закрыта/);
  const { tspiotId } = await esm.pEsmRegister('00106106023823', { sShift: 'opened' });
  assert.equal(tspiotId, 'test-tspiot-id', 'ЕСМ пишет «Закрыта», но ККТ говорит «открыта» — регистрируем');
  oFake.bShiftOpened = true;
});

test('ЕСМ: данные принял, а лицензии ЕСП нет — регистрация не «успешна», причина в состоянии', async () => {
  const bWas = oFake.bRegistered;
  oFake.bShiftOpened = true;
  oFake.bRegistered = false;
  oFake.bNoLicense = true;
  try {
    await assert.rejects(esm.pEsmRegister('00106106023823', { nWaitMs: 0 }), /не выдал лицензию ЕСМ.*lk\.ao-esp\.ru/);
    const oState = await esm.pEsmState('00106106023823');
    assert.equal(oState.instance.registered, false);
    assert.match(oState.regProblem.text, /лицензию/);
  } finally {
    oFake.bNoLicense = false;
    oFake.bRegistered = bWas;
  }
});

test('ЕСМ: причина нерегистрации — только уведомление ЕСП о лицензии и без активной лицензии', () => {
  const aNotes = [{ notificationModule: 'ESP', header: 'ЕСМ', message: 'Ошибка проверки лицензии', dateTime: 't' }];
  assert.match(esm.oRegProblemOf(aNotes, null).text, /не выдал лицензию/);
  assert.equal(esm.oRegProblemOf(aNotes, { isActive: true }), null);
  assert.equal(esm.oRegProblemOf([{ notificationModule: 'DKKT', message: 'Нет доступа к ДККТ' }], null), null);
});

test('ЕСМ: учётка ЛМ ЧЗ — адрес контроллера сохраняется, без логина и пароля — отказ', async () => {
  await assert.rejects(esm.pEsmSetLm('00106106023823', { login: 'a' }), /логин и пароль/);
  oFake.aCalls = [];
  await esm.pEsmSetLm('00106106023823', { login: 'user', password: 'secret' });
  const oPut = oFake.aCalls.find(([m, u]) => m === 'PUT' && u.startsWith('/api/v1/settings/lm/'));
  assert.deepEqual(oPut[2], { address: '127.0.0.1', port: 50063, login: 'user', password: 'secret' });
});

test('ЕСМ не отвечает — состояние с причиной, а не исключение', async () => {
  const sWas = process.env.KKT_AGENT_ESM_URL;
  // Модуль берёт адрес при загрузке — отдельная копия модуля с мёртвым адресом.
  process.env.KKT_AGENT_ESM_URL = 'http://127.0.0.1:9';
  const esmDead = await import('../src/esm.js?dead');
  process.env.KKT_AGENT_ESM_URL = sWas;
  const oState = await esmDead.pEsmState('');
  assert.equal(oState.available, false);
  assert.match(oState.error, /ЕСМ не отвечает/);
});

test('ЕСМ: состояние ЛМ ЧЗ — время синхронизации в секундах и миллисекундах, ошибка контроллера', () => {
  assert.equal(esm.oLmStateOf({ lmStatus: { status: 'ready', lastSync: 1796400000 } }).lastSync, new Date(1796400000e3).toISOString());
  assert.equal(esm.oLmStateOf({ lmStatus: { status: 'ready', lastSync: 1796400000123 } }).lastSync, new Date(1796400000123).toISOString());
  assert.equal(esm.oLmStateOf({ error: 'ЛМ Контроллер не смог найти ЛМ ЧЗ' }).error, 'ЛМ Контроллер не смог найти ЛМ ЧЗ');
});

test('ЕСМ не знает состояния ЛМ ЧЗ — спросить сам ЛМ ЧЗ; не отвечает — «не запущен»', async () => {
  assert.deepEqual(await esm.pLmDirectState('ЛМ контроллер не найден'),
    { status: 'not_configured', version: '2.7.1-1', lastSync: '', error: '', controllerError: 'ЛМ контроллер не найден' });
  process.env.KKT_AGENT_LM_URL = 'http://127.0.0.1:9';
  const esmNoLm = await import('../src/esm.js?nolm');
  process.env.KKT_AGENT_LM_URL = process.env.KKT_AGENT_ESM_URL;
  assert.match((await esmNoLm.pLmDirectState('ЛМ контроллер не найден')).error, /ЛМ ЧЗ не запущен/);
});

test('ЕСМ: причина, почему нет регистрации в ГИС МТ — из уведомлений', () => {
  const fNote = (message, notificationModule = 'GISMT') => ({ notificationType: 'ERR', notificationModule, header: 'Установка КК', message, dateTime: '2026-12-05T05:01:17Z' });
  assert.equal(esm.oGismtProblemOf([]), null);
  assert.match(esm.oGismtProblemOf([fNote('error 2021: Ошибка чтения данных из ДККТ [param: Запрещена работа с маркированным товарами]', 'DKKT')]).text, /перерегистрируйте ККТ/);
  const oMgm = esm.oGismtProblemOf([fNote('Не удалось проверить состояние: -928')], '9999999999999999');
  assert.match(oMgm.text, /-928.*МГМ/);
  assert.doesNotMatch(esm.oGismtProblemOf([fNote('Не удалось проверить состояние: -928')], '7281440500123456').text, /МГМ/);
  assert.match(esm.oGismtProblemOf([fNote('error 2032: Не удалось получить ФН SID: [extends: kk auth retry]')]).text, /не принял подтверждение от ФН$/);
  assert.equal(esm.oGismtProblemOf([fNote('что-то новое')]).text, 'Установка КК: что-то новое');
});
