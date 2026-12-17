import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { RefreshCw, ChevronDown, Send, AlertTriangle } from 'lucide-react';
import { useI18n } from './i18n';

// ============================================================================
// НАСТРОЙКИ ПОДКЛЮЧЕНИЯ К GOOGLE ТАБЛИЦЕ (через Apps Script)
// ============================================================================
const SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbz-tFsTrpz3iqxIESVW1LsHhv51aoVDqHdOdM1aGcvZiYfFXqWPuIiLWmrATGF325h-9Q/exec';
// Код клиента берётся из адреса страницы: ?token=КОД. Без кода данные не запрашиваются.
// Коды лежат в листе «_Клиенты», колонка C.

const POLL_MS = 12000;

// Настраиваемые нормативы SLA в рабочих часах (Пн–Пт, 8 ч/день):
// 16 р.ч. = 2 раб. дня, 40 р.ч. = 5 раб. дней, 80 р.ч. = 10 раб. дней.
const SLA_LIMIT_RECRUITER_HOURS = 40;
const SLA_LIMIT_CLIENT_HOURS = 80;

// Прямой чат с менеджером для кнопок «Обсудить с рекрутером» в демо-кабинете (?demo=1)
const DEMO_MANAGER_USERNAME = 'Novikova_Evgenia1';
function buildDemoRecruiterUrl(companyName, locale) {
  const companyPart = companyName ? ` (${companyName})` : '';
  const text = locale === 'en'
    ? `Hello! I reviewed the Solid HR demo portal${companyPart} and would like to discuss hiring for our open roles.`
    : `Здравствуйте! Посмотрел демо-кабинет Solid HR${companyPart}, хочу обсудить подбор и сроки закрытия наших вакансий.`;
  return `https://t.me/${DEMO_MANAGER_USERNAME}?text=${encodeURIComponent(text)}`;
}

// ============================================================================
// JSONP: единственный способ, который стабильно работает с Apps Script из браузера (без CORS)
// ============================================================================
function jsonp(params, timeoutMs = 45000) {
  return new Promise((resolve) => {
    const cb = 'solid_cb_' + Date.now() + '_' + Math.floor(Math.random() * 100000);
    const s = document.createElement('script');
    let done = false;
    let timer;
    const end = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Заглушка: запоздавший ответ после таймаута не должен давать ReferenceError.
      window[cb] = () => {};
      setTimeout(() => { try { delete window[cb]; } catch (e) { window[cb] = undefined; } }, 120000);
      if (s.parentNode) s.parentNode.removeChild(s);
      resolve(r);
    };
    timer = setTimeout(() => end({ ok: false, error: 'network' }), timeoutMs);
    window[cb] = end;
    s.onerror = () => end({ ok: false, error: 'network' });
    const q = Object.keys(params)
      .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])))
      .join('&');
    s.src = `${SCRIPT_URL}?client=1&${q}&callback=${cb}&_t=${Date.now()}`;
    document.body.appendChild(s);
  });
}

// ============================================================================
// ПРИЧИНЫ ОТКАЗОВ: на случай старых названий в данных
// ============================================================================
function normalizeReasonKey(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return 'Другое';
  const l = clean.toLowerCase();
  if (/зарплат|оплат|бюджет|\bзп\b/.test(l)) return 'Зарплатные ожидания';
  if (/опыт/.test(l)) return 'Недостаточно опыта';
  if (/соискател|кандидат|кондидат/.test(l)) return 'Отказ кандидата';
  if (/локац|удален|график/.test(l)) return 'Локация / график';
  if (/не выходит|связ|недозвон/.test(l)) return 'Не выходит на связь';
  if (/заказчик/.test(l)) return 'Отклонен заказчиком';
  return clean;
}

function mergeReasons(obj = {}) {
  const out = {};
  Object.entries(obj).forEach(([k, v]) => {
    const n = Number(v) || 0;
    if (n <= 0) return;
    const key = normalizeReasonKey(k);
    out[key] = (out[key] || 0) + n;
  });
  return Object.entries(out).sort((a, b) => b[1] - a[1]);
}

const SHORT_STAGE = {
  'Отобрано по резюме': 'Отобрано',
  'На оценке': 'Оценка',
  'На согласовании у клиента': 'На согласовании у вас',
  'Интервью с клиентом': 'Интервью',
  'Решение по кандидату': 'Решение',
  Оффер: 'Оффер',
  'Вышел на работу': 'Вышли на работу',
};

const isReject = (s) => /^отказ/i.test(String(s || ''));
const isOfferStage = (s) => /^(?:выставлен\s+)?оффер/i.test(String(s || '').trim());
const isHiredStage = (s) => /^выш(?:ел|ла|ли)(?=\s|$|[.,:;—–-])/i.test(String(s || '').trim());
const isFinalStage = (s) => isOfferStage(s) || isHiredStage(s);
const isPausedStage = (s) => /пауз|холд|on_hold/i.test(String(s || ''));
const isClientStage = (s) => {
  const str = String(s || '');
  if (/рекрутер|recruiter/i.test(str)) return false;
  return /клиент|соглас|интервью|решени|client_review/i.test(str);
};

// ============================================================================
// АВТОМАТИЧЕСКИЙ РАСЧЁТ SLA ПО ДАТЕ ЭТАПА + АНИМИРОВАННЫЙ ЧЕЛОВЕЧЕК
// ============================================================================
const SLA_ANIM_CSS = `
@keyframes solidWorkBob {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(0.8px); }
}
@keyframes solidWorkDot {
  0%, 80%, 100% { opacity: 0.25; transform: scale(0.8); }
  40% { opacity: 1; transform: scale(1.15); }
}
@keyframes solidAlertPulse {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.18); opacity: 0.7; }
}
.solid-work-head { animation: solidWorkBob 1.4s ease-in-out infinite; }
.solid-work-head-fast { animation: solidWorkBob 0.65s ease-in-out infinite; }
.solid-dot-1 { transform-origin: 12px 5.5px; animation: solidWorkDot 1.2s ease-in-out infinite; }
.solid-dot-2 { transform-origin: 14.5px 5.5px; animation: solidWorkDot 1.2s ease-in-out 0.2s infinite; }
.solid-dot-3 { transform-origin: 17px 5.5px; animation: solidWorkDot 1.2s ease-in-out 0.4s infinite; }
.solid-dot-fast { animation-duration: 0.6s; }
.solid-alert-pulse { transform-origin: 15.8px 6px; animation: solidAlertPulse 1.1s ease-in-out infinite; }
`;

function SlaWorkerIcon({ state }) {
  if (state === 'working' || state === 'hurry') {
    const fast = state === 'hurry';
    return (
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" className="shrink-0" aria-hidden="true">
        {/* Стол */}
        <path d="M2 16.5H18" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" opacity="0.45" />
        {/* Человечек за ноутбуком (голова + аккуратные плечи) */}
        <g className={fast ? 'solid-work-head-fast' : 'solid-work-head'}>
          <circle cx="6.2" cy="7.2" r="2.2" fill="currentColor" />
        </g>
        <path d="M2.6 16C2.6 13 4.2 11.2 6.2 11.2C8.2 11.2 9.6 13 9.6 16" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        {/* Ноутбук на столе */}
        <path d="M10.8 16L12 10.6H17.4L16.2 16" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        {/* Анимированные точки «в работе...» над экраном */}
        <circle cx="12" cy="5.5" r="0.95" fill="currentColor" className={`solid-dot-1 ${fast ? 'solid-dot-fast' : ''}`} />
        <circle cx="14.5" cy="5.5" r="0.95" fill="currentColor" className={`solid-dot-2 ${fast ? 'solid-dot-fast' : ''}`} />
        <circle cx="17" cy="5.5" r="0.95" fill="currentColor" className={`solid-dot-3 ${fast ? 'solid-dot-fast' : ''}`} />
      </svg>
    );
  }

  if (state === 'overdue') {
    return (
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" className="shrink-0" aria-hidden="true">
        <circle cx="7.5" cy="6.8" r="2.2" fill="currentColor" />
        <path d="M3.6 16.2C3.6 13.1 5.3 11.2 7.5 11.2C9.7 11.2 11.4 13.1 11.4 16.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <g className="solid-alert-pulse">
          <path d="M15.8 4V9.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="15.8" cy="12" r="1.1" fill="currentColor" />
        </g>
      </svg>
    );
  }

  if (state === 'done') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="shrink-0" aria-hidden="true">
        <path d="M3.2 8.4L6.4 11.6L12.8 4.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  if (state === 'paused') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="shrink-0" aria-hidden="true">
        <path d="M5.5 4V12M10.5 4V12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }

  return null;
}

function parseStageDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();

  // Строгий формат ДД.ММ.ГГГГ (с опциональным ЧЧ:ММ)
  const ruMatch = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (ruMatch) {
    const day = Number(ruMatch[1]);
    const month = Number(ruMatch[2]) - 1;
    const year = Number(ruMatch[3]);
    const hour = ruMatch[4] !== undefined ? Number(ruMatch[4]) : 9;
    const minute = ruMatch[5] !== undefined ? Number(ruMatch[5]) : 0;
    const d = new Date(year, month, day, hour, minute, 0);
    if (d.getFullYear() === year && d.getMonth() === month && d.getDate() === day) {
      return d;
    }
    return null;
  }

  // Строгий ISO-формат ГГГГ-ММ-ДД
  if (/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) {
    const iso = new Date(s);
    return Number.isNaN(iso.getTime()) ? null : iso;
  }

  return null;
}

function calcWorkingHours(startDate, now = new Date()) {
  if (!startDate || startDate >= now) return 0;
  const WORK_START = 9;
  const WORK_END = 17; // 8 рабочих часов в день (Пн–Пт)
  let totalHours = 0;

  const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
  const endDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let guard = 0;

  while (cursor <= endDay && guard < 400) {
    guard++;
    const dow = cursor.getDay();
    if (dow !== 0 && dow !== 6) {
      const dayStart = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), WORK_START, 0, 0);
      const dayEnd = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), WORK_END, 0, 0);
      const from = startDate > dayStart ? startDate : dayStart;
      const to = now < dayEnd ? now : dayEnd;
      if (to > from) {
        totalHours += (to.getTime() - from.getTime()) / 3600000;
      }
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return Math.max(0, Math.round(totalHours));
}

function getSlaBadge(candidate, t, locale, now = new Date()) {
  // 1. Приоритет: если в Google Таблице уже задано своё значение SLA (не пусто и не «—»), показываем его
  const sheetSla = String(candidate?.sla || '').trim();
  if (sheetSla && sheetSla !== '—' && sheetSla !== '-') {
    const isOverdueText = /просроч|overdue|\+/i.test(sheetSla);
    return {
      state: isOverdueText ? 'overdue' : 'sheet',
      text: sheetSla,
      className: isOverdueText ? 'bg-[#FEE2E2] text-[#991B1B]' : 'bg-[#F0F1F1] text-[#444]',
      tooltip: locale === 'en' ? 'SLA value from recruitment tracker' : 'Значение SLA из таблицы подбора',
    };
  }

  const status = candidate?.status || '';
  if (isReject(status) || isFinalStage(status)) {
    return {
      state: 'done',
      text: t('sla.completed'),
      className: 'bg-[#F0F1F1] text-[#6B6F6E]',
      tooltip: locale === 'en' ? 'Stage closed' : 'Этап завершён',
    };
  }
  if (isPausedStage(status)) {
    return {
      state: 'paused',
      text: t('sla.paused'),
      className: 'bg-[#F0F1F1] text-[#6B6F6E]',
      tooltip: locale === 'en' ? 'SLA timer is paused' : 'Отсчёт SLA приостановлен',
    };
  }

  const parsedDate = parseStageDate(candidate?.date);
  if (!parsedDate) {
    return {
      state: 'none',
      text: t('table.noData'),
      className: 'text-[#6B6F6E]',
      tooltip: '',
    };
  }

  const clientSide = isClientStage(status);
  const limit = clientSide ? SLA_LIMIT_CLIENT_HOURS : SLA_LIMIT_RECRUITER_HOURS;
  const limitDays = Math.round(limit / 8);
  const elapsed = calcWorkingHours(parsedDate, now);

  if (elapsed > limit) {
    const overdue = elapsed - limit;
    return {
      state: 'overdue',
      text: t('sla.overdueBadge', { overdue }),
      className: 'bg-[#FEE2E2] text-[#991B1B]',
      tooltip: locale === 'en'
        ? `Overdue by ${overdue} working hrs (limit: ${limitDays} bus. days). ${clientSide ? 'Owner: awaiting client decision.' : 'Owner: in progress with recruiter.'}`
        : `Просрочка +${overdue} раб. ч (норматив: ${limitDays} раб. дн.). ${clientSide ? 'Ответственный: ожидает решения заказчика.' : 'Ответственный: в работе у рекрутёра.'}`,
    };
  }

  if (elapsed >= limit * 0.75) {
    const remaining = Math.max(1, limit - elapsed);
    return {
      state: 'hurry',
      text: t('sla.warningBadge', { remaining }),
      className: 'bg-[#FEF9C3] text-[#854D0E]',
      tooltip: locale === 'en'
        ? `~${remaining} working hrs left (limit: ${limitDays} bus. days, Mon–Fri).`
        : `Осталось ~${remaining} раб. ч (норматив: ${limitDays} раб. дн., Пн–Пт).`,
    };
  }

  return {
    state: 'working',
    text: t('sla.onTrackBadge', { elapsed, limit }),
    className: 'bg-[#DCFCE7] text-[#166534]',
    tooltip: locale === 'en'
      ? `On track (${elapsed} of ${limit} working hrs / ${limitDays} bus. days, Mon–Fri).`
      : `В рамках регламента (${elapsed} из ${limit} раб. ч / ${limitDays} раб. дн., Пн–Пт).`,
  };
}

function stageTone(status) {
  const s = String(status || '').toLowerCase();
  if (isReject(s)) return 'bg-[#F3E6E6] text-[#9B2C2C]';
  if (/оффер|вышел/.test(s)) return 'bg-[#E3F1E4] text-[#035A07]';
  if (isClientStage(s)) return 'bg-[#E1F2F0] text-[#0E8C7F]';
  if (/оценк|скрининг|интервью/.test(s)) return 'bg-[#FBF0DC] text-[#8A5A14]';
  return 'bg-[#F0F1F1] text-[#444]';
}

const ERR_TEXT = {
  forbidden: 'Ссылка недействительна. Обратитесь к вашему менеджеру.',
  network: 'Нет связи с сервером. Проверьте интернет или адрес веб-приложения.',
  server: 'Ошибка на сервере. Попробуйте позже.',
  busy: 'Сервер занят, повторите через минуту.',
  rate: 'Слишком часто. Подождите пару секунд.',
  limit: 'Достигнут лимит сообщений в час.',
  empty: 'Введите текст сообщения.',
  state: 'Статус встречи уже изменился.',
  not_found: 'Встреча не найдена.',
  when_required: 'Укажите, когда вам удобно.',
};
const errText = (c) => ERR_TEXT[c || ''] || 'Не удалось выполнить запрос.';


// ============================================================================
// ИНТЕРАКТИВНЫЙ ДЕМО-РЕЖИМ (?demo=1&company=НазваниеКомпании)
// Полностью изолирован от боевой таблицы Google Sheets
// ============================================================================
function demoFmtDate(d) {
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
}

