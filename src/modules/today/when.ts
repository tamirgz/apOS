/**
 * Read a plain sentence as something to schedule:
 *
 *   "Vendor call Tue 4pm for 45 min"      → Tuesday 16:00–16:45
 *   "Gym tomorrow 7-8am"                  → tomorrow 07:00–08:00
 *   "Deep work every Sun–Thu at 9 for 2h" → repeats, 09:00–11:00
 *
 * Whatever is recognised comes out of the title; the rest stays as typed. Pure —
 * no I/O — so the browser can preview what it understood before anything is saved.
 */
export interface When {
  title: string;
  /** Local midnight of the day that was named. */
  day?: Date;
  /** Minutes from midnight. */
  time?: number;
  minutes?: number;
  /** Weekdays (0 = Sunday) for "every …". */
  repeat?: number[];
}

const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const D = "(?:sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)s?";
const M =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DASH = "\\s*(?:-|–|—|to|until|till)\\s*";
const NUM = "\\d+(?:\\.\\d+)?";
const HOURS = "(?:hours?|hrs?|h)";
const MINS = "(?:minutes?|mins?|m)";

const dow = (s: string) => DAY_NAMES.findIndex((d) => d.startsWith(s.toLowerCase().slice(0, 3)));

const midnight = (d: Date, plus = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + plus);

/** "4", "4pm", "16:30" → minutes from midnight. `lean` settles an hour without am/pm. */
function clock(h: string, m: string | undefined, half: string | undefined, lean: "am" | "pm" | null): number | null {
  let hour = Number(h);
  const min = m ? Number(m) : 0;
  if (min > 59) return null;
  const ap = half?.toLowerCase().slice(0, 1);
  if (ap) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (ap === "p" ? 12 : 0);
  } else {
    if (hour > 23) return null;
    // "at 4" is the afternoon, "at 9" the morning; "04:00" and "16:00" mean what they say.
    if (h.length === 1 && lean !== "am" && ((lean === "pm" && hour > 0) || (hour >= 1 && hour <= 6))) hour += 12;
  }
  return hour * 60 + min;
}

/** "sun-thu", "mon, wed and fri" → weekday numbers. Null when it isn't a list of days. */
function dayList(s: string): number[] | null {
  const out = new Set<number>();
  for (const part of s.split(/\s*(?:,|&|\band\b)\s*/i).filter(Boolean)) {
    const range = part.match(new RegExp(`^(${D})${DASH}(${D})$`, "i"));
    if (range) {
      for (let d = dow(range[1]), end = dow(range[2]), n = 0; n < 7; n++, d = (d + 1) % 7) {
        out.add(d);
        if (d === end) break;
      }
    } else if (new RegExp(`^${D}$`, "i").test(part)) out.add(dow(part));
    else return null;
  }
  return out.size ? [...out].sort() : null;
}

