'use strict';
// Readable statistics of a unit (temperatures, humidities, voltages, powers, energies) from the
// "statistics" object of /configuration/units/{UID} or /overview/units/{UID}. Pure functions.
//
// The box sends values newest first. For short-term data (period hour/day) the interval is only an
// approximation (API description), so the times added here are approximate too.

const KINDS = ['temperatures', 'humidities', 'voltages', 'powers', 'energies'];
const SHORT_TERM_PERIODS = ['hour', 'day'];

/** One statistics series: state, period, interval, values (newest first) and approximate times. */
function readableSeries(series, readAtMs) {
    const values = Array.isArray(series.values) ? series.values : [];
    const result = {
        state: series.statisticsState,
        period: series.period,
        intervalSeconds: series.interval,
        values: values,
    };
    if (SHORT_TERM_PERIODS.includes(series.period) && series.interval > 0) {
        result.approximateTimes = values.map((value, index) =>
            new Date(readAtMs - index * series.interval * 1000).toISOString());
    }
    return result;
}

/**
 * All statistics of a unit, by kind: { temperatures: [series...], ... }.
 * Only valid series are kept (outdated/notConnected carry no usable values).
 * Returns null if the unit has no statistics.
 */
function readableStatistics(statistics, readAtMs) {
    if (!statistics || typeof statistics !== 'object') {
        return null;
    }
    const result = {};
    for (const kind of KINDS) {
        const seriesList = Array.isArray(statistics[kind]) ? statistics[kind] : [];
        const valid = seriesList.filter((series) => series.statisticsState === 'valid');
        if (valid.length > 0) {
            result[kind] = valid.map((series) => readableSeries(series, readAtMs));
        }
    }
    return Object.keys(result).length > 0 ? result : null;
}

module.exports = { readableStatistics };
