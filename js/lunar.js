// Pure astronomical lunar phase calculation (no external dependencies).
// Reference new moon: 2000-01-06 18:14:00 UTC (JD 2451550.26)
const SYNODIC_MONTH_DAYS = 29.53058867;
const NEW_MOON_EPOCH_MS = Date.UTC(2000, 0, 6, 18, 14, 0);
const MS_PER_DAY = 86_400_000;

export function computeLunarPhase(dateInput = new Date()) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const ms = date.getTime();
  if (Number.isNaN(ms)) {
    throw new Error("Invalid date for lunar phase calculation");
  }
  const daysSinceEpoch = (ms - NEW_MOON_EPOCH_MS) / MS_PER_DAY;
  let ageDays = daysSinceEpoch % SYNODIC_MONTH_DAYS;
  if (ageDays < 0) ageDays += SYNODIC_MONTH_DAYS;

  const cycleFraction = ageDays / SYNODIC_MONTH_DAYS;
  const illumination = (1 - Math.cos(2 * Math.PI * cycleFraction)) / 2;

  let phaseName;
  let symbol;
  if (cycleFraction < 0.033 || cycleFraction >= 0.967) {
    phaseName = "New Moon";
    symbol = "🌑";
  } else if (cycleFraction < 0.217) {
    phaseName = "Waxing Crescent";
    symbol = "🌒";
  } else if (cycleFraction < 0.283) {
    phaseName = "First Quarter";
    symbol = "🌓";
  } else if (cycleFraction < 0.467) {
    phaseName = "Waxing Gibbous";
    symbol = "🌔";
  } else if (cycleFraction < 0.533) {
    phaseName = "Full Moon";
    symbol = "🌕";
  } else if (cycleFraction < 0.717) {
    phaseName = "Waning Gibbous";
    symbol = "🌖";
  } else if (cycleFraction < 0.783) {
    phaseName = "Last Quarter";
    symbol = "🌗";
  } else {
    phaseName = "Waning Crescent";
    symbol = "🌘";
  }

  return {
    ageDays: Number(ageDays.toFixed(2)),
    cycleFraction: Number(cycleFraction.toFixed(4)),
    illumination: Number(illumination.toFixed(3)),
    illuminationPct: Math.round(illumination * 100),
    phaseName,
    symbol,
    label: `${symbol} ${phaseName} (${Math.round(illumination * 100)}%)`,
  };
}
