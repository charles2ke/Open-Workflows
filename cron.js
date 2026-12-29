// Schedules in five-field cron format (minute hour day month weekday), always in
// UTC. Used by the page to check a schedule and show its next run, and by the
// server to start scheduled workflows. Loaded by the page as a classic script
// (exposed as `WorkflowCron`) and by Node via require.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WorkflowCron = api;
})(typeof self !== 'undefined' ? self : this, () => {
  const SHORTCUTS = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' };
  const FIELDS = [['minute', 0, 59], ['hour', 0, 23], ['day', 1, 31], ['month', 1, 12], ['weekday', 0, 7]];
  const NAMES = {
    month: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'],
    weekday: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
  };

  function parseField(source, [name, min, max]) {
    const invalid = () => { throw new Error(`“${source}” is not a valid ${name}`); };
    const valueOf = text => {
      const named = NAMES[name]?.indexOf(text.toLowerCase()) ?? -1;
      const value = named !== -1 ? named + (name === 'month' ? 1 : 0) : /^\d{1,2}$/.test(text) ? Number(text) : NaN;
      return value >= min && value <= max ? value : invalid();
    };
    const values = new Set();
    for (const part of source.split(',')) {
      const match = /^(\*|\w+)(?:-(\w+))?(?:\/(\d{1,2}))?$/.exec(part);
      if (!match || (match[1] === '*' && match[2])) invalid();
      const step = match[3] === undefined ? 1 : Number(match[3]);
      if (!step) invalid();
      const from = match[1] === '*' ? min : valueOf(match[1]);
      const to = match[1] === '*' ? max : match[2] ? valueOf(match[2]) : match[3] ? max : from;
      if (from > to) invalid();
      for (let value = from; value <= to; value += step) values.add(name === 'weekday' ? value % 7 : value);
    }
    return values;
  }

  // Returns a function that tells whether a date's minute matches. Throws an
  // Error with a readable message when the schedule is not valid.
  function parse(expression) {
    const source = String(expression ?? '').trim();
    const parts = (Object.hasOwn(SHORTCUTS, source) ? SHORTCUTS[source] : source).split(/\s+/);
    if (parts.length !== 5) throw new Error('A schedule needs five parts: minute, hour, day, month and weekday');
    const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]));
    // As in cron, when both day and weekday are limited, either may match.
    const either = !parts[2].startsWith('*') && !parts[4].startsWith('*');
    const matchesDay = date => {
      const day = days.has(date.getUTCDate());
      const weekday = weekdays.has(date.getUTCDay());
      return months.has(date.getUTCMonth() + 1) && (either ? day || weekday : day && weekday);
    };
    const matches = date => minutes.has(date.getUTCMinutes()) && hours.has(date.getUTCHours()) && matchesDay(date);
    return { matches, matchesDay, hours };
  }

  const matches = (expression, date) => parse(expression).matches(date);

  // The next matching minute after `from`, or null when there is none within
  // about eight years (for example 30 February).
  function next(expression, from = new Date()) {
    const schedule = parse(expression);
    const date = new Date(from);
    date.setUTCSeconds(0, 0);
    date.setUTCMinutes(date.getUTCMinutes() + 1);
    const end = date.getTime() + 8.1 * 366 * 86400000;
    while (date.getTime() <= end) {
      if (!schedule.matchesDay(date)) date.setUTCHours(24, 0, 0, 0);
      else if (!schedule.hours.has(date.getUTCHours())) date.setUTCMinutes(60, 0, 0);
      else if (!schedule.matches(date)) date.setUTCMinutes(date.getUTCMinutes() + 1);
      else return date;
    }
    return null;
  }

  return { parse, matches, next };
});
