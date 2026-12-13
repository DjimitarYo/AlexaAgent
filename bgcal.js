// bgcal.js — Bulgarian calendar: official public holidays (with the Labour Code "moved day off" rule),
// Orthodox Easter, and the major name days. All computed locally: no network, no cost.
// Name days follow popular tradition and cover the common names only; sources differ on some dates.
const TZ = process.env.TZ_NAME || 'Europe/Sofia';

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const utc = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
const addDays = (d, n) => new Date(d.getTime() + n * 86400e3);
const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const weekday = (d) => d.toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
const nice = (d) => d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

// Orthodox Easter Sunday as a Gregorian date (Julian computus + 13 days, valid 1900-2099).
function orthodoxEaster(year) {
  const a = year % 4; const b = year % 7; const c = year % 19;
  const d = (19 * c + 15) % 30; const e = (2 * a + 4 * b - d + 34) % 7;
  const month = Math.floor((d + e + 114) / 31); const day = ((d + e + 114) % 31) + 1;
  return addDays(utc(year, month, day), 13);
}

const FIXED_HOLIDAYS = [
  ['01-01', 'New Year\'s Day', 'Нова година'],
  ['03-03', 'Liberation Day (national holiday)', 'Ден на Освобождението'],
  ['05-01', 'Labour Day', 'Ден на труда'],
  ['05-06', 'St George\'s Day and Army Day', 'Гергьовден'],
  ['05-24', 'Day of the Bulgarian alphabet, education and culture', '24 май'],
  ['09-06', 'Unification Day', 'Ден на Съединението'],
  ['09-22', 'Independence Day', 'Ден на Независимостта'],
  ['12-24', 'Christmas Eve', 'Бъдни вечер'],
  ['12-25', 'Christmas Day', 'Рождество Христово'],
  ['12-26', 'Second day of Christmas', 'Рождество Христово'],
];

// All non-working days of a year: [{date, name, bg, moved?}], sorted.
function holidays(year) {
  const easter = orthodoxEaster(year);
  const list = FIXED_HOLIDAYS.map(([md, name, bg]) => ({ date: `${year}-${md}`, name, bg }));
  const easterDays = [[-2, 'Good Friday', 'Велики петък'], [-1, 'Holy Saturday', 'Велика събота'], [0, 'Easter Sunday', 'Великден'], [1, 'Easter Monday', 'Великден']];
  for (const [off, name, bg] of easterDays) list.push({ date: iso(addDays(easter, off)), name: `${name} (Orthodox Easter)`, bg, easter: true });
  // Labour Code art. 154(2): a holiday on a Saturday or Sunday (except the Easter days) makes the next working day(s) a day off.
  const taken = new Set(list.map((h) => h.date));
  const moved = [];
  for (const h of [...list].sort((x, y) => x.date.localeCompare(y.date))) {
    if (h.easter) continue;
    const d = new Date(`${h.date}T00:00:00Z`); const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) continue;
    let n = addDays(d, 1);
    while (n.getUTCDay() === 0 || n.getUTCDay() === 6 || taken.has(iso(n))) n = addDays(n, 1);
    taken.add(iso(n));
    moved.push({ date: iso(n), name: `Day off in lieu of ${h.name}`, bg: 'Почивен ден', moved: true });
  }
  return [...list, ...moved].sort((x, y) => x.date.localeCompare(y.date));
}

