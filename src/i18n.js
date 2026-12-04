import { useCallback, useEffect, useSyncExternalStore } from "react";
import ru from "./locales/ru.json";
import en from "./locales/en.json";

const DICTS = { ru, en };
const STORAGE_KEY = "solid_lang";
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isLocale = (v) => typeof v === "string" && has(DICTS, v);

// ---------------------------------------------------------------------------
// Общее состояние языка. Работает без провайдера: все компоненты, вызывающие
// useI18n(), видят один и тот же язык и обновляются одновременно (нужен React 18+).
// ---------------------------------------------------------------------------
function readSaved() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    /* localStorage недоступен */
  }
  return "ru";
}

let current = readSaved();
const listeners = new Set();
const subscribe = (cb) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};
const getSnapshot = () => current;
const getServerSnapshot = () => "ru";

function applyLocale(next) {
  if (next === current) return;
  current = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* ignore */
  }
  listeners.forEach((l) => l());
}

// ---------------------------------------------------------------------------
// Поиск по ключу и подстановка параметров {{name}}
// ---------------------------------------------------------------------------
function getByPath(obj, path) {
  let acc = obj;
  for (const k of path.split(".")) {
    if (acc && typeof acc === "object" && has(acc, k)) acc = acc[k];
    else return null;
  }
  return acc;
}

function format(template, params) {
  if (!params) return template;
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) =>
    params[k] !== undefined ? String(params[k]) : m
  );
}

// ---------------------------------------------------------------------------
// Этапы: русские названия из таблицы -> коды. Сравнение по шаблонам,
// чтобы не ломаться на лишних пробелах, регистре и вариантах вроде «Отказ: зарплата».
// ---------------------------------------------------------------------------
function stageCode(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  if (/^отказ/.test(s)) return "rejected";
  if (/^(выставлен )?оффер/.test(s)) return "offer";
  if (/^вышел/.test(s)) return "hired";
  if (/^отобран/.test(s)) return "cv_screened";
  if (/^на оценк|скрининг/.test(s)) return "assessment";
  if (/интервью.*рекрутер/.test(s)) return "recruiter_interview";
  if (/интервью.*клиент/.test(s)) return "client_interview";
  if (/^на согласовани|у вас|финал/.test(s)) return "client_review";
  if (/^решени/.test(s)) return "decision";
  return null;
}

// Запасные английские названия, если в en.json нет ключа stages.<код>
const STAGE_EN = {
  cv_screened: "CV screened",
  assessment: "Assessment",
  recruiter_interview: "Recruiter interview",
  client_review: "Awaiting your approval",
  client_interview: "Client interview",
  decision: "Decision",
  offer: "Offer",
  hired: "Hired",
  rejected: "Rejected",
};

export function useI18n() {
  const locale = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const setLocale = useCallback((next) => {
    if (isLocale(next)) applyLocale(next);
  }, []);

  const t = useCallback(
    (key, params) => {
      const str = getByPath(DICTS[locale], key) ?? getByPath(DICTS.ru, key);
      return typeof str === "string" ? format(str, params) : key;
    },
    [locale]
  );

  const translateStage = useCallback(
    (rawStage) => {
      const raw = String(rawStage ?? "");
      const code = stageCode(raw);
      if (!code) return raw;
      const fromDict = getByPath(DICTS[locale], `stages.${code}`);
      if (typeof fromDict === "string") return fromDict;
      if (locale === "en") return STAGE_EN[code] || raw;
      return raw;
    },
    [locale]
  );

  return { locale, setLocale, t, translateStage };
}