/** `workDays`: what "every weekday" means here (Sunday–Thursday by default). */
export function parseWhen(input: string, now: Date, workDays: number[] = [0, 1, 2, 3, 4]): When {
  let s = ` ${input.replace(/\s+/g, " ").trim()} `;
  const out: When = { title: "" };

  /** Try a pattern bounded by spaces/punctuation; when `accept` accepts it, cut it out. */
  const take = (src: string, accept: (m: RegExpMatchArray) => boolean): boolean => {
    const m = s.match(new RegExp(`(?<=[\\s,(])(?:${src})(?=[\\s,.;)!?])`, "i"));
    if (!m || !accept(m)) return false;
    s = `${s.slice(0, m.index)} ${s.slice(m.index! + m[0].length)}`;
    return true;
  };

  // Repeats — before single days, so "every Sunday" isn't read as this Sunday.
  const list = `${D}(?:(?:${DASH}|\\s*,\\s*(?:and\\s+)?|\\s*&\\s*|\\s+and\\s+)${D})*`;
  const repeat = (days: number[] | null) => {
    if (days) out.repeat = days;
    return !!days;
  };
  void (
    take("every\\s?day|daily", () => repeat([0, 1, 2, 3, 4, 5, 6])) ||
    take("(?:on\\s+)?(?:every\\s+(?:week|work)\\s?days?|weekdays|workdays)", () => repeat([...workDays].sort())) ||
    take(`(?:every|each)\\s+(${list})`, (m) => repeat(dayList(m[1])))
  );

  // Length, before times: "for 2" would otherwise look like an hour.
  const length = (n: number) => {
    const min = Math.round(n);
    if (min < 1 || min > 12 * 60) return false;
    out.minutes = min;
    return true;
  };
  void (
    take(`(?:for\\s+)?(\\d+)\\s*${HOURS}\\s*(?:and\\s+)?(\\d+)\\s*(?:${MINS})?`, (m) => length(+m[1] * 60 + +m[2])) ||
    take(`(?:for\\s+)?(?:an?|one)\\s+hour\\s+and\\s+a\\s+half`, () => length(90)) ||
    take(`(?:for\\s+)?half\\s+an?\\s+hour`, () => length(30)) ||
    take(`for\\s+an?\\s+hour`, () => length(60)) ||
    take(`for\\s+(${NUM})\\s*${HOURS}`, (m) => length(+m[1] * 60)) ||
    take(`for\\s+(\\d+)\\s*${MINS}`, (m) => length(+m[1])) ||
    take(`(${NUM})\\s*(?:hours?|hrs?|h)`, (m) => length(+m[1] * 60)) ||
    take(`(\\d+)\\s*(?:minutes?|mins?)`, (m) => length(+m[1]))
  );

  // Days.
  const setDay = (d: Date | null) => {
    if (!d || Number.isNaN(d.getTime())) return false;
    out.day = d;
    return true;
  };
  let namedDow: number | null = null;
  const monthDay = (month: string, date: string) => {
    const mo = MONTHS.indexOf(month.toLowerCase().slice(0, 3));
    let d = new Date(now.getFullYear(), mo, Number(date));
    if (d.getMonth() !== mo) return false;
    if (d < midnight(now)) d = new Date(now.getFullYear() + 1, mo, Number(date));
    return setDay(d);
  };
  if (!out.repeat) {
    void (
      take("(?:on\\s+)?(\\d{4})-(\\d{2})-(\\d{2})", (m) => {
        const d = new Date(+m[1], +m[2] - 1, +m[3]);
        return d.getMonth() === +m[2] - 1 && setDay(d);
      }) ||
      take("today|tonight", () => setDay(midnight(now))) ||
      take("tomorrow|tmrw?|tmr", () => setDay(midnight(now, 1))) ||
      take("in\\s+(\\d{1,2})\\s+(days?|weeks?)", (m) => setDay(midnight(now, +m[1] * (/^w/i.test(m[2]) ? 7 : 1)))) ||
      take(`(?:on\\s+)?(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${M})`, (m) => monthDay(m[2], m[1])) ||
      take(`(?:on\\s+)?(${M})\\s+(\\d{1,2})(?:st|nd|rd|th)?`, (m) => monthDay(m[1], m[2])) ||
      take(`(?:(?:on|this|next)\\s+)?(${D})`, (m) => {
        // "sun cream", "sat with Dana": a bare sun/sat counts only next to a time or at the end.
        const after = s.slice(m.index! + m[0].length).trim();
        if (/^(?:sun|sat)$/i.test(m[0]) && /^(?!(?:at|from|for|noon)\b)\p{L}/iu.test(after)) return false;
        namedDow = dow(m[1]);
        return setDay(midnight(now, (namedDow - now.getDay() + 7) % 7));
      })
    );
  }

  // Times.
  const T = "(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm|a\\.m\\.?|p\\.m\\.?)?";
  const at = (min: number | null, end?: number | null) => {
    if (min == null) return false;
    out.time = min;
    if (end != null && end > min) out.minutes = end - min;
    return true;
  };
  void (
    take(`(?:(?:from|at|between)\\s+)?${T}(?:${DASH}|\\s+and\\s+)${T}`, (m) => {
      // A bare "3-4" is only a time after from/at, or with a colon or am/pm somewhere.
      if (!/^(?:from|at|between)/i.test(m[0]) && !m[2] && !m[3] && !m[5] && !m[6]) return false;
      const endHalf = m[6]?.toLowerCase().startsWith("p") ? "pm" : m[6] ? "am" : null;
      const end = clock(m[4], m[5], m[6], null);
      // "2-3pm" shares the pm; "11-1pm" doesn't.
      let start = clock(m[1], m[2], m[3] ?? (endHalf && +m[1] <= 12 ? endHalf : undefined), null);
      if (start != null && end != null && start >= end && !m[3] && endHalf === "pm") start -= 12 * 60;
      if (start != null && end != null && end <= start && !m[6] && end + 12 * 60 > start) return at(start, end + 12 * 60);
      return at(start, end);
    }) ||
    take("(?:at\\s+)?(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm|a\\.m\\.?|p\\.m\\.?)", (m) => at(clock(m[1], m[2], m[3], null))) ||
    take("(?:at\\s+)?(\\d{1,2}):(\\d{2})", (m) => at(clock(m[1], m[2], undefined, null))) ||
    take("(?:at|@)\\s*(\\d{1,2})", (m) => at(clock(m[1], undefined, undefined, /tonight/i.test(input) ? "pm" : null))) ||
    take("(?:at\\s+)?noon", () => at(12 * 60))
  );

  // "Sunday 9am" said on a Sunday afternoon is next Sunday.
  if (out.day && namedDow === now.getDay() && (out.time == null || out.time <= now.getHours() * 60 + now.getMinutes())) {
    out.day = midnight(now, 7);
  }

  out.title = s
    .replace(/\s+([,.;!?)])/g, "$1")
    .replace(/\(\s*\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:^|\s)(?:at|on|for|from|every|@)$/i, "")
    .replace(/^[\s,;–—-]+|[\s,;–—-]+$/g, "");
  return out;
}

