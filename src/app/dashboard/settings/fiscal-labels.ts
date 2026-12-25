import { fiscalMonth } from "../../../../modules/kernel/pacing";

const today = () => new Date().toISOString().slice(0, 10);

export function fiscalYearLabel(startMonth: number) {
  return `FY${String(fiscalMonth(today(), startMonth).fy).slice(-2)}`;
}

export function fiscalQuarterLabel(startMonth: number) {
  return `Q${Math.floor(fiscalMonth(today(), startMonth).m / 3) + 1}`;
}
