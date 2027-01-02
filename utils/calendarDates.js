import { createRequire } from 'node:module';

const { Body, EclipticGeoMoon, MoonPhase, Observer, SearchRiseSet } = createRequire(import.meta.url)('astronomy-engine');
export const IST = 'Asia/Kolkata';
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit'
});
const bengaluru = new Observer(12.9716, 77.5946, 920);
const tithis = [
  'Pratipada', 'Dwitiya', 'Tritiya', 'Chaturthi', 'Panchami', 'Shashthi', 'Saptami',
  'Ashtami', 'Navami', 'Dashami', 'Ekadashi', 'Dwadashi', 'Trayodashi', 'Chaturdashi'
];

export const dateInIndia = date => formatter.format(date);

export function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^(19|20|21)\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}

export function calendarMonth(month) {
  if (typeof month !== 'string' || !isCalendarDate(month + '-01')) return null;
  const first = month + '-01';
  const next = new Date(first);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { first, next: next.toISOString().slice(0, 10) };
}

const nakshatras = [
  'Ashwini', 'Bharani', 'Krittika', 'Rohini', 'Mrigashira', 'Ardra', 'Punarvasu', 'Pushya',
  'Ashlesha', 'Magha', 'Purva Phalguni', 'Uttara Phalguni', 'Hasta', 'Chitra', 'Swati',
  'Vishakha', 'Anuradha', 'Jyeshtha', 'Mula', 'Purva Ashadha', 'Uttara Ashadha',
  'Shravana', 'Dhanishtha', 'Shatabhisha', 'Purva Bhadrapada', 'Uttara Bhadrapada', 'Revati'
];

export function bengaluruPanchang(first, next) {
  const entries = [];
  const end = new Date(next);
  for (const day = new Date(first); day < end; day.setUTCDate(day.getUTCDate() + 1)) {
    const date = day.toISOString().slice(0, 10);
    const sunrise = SearchRiseSet(Body.Sun, bengaluru, 1, new Date(date + 'T00:00:00+05:30'), 1);
    if (!sunrise) throw new Error('Bengaluru sunrise could not be calculated');
    const index = Math.floor(MoonPhase(sunrise) / 12);
    const title = index === 14 ? 'Purnima' : index === 29 ? 'Amavasya' : tithis[index % 15];
    // Indian Astronomical Ephemeris mean Lahiri polynomial, as documented by Swiss Ephemeris.
    const centuries = 1 + sunrise.tt / 36525;
    const ayanamsha = 22 + (27 * 60 + 37.69 + 5025.64 * centuries + 1.11 * centuries ** 2) / 3600;
    const moonLongitude = (EclipticGeoMoon(sunrise).lon - ayanamsha + 360) % 360;
    const nakshatra = nakshatras[Math.floor(moonLongitude * 27 / 360)];
    entries.push({ date, title, paksha: index < 15 ? 'Shukla' : 'Krishna', noClasses: title === 'Amavasya', nakshatra });
  }
  return entries;
}

export function bengaluruTithis(year) {
  return bengaluruPanchang(year + '-01-01', (year + 1) + '-01-01').map(({ date, title, paksha, noClasses }) =>
    ({ date, title, paksha, noClasses })
  );
}