/** The moment a sentence names. A time alone means today, or tomorrow once it has passed. */
export function startOf(w: When, now: Date): Date | null {
  if (w.time == null) return null;
  const on = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, w.time);
  if (w.day) return on(w.day);
  const today = on(now);
  return today > now ? today : on(midnight(now, 1));
}

/** 540 → "09:00" */
export const toHHMM = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** [0,1,2,3,4] → "Sun–Thu", [1,3] → "Mon, Wed", all seven → "every day". */
export function daysLabel(days: number[]): string {
  const d = [...new Set(days)].sort();
  const name = (n: number) => DAY_NAMES[n][0].toUpperCase() + DAY_NAMES[n].slice(1, 3);
  if (d.length === 7) return "every day";
  if (d.length > 2 && d[d.length - 1] - d[0] === d.length - 1) return `${name(d[0])}–${name(d[d.length - 1])}`;
  return d.map(name).join(", ");
}

/** What the box understood, for the line under it. Null when nothing was recognised. */
export function describeWhen(w: When, now: Date): string | null {
  const length = w.minutes ? (w.minutes % 60 ? (w.minutes > 60 ? `${Math.floor(w.minutes / 60)}h ${w.minutes % 60}m` : `${w.minutes}m`) : `${w.minutes / 60}h`) : null;
  const span = w.time == null ? length : w.minutes ? `${toHHMM(w.time)}–${toHHMM((w.time + w.minutes) % 1440)}` : toHHMM(w.time);
  if (w.repeat) return [`repeats ${daysLabel(w.repeat)}`, span].filter(Boolean).join(" · ");
  const day = w.day ?? (w.time != null ? startOf(w, now) : null);
  const parts = [day?.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }), span].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** The kind a typed box gets: "Deep work" and "Focus on X" are deep, the rest personal. */
export const typedKind = (title: string): "deep" | "personal" => (/\b(deep work|focus)\b/i.test(title) ? "deep" : "personal");
