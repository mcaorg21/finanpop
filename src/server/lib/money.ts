// Mantido em sincronia com src/react-app/lib/format.ts (o servidor não importa de src/shared).

const pad = (n: number) => String(n).padStart(2, "0");

/** Soma meses mantendo o dia, limitado ao último dia do mês de destino. */
export const addMonths = (iso: string, months: number): string => {
  const [y, m, day] = iso.slice(0, 10).split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  const ty = Math.floor(total / 12);
  const tm = total - ty * 12;
  const lastDay = new Date(ty, tm + 1, 0).getDate();
  return `${ty}-${pad(tm + 1)}-${pad(Math.min(day, lastDay))}`;
};

/** Soma dias (em UTC, então não sofre com horário de verão nem com o fuso do servidor). */
export const addDays = (iso: string, days: number): string => {
  const [y, m, day] = iso.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, day + days)).toISOString().slice(0, 10);
};

/** Frequência de uma série de lançamentos repetidos. Grupos antigos não têm valor gravado e são mensais. */
export type RepeatFrequency = "MONTHLY" | "WEEKLY";

export const isRepeatFrequency = (v: unknown): v is RepeatFrequency => v === "MONTHLY" || v === "WEEKLY";

/** A n-ésima ocorrência depois de `iso`: n meses (mantendo o dia) ou n semanas (de 7 em 7 dias). */
export const addInterval = (iso: string, frequency: RepeatFrequency, n: number): string =>
  frequency === "WEEKLY" ? addDays(iso, 7 * n) : addMonths(iso, n);

/** Divide um total em n parcelas sem perder centavos; o resto vai para a primeira. */
export const splitCents = (total: number, n: number): number[] => {
  const count = Math.max(1, Math.floor(n));
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / count);
  const remainder = cents - base * count;
  return Array.from({ length: count }, (_, i) => (base + (i === 0 ? remainder : 0)) / 100);
};

export const todayISO = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

export const monthRange = (ym: string): { start: string; end: string } => {
  const [y, m] = ym.split("-").map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return { start: `${ym}-01`, end: `${ym}-${pad(lastDay)}` };
};

export const isMonth = (v: unknown): v is string => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

/** Dia válido no formato YYYY-MM-DD (rejeita 2026-02-31, que o Postgres recusaria com erro 500). */
export const isIsoDay = (v: unknown): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