// Дата N рабочих дней назад
function demoDateObjDaysAgo(businessDaysAgo) {
  const d = new Date();
  let left = businessDaysAgo;
  while (left > 0) {
    d.setDate(d.getDate() - 1);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) left--;
  }
  return d;
}

function demoDateDaysAgo(businessDaysAgo) {
  return demoFmtDate(demoDateObjDaysAgo(businessDaysAgo));
}

// Дата через N рабочих дней вперёд (для встреч)
function demoBusinessDayAhead(n) {
  const d = new Date();
  let left = n;
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) left--;
  }
  return d;
}

const DEMO_WEEKDAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

function demoTodayTime() {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${demoFmtDate(d)} ${hh}:${min}`;
}

// ---- Аналитика считается из демо-списка кандидатов (та же логика, что на сервере) ----
const DEMO_FUNNEL = [
  'Отобрано по резюме', 'На оценке', 'На согласовании у клиента',
  'Интервью с клиентом', 'Решение по кандидату', 'Оффер', 'Вышел на работу',
];
const DEMO_WEEKS = 4;

// Индекс этапа воронки; -1 для отказа
function demoStageIdx(status) {
  const s = String(status || '').toLowerCase();
  if (s.indexOf('отказ') !== -1) return -1;
  if (s.indexOf('вышел') !== -1) return 6;
  if (s.indexOf('оффер') !== -1) return 5;
  if (s.indexOf('соглас') !== -1) return 2;
  if (s.indexOf('интервью') !== -1) return 3;
  if (s.indexOf('решен') !== -1) return 4;
  if (s.indexOf('оценк') !== -1 || s.indexOf('скрининг') !== -1) return 1;
  return 0;
}

function demoWeekStart(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}

const demoRound1 = (x) => Math.round(x * 10) / 10;
const demoAvg = (arr) => (arr.length ? demoRound1(arr.reduce((a, b) => a + b, 0) / arr.length) : null);
const demoMedian = (arr) => {
  if (!arr.length) return null;
  const a = arr.slice().sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return demoRound1(a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2);
};

function demoRawStats(def, weekStarts) {
  const cum = DEMO_FUNNEL.map(() => 0);
  const reasons = {};
  const added = new Array(DEMO_WEEKS).fill(0);
  const presented = new Array(DEMO_WEEKS).fill(0);
  let active = 0, rejected = 0, waitN = 0, waitSum = 0, maxAgo = 0;

  def.candidates.forEach((c) => {
    const idx = demoStageIdx(c.status);
    maxAgo = Math.max(maxAgo, c.days);
    let reached;
    if (idx < 0) {
      rejected++;
      const reason = String(c.status).split(':').slice(1).join(':').trim() || 'Другое';
      reasons[reason] = (reasons[reason] || 0) + 1;
      reached = c._reached || 0;   // до какого этапа дошёл до отказа
    } else {
      active++;
      reached = idx;
      if (idx >= 2 && idx <= 4) { waitN++; waitSum += c.days; }
    }
    for (let k = 0; k <= reached; k++) cum[k]++;

    const wk = demoWeekStart(demoDateObjDaysAgo(c.days)).getTime();
    const wi = weekStarts.findIndex((w) => w.getTime() === wk);
    if (wi >= 0) {
      added[wi]++;
      if (reached >= 2) presented[wi]++;
    }
  });

  return {
    vacancy: def.vacancy, cum, active, rejected, waitN, waitSum, maxAgo, reasons, added, presented,
    offerList: def.offerList || [], waitList: def.waitList || [],
  };
}

function demoMergeRaw(list) {
  const all = {
    vacancy: 'Все вакансии (Демо)', cum: DEMO_FUNNEL.map(() => 0), active: 0, rejected: 0, waitN: 0, waitSum: 0,
    maxAgo: 0, reasons: {}, added: new Array(DEMO_WEEKS).fill(0), presented: new Array(DEMO_WEEKS).fill(0),
    offerList: [], waitList: [],
  };
  list.forEach((r) => {
    r.cum.forEach((x, i) => { all.cum[i] += x; });
    all.active += r.active; all.rejected += r.rejected; all.waitN += r.waitN; all.waitSum += r.waitSum;
    all.maxAgo = Math.max(all.maxAgo, r.maxAgo);
    Object.keys(r.reasons).forEach((k) => { all.reasons[k] = (all.reasons[k] || 0) + r.reasons[k]; });
    r.added.forEach((x, i) => { all.added[i] += x; });
    r.presented.forEach((x, i) => { all.presented[i] += x; });
    all.offerList = all.offerList.concat(r.offerList);
    all.waitList = all.waitList.concat(r.waitList);
  });
  return all;
}

function demoFinalize(raw, labels) {
  const funnel = DEMO_FUNNEL.map((stage, k) => ({
    stage,
    count: raw.cum[k],
    conv: k > 0 && raw.cum[k - 1] > 0 ? Math.round((100 * raw.cum[k]) / raw.cum[k - 1]) : null,
  }));
  const earliest = demoDateObjDaysAgo(raw.maxAgo);
  return {
    vacancy: raw.vacancy,
    since: demoFmtDate(earliest),
    daysOpen: Math.max(0, Math.floor((Date.now() - earliest.getTime()) / 86400000)),
    total: raw.active + raw.rejected,
    active: raw.active,
    rejected: raw.rejected,
    presented: raw.cum[2],
    offers: raw.cum[5],
    hired: raw.cum[6],
    funnel,
    waitingNow: { count: raw.waitN, avgDays: raw.waitN ? demoRound1(raw.waitSum / raw.waitN) : null },
    reasons: raw.reasons,
    weekly: { labels, added: raw.added, presented: raw.presented },
    offerDays: { count: raw.offerList.length, median: demoMedian(raw.offerList) },
    waitDone: { count: raw.waitList.length, avg: demoAvg(raw.waitList) },
  };
}

function buildDemoBundle(companyName) {
  const company = companyName || 'Производственная компания (Демо)';
  const updated = demoTodayTime();

  // Кандидат: ФИО, статус, рабочих дней назад, комментарий, до какого этапа дошёл (для отказов)
  const cand = (fio, status, ago, note, reached) => ({ fio, status, date: demoDateDaysAgo(ago), days: ago, sla: '', note, _reached: reached });

  const defs = [
    {
      vacancy: 'Оператор производственной линии / Склад',
      offerList: [9],
      waitList: [1, 1.5, 1, 1.5],
      candidates: [
        cand('Алексей М.', 'Вышел на работу', 7, 'Опыт на линии 4 года, прошёл медосмотр и вышел в первую смену.'),
        cand('Дмитрий К.', 'Интервью с клиентом', 2, 'Живёт в 15 минутах от площадки, готов к графику 2/2, ждёт финального решения.'),
        cand('Сергей В.', 'Отобрано по резюме', 4, 'Релевантный опыт наладчиком, запланирован первичный звонок рекрутёра.'),
        cand('Николай П.', 'На согласовании у клиента', 1, 'Прошёл первичное интервью, зарплатные ожидания в рамках вилки.'),
        cand('Игорь С.', 'Отказ: Локация / график', 4, 'Не подошёл сменный график с ночными сменами.', 1),
        cand('Виктор Л.', 'Отказ: Зарплатные ожидания', 7, 'Запросил доход выше бюджета на 25%.', 2),
        cand('Андрей Ф.', 'Отказ: Зарплатные ожидания', 9, 'Ожидания по доходу выше вилки на 30%.', 0),
      ],
    },
    {
      vacancy: 'Менеджер по продажам B2B',
      offerList: [14],
      waitList: [2, 1.5, 2],
      candidates: [
        cand('Елена Р.', 'Оффер', 2, 'Опыт оптовых продаж 5 лет, сильные рекомендации, выход согласован на понедельник.'),
        cand('Артём Н.', 'Решение по кандидату', 11, 'Успешно прошёл встречу с РОП — ожидается финальное решение заказчика.'),
        cand('Ольга Т.', 'Интервью с клиентом', 2, 'Сильный портфель B2B-клиентов, готова к командировкам по региону.'),
        cand('Максим Д.', 'Отказ: Недостаточно опыта', 4, 'Недостаточно опыта в холодных B2B-переговорах.', 3),
        cand('Денис Г.', 'Отказ: Отказ кандидата', 7, 'Выбрал удалённый формат работы.', 1),
        cand('Павел Ю.', 'Отказ: Зарплатные ожидания', 8, 'Рассчитывал на оклад выше бюджета вакансии.', 2),
      ],
    },
    {
      vacancy: 'Бухгалтер (первичная документация)',
      offerList: [11],
      waitList: [1, 2],
      candidates: [
        cand('Наталья Б.', 'Вышел на работу', 7, 'Отличное знание 1С:УПП и ЭДО, успешно приступила к задачам.'),
        cand('Марина Ш.', 'Отобрано по резюме', 1, 'Опыт в производственной компании 3 года, резюме направлено на оценку.'),
        cand('Светлана К.', 'На оценке', 2, 'Проходит короткое тестовое задание по сверке контрагентов.'),
        cand('Ирина Ж.', 'Отказ: Не выходит на связь', 4, 'Не выходит на связь после приглашения на интервью.', 1),
        cand('Татьяна О.', 'Отказ: Недостаточно опыта', 6, 'Нет опыта с первичной документацией и ЭДО.', 1),
      ],
    },
  ];

  const vacancies = defs.map((d) => ({
    company,
    vacancy: d.vacancy,
    updated,
    candidates: d.candidates.map((c) => ({ fio: c.fio, status: c.status, date: c.date, days: c.days, sla: c.sla, note: c.note })),
  }));

  // Подписи недель: понедельники последних DEMO_WEEKS недель
  const thisMonday = demoWeekStart(new Date());
  const weekStarts = [];
  const labels = [];
  for (let i = DEMO_WEEKS - 1; i >= 0; i--) {
    const w = new Date(thisMonday.getTime());
    w.setDate(w.getDate() - 7 * i);
    weekStarts.push(w);
    labels.push(`${String(w.getDate()).padStart(2, '0')}.${String(w.getMonth() + 1).padStart(2, '0')}`);
  }

  const raws = defs.map((d) => demoRawStats(d, weekStarts));
  const overall = demoFinalize(demoMergeRaw(raws), labels);
  const analytics = {
    generated: updated,
    journalSince: overall.since,
    overall,
    vacancies: raws.map((r) => demoFinalize(r, labels)),
  };

  const m1 = demoBusinessDayAhead(1);
  const m2 = demoBusinessDayAhead(2);
  const meetings = [
    {
      id: 'demo-m1',
      candidate: 'Дмитрий К.',
      vacancy: 'Оператор производственной линии / Склад',
      status: 'Предложено рекрутёром',
      date: demoFmtDate(m1),
      time: '15:00',
      weekday: DEMO_WEEKDAYS[m1.getDay()],
      format: 'Очно на площадке',
      place: 'Офис / цех заказчика',
      interviewer: 'Начальник производства',
      canConfirm: true,
      canPropose: true,
    },
    {
      id: 'demo-m2',
      candidate: 'Ольга Т.',
      vacancy: 'Менеджер по продажам B2B',
      status: 'Подтверждено',
      date: demoFmtDate(m2),
      time: '11:30',
      weekday: DEMO_WEEKDAYS[m2.getDay()],
      format: 'Онлайн (ВКС)',
      place: 'Ссылка в чате',
      interviewer: 'Коммерческий директор',
      canConfirm: false,
      canPropose: true,
    },
  ];

  const messages = [
    {
      id: 'demo-msg-1',
      from: 'recruiter',
      name: 'Рекрутёр Solid HR',
      when: 'Вчера, 16:40',
      ts: Date.now() - 86400000,
      text: 'Добрый день! По вакансии «Оператор производственной линии» добавили кандидатов на согласование. Ждём вашу обратную связь прямо в кабинете.',
    },
    {
      id: 'demo-msg-2',
      from: 'client',
      name: company,
      when: 'Сегодня, 10:15',
      ts: Date.now() - 3600000,
      text: 'Дмитрий К. подходит, давайте позовём завтра на 15:00 на площадку.',
    },
    {
      id: 'demo-msg-3',
      from: 'recruiter',
      name: 'Рекрутёр Solid HR',
      when: 'Сегодня, 10:22',
      ts: Date.now() - 1800000,
      text: 'Принято! Приглашение на собеседование уже в блоке «Собеседования» выше — можете подтвердить или предложить другое время в 1 клик.',
    },
  ];

  return { portal: { company, vacancies, meetings }, analytics, messages };
}

export default function App() {
  const { locale, setLocale, t, translateStage } = useI18n();
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const token = (params.get('token') || '').trim();
  const isDemo = params.get('demo') === '1' || params.get('demo') === 'true';
  const demoCompany = (params.get('company') || '').trim().slice(0, 60);
  const [portal, setPortal] = useState(null); // { company, vacancies, meetings }
  const [analytics, setAnalytics] = useState(null);
  const [portalErr, setPortalErr] = useState('');
  const [analyticsErr, setAnalyticsErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [selectedVacancy, setSelectedVacancy] = useState('__all__');
  const [tab, setTab] = useState('active');

  // Чат
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState('');
  const [chatNote, setChatNote] = useState('');
  const lastTs = useRef(0);
  const seen = useRef({});
  const chatBox = useRef(null);

  // Встречи
  const [proposeId, setProposeId] = useState(null);
  const [propWhen, setPropWhen] = useState('');
  const [propComment, setPropComment] = useState('');
  const [busyMeeting, setBusyMeeting] = useState('');

  useEffect(() => {
    const id = 'solid-hr-jost-font';
    if (!document.getElementById(id)) {
      const link = document.createElement('link');
      link.id = id;
      link.rel = 'stylesheet';
      link.href = 'https://fonts.googleapis.com/css2?family=Jost:wght@300;400;500;600&display=swap';
      document.head.appendChild(link);
    }
    const animId = 'solid-hr-sla-anim';
    if (!document.getElementById(animId)) {
      const style = document.createElement('style');
      style.id = animId;
      style.textContent = SLA_ANIM_CSS;
      document.head.appendChild(style);
    }
  }, []);

  // ------------------------------------------------------------- загрузка данных
  const loadPortal = useCallback(async () => {
    const r = await jsonp({ token });
    if (r && r.error) { setPortalErr(r.error); return; }
    if (r && Array.isArray(r.vacancies)) { setPortal(r); setPortalErr(''); } else setPortalErr('server');
  }, [token]);

  const loadAnalytics = useCallback(async () => {
    const r = await jsonp({ token, action: 'analytics' });
    if (r && r.ok && r.data) { setAnalytics(r.data); setAnalyticsErr(''); }
    else setAnalyticsErr((r && r.error) || 'server');
  }, [token]);

  const refreshAll = useCallback(async () => {
    if (isDemo) {
      setLoading(true);
      const demo = buildDemoBundle(demoCompany);
      setPortal(demo.portal);
      setAnalytics(demo.analytics);
      setMessages((prev) => (prev.length > 0 ? prev : demo.messages));
      setPortalErr('');
      setAnalyticsErr('');
      setLoading(false);
      return;
    }
    if (!token) { setPortalErr('forbidden'); return; }
    setLoading(true);
    await Promise.all([loadPortal(), loadAnalytics()]);
    setLoading(false);
  }, [isDemo, demoCompany, token, loadPortal, loadAnalytics]);

  useEffect(() => { refreshAll(); }, [refreshAll]);

  // ------------------------------------------------------------- чат
  const mergeMessages = useCallback((list, fromPoll) => {
    let added = 0;
    const fresh = [];
    (list || []).forEach((m) => {
      if (!m) return;
      const key = String(m.id ?? `${m.ts}|${m.from}|${m.text}`);
      if (seen.current[key]) return;
      seen.current[key] = true;
      fresh.push(m);
      added++;
    });
    if (fromPoll) (list || []).forEach((m) => { if (m && m.ts > lastTs.current) lastTs.current = m.ts; });
    if (added) setMessages((prev) => [...prev, ...fresh].sort((a, b) => a.ts - b.ts));
  }, []);

  useEffect(() => {
    let stop = false;
    let busy = false;
    const poll = async () => {
      if (isDemo || !token || busy || document.hidden || stop) return;
      busy = true;
      const r = await jsonp({ token, action: 'chat_get', since: lastTs.current }, 20000);
      busy = false;
      if (!stop && r && r.ok) mergeMessages(r.messages, true);
    };
    const onVisible = () => { if (!document.hidden) poll(); };
    poll();
    const tmr = setInterval(poll, POLL_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stop = true;
      clearInterval(tmr);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [token, mergeMessages]);

  useEffect(() => {
    if (chatBox.current) chatBox.current.scrollTop = chatBox.current.scrollHeight;
  }, [messages]);

  const [sending, setSending] = useState(false);
  const noteTimer = useRef(null);

  const sendMessage = async (e) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    if (isDemo) {
      const nowTs = Date.now();
      setDraft('');
      setMessages((prev) => [
        ...prev,
        { id: 'demo-u-' + nowTs, from: 'client', name: portal?.company || 'Вы', when: 'Сейчас', ts: nowTs, text },
      ]);
      setChatNote(locale === 'en' ? 'Demo mode: message saved locally' : 'Демо-режим: сообщение показано локально');
      setTimeout(() => {
        setMessages((prev) => [
          ...prev,
          {
            id: 'demo-r-' + Date.now(),
            from: 'recruiter',
            name: 'Рекрутёр Solid HR',
            when: 'Сейчас',
            ts: Date.now(),
            text: locale === 'en'
              ? 'In the live portal, this message goes straight to your dedicated Solid HR recruiter.'
              : 'В боевом кабинете это сообщение мгновенно уходит вашему персональному рекрутёру Solid HR!',
          },
        ]);
      }, 700);
      if (noteTimer.current) clearTimeout(noteTimer.current);
      noteTimer.current = setTimeout(() => setChatNote(''), 3500);
      return;
    }
    if (!token) return;
    setSending(true);
    setChatNote('Отправляю…');
    const r = await jsonp({ token, action: 'chat_send', text }, 20000);
    setSending(false);
    if (r && r.ok) {
      setDraft('');
      if (r.message) mergeMessages([r.message], false);
      setChatNote('Сообщение отправлено рекрутёру');
    } else setChatNote(errText(r && r.error));
    if (noteTimer.current) clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setChatNote(''), 3500);
  };

  // ------------------------------------------------------------- встречи
  const replyMeeting = async (id, reply, when = '', comment = '') => {
    if (busyMeeting) return;
    if (isDemo) {
      setPortal((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          meetings: (prev.meetings || []).map((m) =>
            m.id !== id
              ? m
              : reply === 'confirm'
              ? { ...m, status: locale === 'en' ? 'Confirmed (demo)' : 'Подтверждено (демо)', canConfirm: false }
              : { ...m, status: locale === 'en' ? 'New time proposed' : 'Предложено другое время', proposed: when, comment }
          ),
        };
      });
      setProposeId(null); setPropWhen(''); setPropComment('');
      return;
    }
    setBusyMeeting(id);
    const r = await jsonp({ token, action: 'meeting', id, reply, when, comment }, 30000);
    setBusyMeeting('');
    if (r && r.ok) { setProposeId(null); setPropWhen(''); setPropComment(''); }
    else alert(errText(r && r.error));
    loadPortal();
  };

  // ------------------------------------------------------------- производные данные
  const vacancies = useMemo(() => portal?.vacancies || [], [portal]);
  const meetings = portal?.meetings || [];

  const vacancyNames = useMemo(() => [...new Set(vacancies.map((v) => v.vacancy))], [vacancies]);

  const shownVacancies = useMemo(
    () => (selectedVacancy === '__all__' ? vacancies : vacancies.filter((v) => v.vacancy === selectedVacancy)),
    [vacancies, selectedVacancy]
  );

  const stats = useMemo(() => {
    if (!analytics) return null;
    if (selectedVacancy === '__all__') return analytics.overall;
    return (analytics.vacancies || []).find((v) => v.vacancy === selectedVacancy) || null;
  }, [analytics, selectedVacancy]);

  const reasons = useMemo(() => (stats ? mergeReasons(stats.reasons) : []), [stats]);
  const maxFunnel = Math.max(1, ...((stats?.funnel || []).map((f) => f.count)));
  const maxWeek = Math.max(1, ...(stats?.weekly?.added || [1]), ...(stats?.weekly?.presented || [1]));
  const maxReason = Math.max(1, ...reasons.map(([, n]) => n));

  const totalCandidates = shownVacancies.reduce((a, v) => a + (v.candidates || []).length, 0);
  const totalRejects = shownVacancies.reduce((a, v) => a + (v.candidates || []).filter((c) => isReject(c.status)).length, 0);
  const { offerCount, hiredCount } = shownVacancies.reduce((counts, vacancy) => {
    for (const candidate of vacancy.candidates || []) {
      if (isOfferStage(candidate.status)) counts.offerCount++;
      else if (isHiredStage(candidate.status)) counts.hiredCount++;
    }
    return counts;
  }, { offerCount: 0, hiredCount: 0 });
  const inWork = totalCandidates - totalRejects - offerCount - hiredCount;
  const scrollTo = (id) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });

  // ------------------------------------------------------------- состояния ошибок
  if (portalErr === 'forbidden') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-white font-[Jost,sans-serif] text-center px-6">
        <div>
          <AlertTriangle className="w-8 h-8 mx-auto text-[#D9962B]" />
          <p className="mt-4 text-lg">{errText('forbidden')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white text-[#111111] font-[Jost,sans-serif] overflow-x-clip">
      {/* Верхняя CTA-плашка (показывается только в ?demo=1) */}
      {isDemo && (
        <div className="bg-[#111111] text-white text-xs sm:text-sm border-b border-white/10">
          <div className="max-w-5xl mx-auto px-5 sm:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="inline-block w-2 h-2 rounded-full bg-[#22C55E]" />
              <span>
                {locale === 'en'
                  ? 'Interactive Solid HR Demo · Sample anonymized data'
                  : 'Интерактивный демо-кабинет Solid HR · Данные обезличены'}
              </span>
            </div>
            <a
              href={buildDemoRecruiterUrl(demoCompany, locale)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-[#035A07] hover:bg-[#04780A] text-white text-xs font-medium rounded transition-colors"
            >
              {locale === 'en' ? '💬 Discuss with a recruiter' : '💬 Обсудить с рекрутером'}
            </a>
          </div>
        </div>
      )}

      {/* Шапка */}
      <header className="sticky top-0 z-30 bg-[#F6F7F8]/95 backdrop-blur border-b border-[#E5E7E6]">
        <div className="max-w-5xl mx-auto px-4 sm:px-8 h-14 sm:h-16 flex items-center justify-between gap-2 sm:gap-4">
          <div className="text-base font-semibold tracking-tight shrink-0">
            Solid <span className="text-[#0E8C7F]">HR.</span>
          </div>
          <nav className="hidden sm:flex items-center gap-7 text-sm">
            <button type="button" onClick={() => scrollTo('candidates')} className="hover:text-[#035A07]">{t('nav.candidates')}</button>
            <button type="button" onClick={() => scrollTo('chat')} className="hover:text-[#035A07]">{t('nav.chat')}</button>
            <button type="button" onClick={() => scrollTo('analytics')} className="hover:text-[#035A07]">{t('nav.analytics')}</button>
          </nav>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <div className="inline-flex items-center p-0.5 rounded border border-[#B8C2BB]/40 bg-[#035A07]/15 text-[11px] sm:text-xs">
              {['ru', 'en'].map((code) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => setLocale(code)}
                  className={`px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-[3px] uppercase font-medium tracking-wider transition-all ${
                    locale === code
                      ? 'bg-[#035A07] text-white'
                      : 'opacity-70 hover:opacity-100'
                  }`}
                >
                  {code}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={refreshAll}
              disabled={loading}
              className="inline-flex items-center gap-1.5 sm:gap-2 text-xs sm:text-sm px-2.5 sm:px-4 py-1.5 sm:py-2 bg-[#035A07] text-white hover:bg-[#024605] disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>{t('nav.refresh')}</span>
            </button>
          </div>
        </div>
        {/* Мобильная быстрая навигация */}
        <nav className="flex sm:hidden items-center justify-around border-t border-[#E5E7E6]/70 px-2 text-xs">
          <button type="button" onClick={() => scrollTo('candidates')} className="px-3 py-2.5 hover:text-[#035A07]">{t('nav.candidates')}</button>
          <button type="button" onClick={() => scrollTo('chat')} className="px-3 py-2.5 hover:text-[#035A07]">{t('nav.chat')}</button>
          <button type="button" onClick={() => scrollTo('analytics')} className="px-3 py-2.5 hover:text-[#035A07]">{t('nav.analytics')}</button>
        </nav>
      </header>

      {/* Hero */}
      <section className="bg-[#035A07] text-white">
        <div className="max-w-5xl mx-auto px-5 sm:px-8 py-12">
          <p className="text-[11px] uppercase tracking-[0.2em] opacity-80">{t('header.portalLabel')}</p>
          <h1 className="text-3xl sm:text-5xl font-light mt-3">{portal?.company || (portalErr ? 'Solid HR' : 'Загрузка…')}</h1>
          <p className="text-sm opacity-80 mt-4">
            {portal
              ? t('header.updatedAt', { date: vacancies[0]?.updated || t('table.noData') })
              : portalErr
              ? errText(portalErr)
              : 'Загружаем данные из таблицы…'}
          </p>

          <div className="mt-8 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-6">
            <div><p className="text-3xl font-light">{totalCandidates}</p><p className="text-xs opacity-80 mt-1">{t('kpi.totalCandidates')}</p></div>
            <div><p className="text-3xl font-light">{inWork}</p><p className="text-xs opacity-80 mt-1">{t('kpi.inProgress')}</p></div>
            <div><p className="text-3xl font-light">{offerCount}</p><p className="text-xs opacity-80 mt-1">{t('kpi.offers')}</p></div>
            <div><p className="text-3xl font-light">{hiredCount}</p><p className="text-xs opacity-80 mt-1">{t('kpi.hired')}</p></div>
            <div><p className="text-3xl font-light">{totalRejects}</p><p className="text-xs opacity-80 mt-1">{t('kpi.rejected')}</p></div>
          </div>
        </div>
      </section>

      <main className="max-w-5xl mx-auto px-5 sm:px-8 pb-24">
        {portalErr && portalErr !== 'forbidden' && (
          <div className="mt-6 p-4 border-l-2 border-[#D9962B] bg-[#F6F7F8] text-sm flex items-center justify-between gap-4">
            <span>{errText(portalErr)}</span>
            <button type="button" onClick={refreshAll} className="underline underline-offset-4">Повторить</button>
          </div>
        )}

        {/* Фильтр вакансий */}
        <div className="pt-8 flex flex-wrap items-center justify-between gap-4">
          <div className="relative w-full sm:w-auto max-w-full">
            <select
              value={selectedVacancy}
              onChange={(e) => setSelectedVacancy(e.target.value)}
              className="w-full sm:w-auto max-w-full appearance-none bg-[#F6F7F8] border border-[#B8C2BB] text-base sm:text-sm pl-4 pr-9 py-2.5 outline-none cursor-pointer truncate"
            >
              <option value="__all__">{t('filters.allVacancies')}</option>
              {vacancyNames.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <ChevronDown className="w-4 h-4 text-[#6B6F6E] absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>

        {/* Собеседования */}
        {meetings.length > 0 && (
          <section className="pt-10">
            <p className="text-[11px] uppercase tracking-[0.2em] text-[#6B6F6E]">Собеседования</p>
            <ul className="mt-4 divide-y divide-[#E5E7E6] border-y border-[#E5E7E6]">
              {meetings.map((m) => (
                <li key={m.id} className="py-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p><b className="font-medium">{m.candidate}</b> <span className="text-[#6B6F6E] text-sm">· {m.vacancy}</span></p>
                    <span className="text-xs px-2 py-0.5 bg-[#F6F7F8] border border-[#E5E7E6]">{m.status}</span>
                  </div>
                  <p className="text-sm mt-1">
                    {m.date}{m.time ? `, ${m.time}` : ''}{m.weekday ? ` (${m.weekday})` : ''}
                  </p>
                  <p className="text-xs text-[#6B6F6E] mt-1">
                    {[m.format, m.place, m.interviewer ? `Проводит: ${m.interviewer}` : ''].filter(Boolean).join(' · ')}
                  </p>
                  {m.proposed && (
                    <p className="text-xs text-[#0E8C7F] mt-1">Вы предложили: {m.proposed}{m.comment ? ` — ${m.comment}` : ''}</p>
                  )}
                  {(m.canConfirm || m.canPropose) && (
                    <div className="mt-3 flex flex-wrap gap-3">
                      {m.canConfirm && (
                        <button
                          type="button"
                          disabled={busyMeeting === m.id}
                          onClick={() => replyMeeting(m.id, 'confirm')}
                          className="text-sm px-4 py-2 bg-[#035A07] text-white hover:bg-[#024605] disabled:opacity-60"
                        >
                          {busyMeeting === m.id ? 'Отправляю…' : 'Подтвердить'}
                        </button>
                      )}
                      {m.canPropose && (
                        <button
                          type="button"
                          onClick={() => setProposeId(proposeId === m.id ? null : m.id)}
                          className="text-sm px-4 py-2 border border-[#B8C2BB] hover:border-[#111111]"
                        >
                          Другое время
                        </button>
                      )}
                    </div>
                  )}
                  {proposeId === m.id && (
                    <div className="mt-3 space-y-2 max-w-md">
                      <input
                        value={propWhen}
                        onChange={(e) => setPropWhen(e.target.value)}
                        maxLength={60}
                        placeholder="Когда вам удобно? Например: 7 ноября, 16:00"
                        className="w-full border border-[#B8C2BB] px-3 py-2 text-base sm:text-sm outline-none focus:border-[#111111]"
                      />
                      <input
                        value={propComment}
                        onChange={(e) => setPropComment(e.target.value)}
                        maxLength={300}
                        placeholder="Комментарий (необязательно)"
                        className="w-full border border-[#B8C2BB] px-3 py-2 text-base sm:text-sm outline-none focus:border-[#111111]"
                      />
                      <button
                        type="button"
                        disabled={!propWhen.trim() || busyMeeting === m.id}
                        onClick={() => replyMeeting(m.id, 'propose', propWhen.trim(), propComment.trim())}
                        className="text-sm px-4 py-2 bg-[#111111] text-white disabled:opacity-50"
                      >
                        Отправить
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Кандидаты */}
        <section id="candidates" className="pt-14 scroll-mt-16">
          <div className="flex gap-5 sm:gap-7 text-sm border-b border-[#E5E7E6] mb-4 overflow-x-auto whitespace-nowrap">
            {[
              ['all', t('filters.tabAll')],
              ['active', t('filters.tabInProgress')],
              ['reject', t('filters.tabRejected')],
            ].map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`shrink-0 pb-3 -mb-px border-b-2 ${tab === key ? 'border-[#111111]' : 'border-transparent text-[#6B6F6E] hover:text-[#111111]'}`}
              >
                {label}
              </button>
            ))}
          </div>

          {!portal && !portalErr && <p className="py-10 text-center text-[#6B6F6E]">Загружаем кандидатов…</p>}

          {shownVacancies.map((v, i) => {
            const list = (v.candidates || []).filter((c) =>
              tab === 'all' ? true : tab === 'reject' ? isReject(c.status) : !isReject(c.status));
            return (
              <details key={`${v.company}-${v.vacancy}-${i}`} open={i === 0} className="border border-[#E5E7E6] mb-4">
                <summary className="cursor-pointer select-none px-4 py-3 bg-[#F6F7F8] flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{v.vacancy}</span>
                  <span className="text-xs text-[#6B6F6E]">{t('filters.shownCount', { shown: list.length, total: (v.candidates || []).length })}</span>
                </summary>
                {/* Мобильные карточки кандидатов (без горизонтальной прокрутки) */}
                <div className="sm:hidden divide-y divide-[#EEF0EF]">
                  {list.length === 0 ? (
                    <p className="px-4 py-6 text-center text-sm text-[#6B6F6E]">Нет кандидатов в выбранном фильтре</p>
                  ) : list.map((c, k) => {
                    const sla = getSlaBadge(c, t, locale);
                    return (
                      <div key={k} className="p-4 space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <span className="font-medium text-sm">{c.fio}</span>
                          <span className={`text-[11px] px-2 py-0.5 shrink-0 ${stageTone(c.status)}`}>{translateStage(c.status)}</span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#6B6F6E]">
                          <span>{c.date || t('table.noData')}</span>
                          <span title={sla.tooltip} className={`inline-flex items-center gap-1.5 text-xs px-2 py-0.5 rounded ${sla.className}`}>
                            <SlaWorkerIcon state={sla.state} />
                            <span>{sla.text}</span>
                          </span>
                        </div>
                        {c.note && <p className="text-xs text-[#444] leading-relaxed break-words">{c.note}</p>}
                      </div>
                    );
                  })}
                </div>

                {/* Десктопная таблица кандидатов */}
                <div className="hidden sm:block overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-[11px] uppercase tracking-wider text-[#6B6F6E] border-b border-[#E5E7E6]">
                        <th className="px-4 py-2 font-normal">{t('table.candidate')}</th>
                        <th className="px-4 py-2 font-normal">{t('table.stage')}</th>
                        <th className="px-4 py-2 font-normal">{t('table.stageDate')}</th>
                        <th className="px-4 py-2 font-normal">{t('table.sla')}</th>
                        <th className="px-4 py-2 font-normal">{t('table.recruiterComment')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.length === 0 ? (
                        <tr><td colSpan={5} className="px-4 py-6 text-center text-[#6B6F6E]">Нет кандидатов в выбранном фильтре</td></tr>
                      ) : list.map((c, k) => {
                        const sla = getSlaBadge(c, t, locale);
                        return (
                          <tr key={k} className="border-b border-[#EEF0EF]">
                            <td className="px-4 py-3 font-medium">{c.fio}</td>
                            <td className="px-4 py-3"><span className={`text-xs px-2 py-1 ${stageTone(c.status)}`}>{translateStage(c.status)}</span></td>
                            <td className="px-4 py-3 text-[#6B6F6E] whitespace-nowrap">{c.date}</td>
                            <td className="px-4 py-3 whitespace-nowrap">
                              <span title={sla.tooltip} className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded ${sla.className}`}>
                                <SlaWorkerIcon state={sla.state} />
                                <span>{sla.text}</span>
                                {sla.tooltip && <span className="sr-only">{sla.tooltip}</span>}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-[#444] max-w-sm">{c.note || t('table.noData')}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </details>
            );
          })}
        </section>

        {/* Чат */}
        <section id="chat" className="pt-16 scroll-mt-16">
          <p className="text-[11px] uppercase tracking-[0.2em] text-[#6B6F6E]">{t('nav.chat')}</p>
          <div ref={chatBox} className="mt-4 max-h-80 overflow-y-auto space-y-3 border border-[#E5E7E6] p-4">
            {messages.length === 0 && <p className="text-sm text-[#6B6F6E] text-center py-6">Сообщений пока нет.</p>}
            {messages.map((m) => (
              <div key={m.id} className={`flex ${m.from === 'client' ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[80%] px-4 py-2.5 text-sm ${m.from === 'client' ? 'bg-[#035A07] text-white' : 'bg-[#F6F7F8] border border-[#E5E7E6]'}`}>
                  <p className={`text-[11px] mb-0.5 ${m.from === 'client' ? 'text-white/70' : 'text-[#0E8C7F]'}`}>{m.name}{m.when ? ` · ${m.when}` : ''}</p>
                  <p className="whitespace-pre-wrap break-words">{m.text}</p>
                </div>
              </div>
            ))}
          </div>
          <form onSubmit={sendMessage} className="mt-4 flex gap-3">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={500}
              placeholder="Напишите сообщение рекрутёру…"
              className="flex-1 min-w-0 border-b border-[#B8C2BB] focus:border-[#111111] outline-none py-2 text-base sm:text-sm"
            />
            <button type="submit" disabled={sending} aria-label="Отправить" className="disabled:opacity-60 inline-flex items-center justify-center gap-2 text-sm px-4 sm:px-5 py-2 min-w-[44px] border border-[#111111] hover:bg-[#111111] hover:text-white">
              <Send className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> <span className="hidden sm:inline">Отправить</span>
            </button>
          </form>
          {chatNote && <p className="text-xs text-[#0E8C7F] mt-2">{chatNote}</p>}
        </section>

        {/* Аналитика */}
        <section id="analytics" className="pt-16 scroll-mt-16">
          <p className="text-[11px] uppercase tracking-[0.2em] text-[#6B6F6E]">{t('nav.analytics')}</p>
          <select
            value={selectedVacancy}
            onChange={(e) => setSelectedVacancy(e.target.value)}
            className="mt-3 w-full sm:w-auto max-w-full appearance-none bg-[#F6F7F8] border border-[#B8C2BB] text-base sm:text-sm pl-4 pr-9 py-2 outline-none cursor-pointer truncate"
          >
            <option value="__all__">{t('filters.allVacancies')}</option>
            {vacancyNames.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          {analyticsErr && (
            <div className="mt-4 p-4 border-l-2 border-[#D9962B] bg-[#F6F7F8] text-sm flex items-center justify-between gap-4">
              <span>Аналитику не удалось загрузить: {errText(analyticsErr)}</span>
              <button type="button" onClick={loadAnalytics} className="underline underline-offset-4">Повторить</button>
            </div>
          )}
          {!stats && !analyticsErr && (
            <p className="py-10 text-[#6B6F6E]">
              {analytics ? 'По этой вакансии пока нет данных' : 'Считаем данные…'}
            </p>
          )}

          {stats && (
            <>
              <h2 className="text-2xl sm:text-3xl font-light mt-2">{stats.vacancy}</h2>
              <p className="text-xs text-[#6B6F6E] mt-1">
                {stats.since ? `В работе с ${stats.since} (${stats.daysOpen} дн.) · ` : ''}{t('header.updatedAt', { date: analytics.generated })}
              </p>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-6 py-8 border-b border-[#E5E7E6]">
                {[
                  [stats.total, 'Кандидатов всего'],
                  [stats.active, 'Активно в работе'],
                  [stats.presented, 'Представлено вам'],
                  [stats.offers ?? 0, t('kpi.offers')],
                  [stats.hired ?? 0, t('kpi.hired')],
                  [stats.rejected, 'Отказов'],
                ].map(([val, label]) => (
                  <div key={label}>
                    <p className="text-3xl font-light">{val}</p>
                    <p className="text-xs text-[#6B6F6E] mt-1">{label}</p>
                  </div>
                ))}
              </div>

              {/* Воронка */}
              <div className="py-10 border-b border-[#E5E7E6] space-y-3">
                <p className="text-[11px] uppercase tracking-[0.2em] text-[#6B6F6E] mb-4">Воронка и конверсия</p>
                {(stats.funnel || []).map((row) => (
                  <div key={row.stage} className="grid grid-cols-12 items-center gap-x-3 gap-y-1.5 text-sm">
                    <div className="order-1 col-span-7 sm:col-span-3 sm:truncate">{SHORT_STAGE[row.stage] || row.stage}</div>
                    <div className="order-3 sm:order-2 col-span-12 sm:col-span-6">
                      <div className="h-2.5 bg-[#F6F7F8]">
                        <div className={/оффер|вышел/i.test(String(row.stage)) ? 'h-full bg-[#035A07]' : 'h-full bg-[#0E8C7F]'}
                          style={{ width: `${row.count > 0 ? Math.max(2, Math.round((row.count / maxFunnel) * 100)) : 0}%` }} />
                      </div>
                    </div>
                    <div className="order-2 sm:order-3 col-span-5 sm:col-span-3 flex justify-end items-baseline gap-2">
                      <span className="tabular-nums">{row.count}</span>
                      <span className="text-[11px] text-[#6B6F6E] sm:w-24 text-right">
                        {row.conv === null || row.conv === undefined ? '' : `${row.conv}% от пред.`}
                      </span>
                    </div>
                  </div>
                ))}
              </div>

              {/* Сроки и недели */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 py-10 border-b border-[#E5E7E6]">
                <div className="lg:col-span-5 space-y-4 text-sm">
                  <p className="text-[11px] uppercase tracking-[0.2em] text-[#6B6F6E]">Сроки</p>
                  <p>
                    {stats.waitingNow?.count > 0
                      ? `Ожидают вашего решения: ${stats.waitingNow.count} (в среднем ${stats.waitingNow.avgDays} дн.)`
                      : 'Нет кандидатов, ожидающих вашего решения.'}
                  </p>
                  {stats.waitDone?.count >= 3 && <p>Среднее время вашего решения: {stats.waitDone.avg} дн. (случаев: {stats.waitDone.count})</p>}
                  <p className="text-[#6B6F6E]">
                    {stats.offerDays?.count >= 3
                      ? `До оффера: ${stats.offerDays.median} дн. (медиана, случаев: ${stats.offerDays.count})`
                      : `Время до оффера: накапливаем данные (нужно не меньше 3 случаев, пока ${stats.offerDays?.count || 0}).`}
                  </p>
                </div>
                <div className="lg:col-span-7">
                  <p className="text-[11px] uppercase tracking-[0.2em] text-[#6B6F6E]">Динамика по неделям</p>
                  <div className="mt-4 h-44 flex items-end justify-between gap-2 px-2 bg-[#F6F7F8]/60 border border-[#E5E7E6] pt-4">
                    {(stats.weekly?.labels || []).map((label, i) => {
                      const a = stats.weekly.added[i] || 0;
                      const p = stats.weekly.presented[i] || 0;
                      return (
                        <div key={label} className="flex-1 flex flex-col items-center">
                          <div className="flex items-end gap-1 h-32">
                            <div className="w-3 sm:w-4 bg-[#0E8C7F]" title={`Новые: ${a}`} style={{ height: `${a > 0 ? Math.max(6, (a / maxWeek) * 120) : 2}px` }} />
                            <div className="w-3 sm:w-4 bg-[#035A07]" title={`Представлено: ${p}`} style={{ height: `${p > 0 ? Math.max(6, (p / maxWeek) * 120) : 2}px` }} />
                          </div>
                          <span className="text-[10px] text-[#6B6F6E] mt-2">{label}</span>
                        </div>
                      );
                    })}
                  </div>
                  <p className="text-xs text-[#6B6F6E] mt-2">
                    <span className="inline-block w-2.5 h-2.5 bg-[#0E8C7F] mr-1" />новые кандидаты &nbsp;
                    <span className="inline-block w-2.5 h-2.5 bg-[#035A07] mr-1" />представлено вам
                  </p>
                </div>
              </div>

              {/* Причины отказов */}
              {reasons.length > 0 && (
                <div className="py-10">
                  <p className="text-[11px] uppercase tracking-[0.2em] text-[#6B6F6E] mb-4">
                    Причины отказов (всего: {stats.rejected})
                  </p>
                  <div className="space-y-3">
                    {reasons.map(([name, n]) => (
                      <div key={name} className="grid grid-cols-12 items-center gap-x-3 gap-y-1.5 text-sm">
                        <div className="order-1 col-span-9 sm:col-span-3 sm:truncate">{name}</div>
                        <div className="order-3 sm:order-2 col-span-12 sm:col-span-7">
                          <div className="h-2.5 bg-[#F6F7F8]">
                            <div className="h-full bg-[#111111]/80" style={{ width: `${Math.max(2, Math.round((n / maxReason) * 100))}%` }} />
                          </div>
                        </div>
                        <div className="order-2 sm:order-3 col-span-3 sm:col-span-2 text-right tabular-nums">{n}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <p className="text-xs text-[#6B6F6E] pt-6 border-t border-[#E5E7E6] leading-relaxed">
                {analytics.journalSince ? `Журнал этапов ведётся с ${analytics.journalSince}: конверсия и сроки уточняются по мере накопления данных. ` : ''}
                В аналитике персональные данные кандидатов скрыты.
              </p>
            </>
          )}
        </section>
      </main>

      {isDemo && (
        <div className="max-w-5xl mx-auto px-5 sm:px-8 pb-12">
          <div className="bg-[#F6F7F8] border border-[#E5E7E6] p-6 sm:p-8 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <p className="text-base font-medium">
                {locale === 'en' ? 'Want the same transparent hiring portal for your team?' : 'Хотите такой же прозрачный кабинет под ваши вакансии?'}
              </p>
              <p className="text-xs text-[#6B6F6E] mt-1">
                {locale === 'en' ? 'Tell our recruiter about your open role in Telegram.' : 'Напишите рекрутеру в Telegram — разберём вашу вакансию и сроки закрытия.'}
              </p>
            </div>
            <a
              href={buildDemoRecruiterUrl(demoCompany, locale)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#035A07] hover:bg-[#024605] text-white text-sm font-medium rounded shrink-0 transition-colors"
            >
              {locale === 'en' ? '💬 Discuss with a recruiter' : '💬 Обсудить с рекрутером'}
            </a>
          </div>
        </div>
      )}

      <footer className="border-t border-[#E5E7E6] py-8 text-center text-xs text-[#6B6F6E]">
        Solid HR · {t('header.portalLabel')}
      </footer>
    </div>
  );
}