// Major fixed name days: 'MM-DD': [feast (Latin), feast (Cyrillic), names...]
const NAME_DAYS = {
  '01-01': ['Vasilyovden', 'Васильовден', 'Васил', 'Василка', 'Весела', 'Веселин', 'Веселина'],
  '01-06': ['Yordanovden (Epiphany)', 'Йордановден', 'Йордан', 'Йорданка', 'Богдан', 'Богдана', 'Божидар', 'Данчо'],
  '01-07': ['Ivanovden', 'Ивановден', 'Иван', 'Иванка', 'Ивана', 'Ивайло', 'Йоан', 'Йоана', 'Калоян', 'Ваньо', 'Ваня'],
  '01-17': ['Antonovden', 'Антоновден', 'Антон', 'Антония', 'Антоанета', 'Андон', 'Тони', 'Дончо'],
  '01-18': ['Atanasovden', 'Атанасовден', 'Атанас', 'Атанаска', 'Наско', 'Нася'],
  '02-01': ['Trifonovden', 'Трифоновден', 'Трифон'],
  '02-10': ['St Haralampi', 'Св. Харалампий', 'Харалампи', 'Ламби'],
  '03-01': ['St Evdokia', 'Св. Евдокия', 'Евдокия', 'Марта'],
  '03-25': ['Blagoveshtenie (Annunciation)', 'Благовещение', 'Благовест', 'Благовеста', 'Благой', 'Вангел', 'Евангелина'],
  '05-06': ['Gergyovden', 'Гергьовден', 'Георги', 'Гергана', 'Гинка', 'Ганка', 'Гошо', 'Галин', 'Галина'],
  '05-11': ['Sts Cyril and Methodius', 'Св. св. Кирил и Методий', 'Кирил', 'Кирила', 'Методи'],
  '05-21': ['Sts Konstantin and Elena', 'Св. св. Константин и Елена', 'Константин', 'Костадин', 'Коста', 'Елена', 'Елка', 'Ели', 'Динко'],
  '06-24': ['Enyovden', 'Еньовден', 'Еньо', 'Янко', 'Яни', 'Янка', 'Яна'],
  '06-29': ['Petrovden', 'Петровден', 'Петър', 'Петя', 'Петрана', 'Пенчо', 'Павел', 'Павлина', 'Камен'],
  '06-30': ['Twelve Apostles', 'Събор на дванадесетте апостоли', 'Апостол'],
  '07-07': ['St Nedelya', 'Св. Неделя', 'Неделя', 'Недялко', 'Недялка', 'Нели'],
  '07-15': ['St Vladimir', 'Св. Владимир', 'Владимир', 'Владимира'],
  '07-17': ['St Marina', 'Св. Марина', 'Марина', 'Марин'],
  '07-20': ['Ilinden', 'Илинден', 'Илия', 'Илиян', 'Илияна', 'Илко', 'Илка'],
  '07-22': ['St Mary Magdalene', 'Св. Мария Магдалина', 'Магдалена', 'Магда'],
  '07-27': ['St Panteleimon', 'Св. Пантелеймон', 'Пантелей'],
  '08-15': ['Golyama Bogoroditsa (Assumption)', 'Голяма Богородица', 'Мария', 'Мариана', 'Мариян', 'Марио', 'Мара', 'Мариела', 'Преслава'],
  '08-26': ['Sts Adrian and Natalia', 'Св. св. Адриан и Наталия', 'Адриан', 'Адриана', 'Наталия'],
  '08-30': ['St Alexander Nevsky', 'Св. Александър Невски', 'Александър', 'Александра', 'Сашо'],
  '09-01': ['St Simeon', 'Св. Симеон', 'Симеон', 'Симеона', 'Симона', 'Мони'],
  '09-14': ['Krastovden', 'Кръстовден', 'Кръстьо', 'Кръстина', 'Кръстан'],
  '09-17': ['Faith, Hope, Love and Sofia', 'Вяра, Надежда, Любов и София', 'София', 'Софка', 'Вяра', 'Надежда', 'Надя', 'Любов', 'Любомир', 'Любка'],
  '10-14': ['Petkovden', 'Петковден', 'Петко', 'Петка', 'Пенка', 'Параскева'],
  '10-26': ['Dimitrovden', 'Димитровден', 'Димитър', 'Димитрина', 'Димитрия', 'Митко', 'Димо', 'Драган', 'Митра'],
  '10-27': ['St Nestor', 'Св. Нестор', 'Нестор'],
  '11-08': ['Arhangelovden', 'Архангеловден', 'Михаил', 'Михаела', 'Ангел', 'Ангелина', 'Гавраил', 'Рангел', 'Райна', 'Емил', 'Емилия'],
  '11-11': ['St Mina', 'Св. Мина', 'Мина', 'Минчо', 'Минка', 'Виктор', 'Виктория'],
  '11-14': ['St Philip', 'Св. Филип', 'Филип'],
  '11-24': ['St Ekaterina', 'Св. Екатерина', 'Екатерина', 'Катерина', 'Катя'],
  '11-25': ['St Kliment of Ohrid', 'Св. Климент Охридски', 'Климент'],
  '11-26': ['St Stiliyan', 'Св. Стилиян', 'Стилиян', 'Стилияна'],
  '11-30': ['Andreevden', 'Андреевден', 'Андрей', 'Андреа', 'Андриана', 'Първан', 'Храбър'],
  '12-04': ['St Varvara', 'Св. Варвара', 'Варвара', 'Барбара'],
  '12-05': ['St Sava', 'Св. Сава', 'Сава', 'Савка', 'Савина'],
  '12-06': ['Nikulden', 'Никулден', 'Николай', 'Никола', 'Николина', 'Николета', 'Нина', 'Нено', 'Ненка', 'Нико'],
  '12-09': ['St Anna', 'Св. Анна', 'Анна', 'Ана', 'Анета', 'Анка'],
  '12-12': ['St Spiridon', 'Св. Спиридон', 'Спиридон', 'Спиро'],
  '12-17': ['St Daniel', 'Св. пророк Данаил', 'Данаил', 'Даниел', 'Даниела'],
  '12-20': ['Ignazhden', 'Игнажден', 'Игнат', 'Игнатий', 'Огнян', 'Огняна', 'Пламен', 'Пламена', 'Искра'],
  '12-22': ['St Anastasia', 'Св. Анастасия', 'Анастасия', 'Анастас'],
  '12-24': ['Budni Vecher (Christmas Eve)', 'Бъдни вечер', 'Евгени', 'Евгения', 'Бистра'],
  '12-25': ['Rozhdestvo (Christmas)', 'Рождество Христово', 'Христо', 'Христина', 'Християн', 'Кристиян', 'Кристина', 'Радослав', 'Радостин', 'Младен'],
  '12-26': ['Sabor of the Theotokos', 'Събор на Пресвета Богородица', 'Давид', 'Йосиф'],
  '12-27': ['Stefanovden', 'Стефановден', 'Стефан', 'Стефка', 'Стефания', 'Стоян', 'Стоянка', 'Станимир', 'Венцислав', 'Запрян'],
};
// Name days that move with Orthodox Easter: [offset in days from Easter Sunday, feast, feast bg, names...]
const MOVABLE = [
  [-43, 'Todorovden', 'Тодоровден', 'Тодор', 'Тодорка', 'Теодор', 'Теодора', 'Дора'],
  [-8, 'Lazarovden', 'Лазаровден', 'Лазар', 'Лазарина'],
  [-7, 'Tsvetnitsa (Palm Sunday)', 'Цветница', 'Цветан', 'Цветана', 'Цветелина', 'Цветомир', 'Лилия', 'Роза', 'Росица', 'Виолета', 'Маргарита', 'Ралица', 'Явор', 'Здравко', 'Невена', 'Калина', 'Камелия', 'Жасмина', 'Теменуга', 'Ива', 'Върбан'],
  [0, 'Velikden (Easter)', 'Великден', 'Велико', 'Велика', 'Величка', 'Велин', 'Велислав', 'Велислава'],
  [7, 'Tomina Nedelya', 'Томина неделя', 'Тома', 'Томислав'],
  [39, 'Spasovden', 'Спасовден', 'Спас', 'Спаска', 'Спасимир'],
];

