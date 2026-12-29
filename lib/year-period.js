'use strict';
// Holiday and summer periods of thermostats. The box stores no year: a period is given in minutes since
// 1 January and comes back every year until it is removed. 29 February always counts, also in other years.

const MINUTES_PER_DAY = 24 * 60;
const DAYS_PER_YEAR = 366;
const LEAP_YEAR = 2024;
const MAX_HOLIDAY_PERIODS = 4;

/**
 * Minutes since the beginning of the year for "2027-02-14", "02-14" or, with hours, "2027-02-14T15:00".
 * Returns null if the text is no such date.
 */
function minuteOfYear(text, hoursAllowed) {
    const match = /^(?:(\d{4})-)?(\d{2})-(\d{2})(?:[T ](\d{2}):00)?$/.exec(String(text));
    if (!match || (match[4] !== undefined && !hoursAllowed)) {
        return null;
    }
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4] || 0);
    const date = new Date(Date.UTC(LEAP_YEAR, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23) {
        return null;   // e.g. 31 April
    }
    const dayOfYear = (date.getTime() - Date.UTC(LEAP_YEAR, 0, 1)) / (MINUTES_PER_DAY * 60 * 1000);
    return dayOfYear * MINUTES_PER_DAY + hour * 60;
}

/**
 * { startTime, endTime } for { from, to }, or null if a date is wrong. The last day is included.
 * "from" may be later in the year than "to": the period then goes past New Year.
 */
function yearPeriod(value, hoursAllowed) {
    if (value === null || typeof value !== 'object') {
        return null;
    }
    const startTime = minuteOfYear(value.from, hoursAllowed);
    const endTime = minuteOfYear(value.to, hoursAllowed);
    return startTime === null || endTime === null ? null : { startTime: startTime, endTime: endTime };
}

/** Days of the year (0..365) a period covers. */
function daysOf(period) {
    const lastDay = Math.floor(period.endTime / MINUTES_PER_DAY);
    const days = [];
    let day = Math.floor(period.startTime / MINUTES_PER_DAY);
    while (day !== lastDay) {
        days.push(day);
        day = (day + 1) % DAYS_PER_YEAR;
    }
    days.push(lastDay);
    return days;
}

/** True if two of the periods share a day (the box does not allow that). */
function haveOverlap(periods) {
    const allDays = periods.flatMap(daysOf);
    return new Set(allDays).size !== allDays.length;
}

module.exports = { MAX_HOLIDAY_PERIODS, minuteOfYear, yearPeriod, haveOverlap };