// Latin transliteration so English speech-to-text ("Dimitar", "Georgi") finds Cyrillic names.
const TR = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sht', ъ: 'a', ь: 'y', ю: 'yu', я: 'ya' };
const translit = (s) => String(s).toLowerCase().replace(/[а-я]/g, (c) => TR[c] ?? c);
// loose key: lower case, Latin, common spelling variants folded (Dimiter/Dimitar, Georgy/Georgi, Iordan/Yordan, Hristo/Christo)
const key = (s) => translit(s).replace(/[^a-z]/g, '').replace(/^ch(?=r)/, 'h').replace(/^io/, 'yo').replace(/iya/g, 'ia').replace(/iyu/g, 'iu').replace(/y$/, 'i').replace(/er$/, 'ar').replace(/ks/g, 'x').replace(/(.)\1/g, '$1');

// Name days on a date: [{feast, bg, names}]
function nameDaysOn(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const out = [];
  const fixed = NAME_DAYS[`${pad(m)}-${pad(d)}`];
  if (fixed) out.push({ feast: fixed[0], bg: fixed[1], names: fixed.slice(2) });
  const easter = orthodoxEaster(y);
  for (const [off, feast, bg, ...names] of MOVABLE) if (iso(addDays(easter, off)) === isoDate) out.push({ feast, bg, names });
  return out;
}

// Short forms people actually say, mapped to the name in the lists above. Only unambiguous ones.
const SHORT_NAMES = Object.fromEntries(Object.entries({
  Vicky: 'Виктория', Viki: 'Виктория', Vicki: 'Виктория', Mitko: 'Димитър', Gosho: 'Георги', Niki: 'Николай', Nicky: 'Николай',
  Sasho: 'Александър', Alex: 'Александър', Pesho: 'Петър', Toni: 'Антон', Tony: 'Антон', Kati: 'Екатерина', Katya: 'Екатерина',
  Eli: 'Елена', Mimi: 'Мария', Vanya: 'Иван', Vasko: 'Васил', Stefcho: 'Стефан',
}).map(([short, full]) => [key(short), key(full)]));

// Next name day for a given first name, on or after fromIso: {date, feast, bg, matched} or null.
function nameDayFor(name, fromIso = todayIso()) {
  const k0 = key(name);
  if (!k0) return null;
  const k = SHORT_NAMES[k0] || k0;
  const y0 = Number(fromIso.slice(0, 4));
  const hits = [];
  for (const y of [y0, y0 + 1]) {
    for (const [md, v] of Object.entries(NAME_DAYS)) {
      const m = v.slice(2).find((n) => key(n) === k);
      if (m) hits.push({ date: `${y}-${md}`, feast: v[0], bg: v[1], matched: m });
    }
    const easter = orthodoxEaster(y);
    for (const [off, feast, bg, ...names] of MOVABLE) {
      const m = names.find((n) => key(n) === k);
      if (m) hits.push({ date: iso(addDays(easter, off)), feast, bg, matched: m });
    }
  }
  return hits.filter((h) => h.date >= fromIso).sort((a, b) => a.date.localeCompare(b.date))[0] || null;
}

const fmtNames = (names) => names.map((n) => `${n} (${translit(n).replace(/^./, (c) => c.toUpperCase())})`).join(', ');

// Tool entry: {date?: 'YYYY-MM-DD', name?: string, days?: number}
function getBgCalendar({ date, name, days } = {}) {
  const today = todayIso();
  const d0 = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : today;
  const d = new Date(`${d0}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return `Invalid date "${date}". Use YYYY-MM-DD.`;
  const span = Math.min(Math.max(parseInt(days, 10) || 60, 1), 400);
  const lines = [];
  if (name) {
    const h = nameDayFor(name, d0);
    lines.push(h
      ? `Name day for ${h.matched} (${name}): ${nice(new Date(`${h.date}T00:00:00Z`))}, ${h.feast} (${h.bg}).`
      : `"${name}" is not in the built-in list of major name days. Use web_search for "имен ден ${name}" if the user wants it.`);
    if (!date && !days) return lines.join('\n');   // a plain "when is X's name day": the answer only, no holiday list
  }
  const y = d.getUTCFullYear();
  const hol = [...holidays(y), ...holidays(y + 1)];
  const todayHol = hol.filter((h) => h.date === d0);
  const wd = d.getUTCDay();
  const off = todayHol.length ? `a public holiday: ${todayHol.map((h) => h.name).join(', ')}` : (wd === 0 || wd === 6 ? 'a weekend day' : 'a normal working day');
  lines.push(`${nice(d)}${d0 === today ? ' (today)' : ''} is ${off} in Bulgaria.`);
  const nd = nameDaysOn(d0);
  lines.push(nd.length ? `Name days that day: ${nd.map((n) => `${n.feast} (${n.bg}): ${fmtNames(n.names)}`).join('; ')}.` : 'No major name day that day.');
  const end = iso(addDays(d, span));
  const next = hol.filter((h) => h.date > d0 && h.date <= end);
  lines.push(next.length
    ? `Days off in the next ${span} days:\n${next.map((h) => `- ${nice(new Date(`${h.date}T00:00:00Z`))}: ${h.name}`).join('\n')}`
    : `No public holidays in the next ${span} days.`);
  const upcoming = [];
  for (let i = 1; i <= Math.min(span, 14); i++) {
    const di = iso(addDays(d, i));
    for (const n of nameDaysOn(di)) upcoming.push(`- ${nice(new Date(`${di}T00:00:00Z`))}: ${n.feast}: ${fmtNames(n.names.slice(0, 6))}`);
  }
  if (upcoming.length) lines.push(`Name days in the next two weeks:\n${upcoming.join('\n')}`);
  lines.push('Name days cover the common names by popular tradition; school holidays are not included.');
  return lines.join('\n');
}

module.exports = { getBgCalendar, orthodoxEaster, holidays, nameDaysOn, nameDayFor, _internal: { key, translit, iso } };
