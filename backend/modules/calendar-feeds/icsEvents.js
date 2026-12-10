'use strict';

const ICAL = require('ical.js');
const moment = require('moment-timezone');
const { FeedFetchError } = require('./fetcher');

const MAX_ITERATIONS = 20000;
// What one feed may cost for one range, whatever it holds. Both sit far above
// a calendar a person can read, and an event past them is left out. Without
// them a few kilobytes of old series hold the server up for seconds, and a
// feed of long events fills its memory. A step is one date a rule looks at,
// passed or refused: a rule that refuses nearly every date costs as much per
// date as one that passes them.
const MAX_RANGE_STEPS = 200000;
const MAX_RANGE_OCCURRENCES = 20000;
// Dates a rule may turn down in a row. A real rule's longest gap is years of
// days, so only a rule no date can satisfy gets here.
const MAX_REFUSED_DATES = 100000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
// Dates are compared as printed in the event's own zone, which can sit more
// than a day from the user's. The pad only ever lets extra events through to
// the exact, zone-aware check.
const WINDOW_PAD_DAYS = 3;

// ical.js steps through time until a date passes all of a rule's BY filters.
// Below MONTHLY that loop has no limit, so a rule no date can pass (every day
// that is 30 February) never returns and every user's request waits behind it.
// This check runs on each step, so refusing here ends the loop as an error the
// feed reports. Patched here because no ical.js release bounds it.
const passesRuleFilters = ICAL.RecurIterator.prototype.check_contracting_rules;
// Steps taken in the current eventsForRange call, which runs without yielding.
let rangeSteps = 0;
ICAL.RecurIterator.prototype.check_contracting_rules = function () {
    rangeSteps++;
    if (passesRuleFilters.call(this)) {
        this.refusedDates = 0;
        return true;
    }
    this.refusedDates = (this.refusedDates || 0) + 1;
    if (this.refusedDates > MAX_REFUSED_DATES) {
        throw new Error('This calendar has a repeating event with no dates');
    }
    return false;
};

const PROPERTY_NAME = /^([A-Za-z-]+)[;:]/;

// The date part of a DTSTART/DTEND line as a day count, or null when it
// cannot be read (the event is then kept).
function lineDayNumber(line) {
    const value = line.slice(line.lastIndexOf(':') + 1);
    const match = /^(\d{4})(\d{2})(\d{2})/.exec(value);
    if (!match) return null;
    return dayNumber(Number(match[1]), Number(match[2]), Number(match[3]));
}

// Big feeds (years of work meetings) are mostly one-off events long past,
// which no view ever shows. Dropping them before parsing keeps the parsed
// copy, held per process for 15 minutes, small. Series and THISANDFUTURE
// exceptions are always kept, since they reach forward in time.
function dropPastEvents(text, keepFromDay) {
    const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    const kept = [];
    let block = null;
    let reachesForward = false;
    let lastDay = null;

    for (const line of lines) {
        if (block === null) {
            if (line === 'BEGIN:VEVENT') {
                block = [line];
                reachesForward = false;
                lastDay = null;
            } else {
                kept.push(line);
            }
            continue;
        }

        block.push(line);
        const name = (PROPERTY_NAME.exec(line) || [])[1];
        const upper = name ? name.toUpperCase() : '';
        if (upper === 'RRULE' || upper === 'RDATE') {
            reachesForward = true;
        } else if (upper === 'RECURRENCE-ID') {
            if (/;RANGE=THISANDFUTURE/i.test(line)) reachesForward = true;
        } else if (upper === 'DTSTART' || upper === 'DTEND') {
            const day = lineDayNumber(line);
            if (day === null) reachesForward = true;
            else if (lastDay === null || day > lastDay) lastDay = day;
        } else if (line === 'END:VEVENT') {
            if (reachesForward || lastDay === null || lastDay >= keepFromDay) {
                kept.push(...block);
            }
            block = null;
        }
    }
    if (block) kept.push(...block);
    return kept.join('\r\n');
}

// What dropPastEvents keeps is up to the feed's author: events still to come
// and series are never dropped. That part is parsed and held per process, so
// it keeps the 5 MB limit the whole feed had before downloads of 50 MB were
// accepted (#685). Parsed, 5 MB is about 100 MB of memory; 50 MB is about 1 GB.
const MAX_CURRENT_MEGABYTES = 5;
const MAX_CURRENT_BYTES = MAX_CURRENT_MEGABYTES * 1024 * 1024;

// The events a view can still show, parsed. Refuses a feed whose current and
// repeating events alone are too large to hold.
function readCurrentEvents(text, keepFromDay) {
    const current = dropPastEvents(text, keepFromDay);
    if (Buffer.byteLength(current, 'utf8') > MAX_CURRENT_BYTES) {
        throw new FeedFetchError(
            `The calendar has more than ${MAX_CURRENT_MEGABYTES} MB of current and repeating events`
        );
    }
    return parseCalendar(current);
}

function parseCalendar(text) {
    const root = new ICAL.Component(ICAL.parse(text));

    // Feeds from Outlook and others use their own zone names, defined inline.
    for (const vtimezone of root.getAllSubcomponents('vtimezone')) {
        const zone = new ICAL.Timezone(vtimezone);
        if (zone.tzid && !ICAL.TimezoneService.has(zone.tzid)) {
            ICAL.TimezoneService.register(zone);
        }
    }

    const masters = new Map();
    const exceptions = [];
    for (const vevent of root.getAllSubcomponents('vevent')) {
        // Exceptions are matched to their series by UID below. Without this
        // option each event would scan every other one and keep a copy of
        // every exception in the feed, whichever series it belongs to.
        const event = new ICAL.Event(vevent, { exceptions: [] });
        if (!event.uid) continue;
        if (event.isRecurrenceException()) {
            exceptions.push(event);
        } else {
            masters.set(event.uid, event);
        }
    }
    for (const exception of exceptions) {
        const master = masters.get(exception.uid);
        if (master) {
            master.relateException(exception);
        } else {
            masters.set(
                `${exception.uid}#${exception.recurrenceId}`,
                exception
            );
        }
    }

    return [...masters.values()];
}

// Turns an ICAL.Time into an absolute instant. IANA zone names go through
// moment-timezone; floating times are read in the user's own zone.
function toMoment(time, tzid, userTimezone) {
    const parts = [
        time.year,
        time.month - 1,
        time.day,
        time.hour,
        time.minute,
        time.second,
    ];
    if (time.zone === ICAL.Timezone.utcTimezone) {
        return moment.utc(parts);
    }
    if (tzid && moment.tz.zone(tzid)) {
        return moment.tz(parts, tzid);
    }
    if (time.zone && time.zone !== ICAL.Timezone.localTimezone) {
        return moment.utc(time.toUnixTime() * 1000);
    }
    return moment.tz(parts, userTimezone);
}

function dateOnly(time) {
    return `${time.year}-${String(time.month).padStart(2, '0')}-${String(
        time.day
    ).padStart(2, '0')}`;
}

function isCancelled(event) {
    const status = event.component.getFirstPropertyValue('status');
    return typeof status === 'string' && status.toUpperCase() === 'CANCELLED';
}

const WEB_LINK = /https?:\/\/[^\s<>"]+/i;
// Meeting services first, so a Meet or Zoom link wins over the first link in
// a long invitation text. The subdomains are bounded (a DNS label is at most
// 63 characters) so a made-up host cannot make the match expensive.
const MEETING_LINK =
    /https?:\/\/(?:[\w-]{1,63}\.){0,10}(?:meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|meet\.jit\.si)\/[^\s<>"]*/i;
const TRAILING_PUNCTUATION = ".,;:!?'";
const OPENING_BRACKETS = { ')': '(', ']': '[' };
// Node 22 takes quadratic time to read a long non-ASCII host, so a link is
// measured before it is parsed. 253 is the longest DNS name. The authority
// must not be empty: URL skips extra slashes and reads the host after them.
const MAX_LINK_LENGTH = 2048;
const MAX_AUTHORITY_LENGTH = 253;
const AUTHORITY = /^https?:\/\/([^/\\?#]*)/i;

// How much of `link` is the address: trailing punctuation from the surrounding
// sentence is not part of it, and neither is a closing bracket that nothing in
// the link opened. Walked by hand, counting the brackets once: an end-anchored
// pattern takes quadratic time on a long run of punctuation.
function linkLength(link) {
    const counts = { '(': 0, ')': 0, '[': 0, ']': 0 };
    for (const char of link) {
        if (Object.hasOwn(counts, char)) counts[char]++;
    }
    let end = link.length;
    for (; end > 0; end--) {
        const char = link[end - 1];
        if (TRAILING_PUNCTUATION.includes(char)) continue;
        const opener = OPENING_BRACKETS[char];
        if (!opener || counts[char] <= counts[opener]) break;
        counts[char]--;
    }
    return end;
}

// The first http or https link in `value`, or null. Nothing else is ever
// returned: the browser puts this in an href and anyone who can send an
// invitation can write it.
function webLink(value) {
    if (typeof value !== 'string') return null;
    const found = value.match(WEB_LINK);
    if (!found) return null;
    const link = found[0].slice(0, linkLength(found[0]));
    if (link.length > MAX_LINK_LENGTH) return null;
    const authority = AUTHORITY.exec(link)?.[1];
    if (!authority || authority.length > MAX_AUTHORITY_LENGTH) return null;
    return URL.canParse(link) ? link : null;
}

// Descriptions are often HTML: a non-breaking space, angle bracket or quote
// ends a link, and `&` is written as an entity inside one. `&` is decoded last
// so that nothing is decoded twice.
function decodeEntities(text) {
    return text.replace(/&(?:nbsp|lt|gt|quot);/gi, ' ').replace(/&amp;/gi, '&');
}

// The link the event opens: its URL, the Google Meet link Google adds, or the
// first meeting link (or else any web link) in the location or description.
function findLink(component) {
    const direct =
        webLink(component.getFirstPropertyValue('url')) ||
        webLink(component.getFirstPropertyValue('x-google-conference'));
    if (direct) return direct;
    const texts = [
        component.getFirstPropertyValue('location'),
        component.getFirstPropertyValue('description'),
    ]
        .filter((text) => typeof text === 'string')
        .map(decodeEntities);
    for (const text of texts) {
        const meeting = webLink(text.match(MEETING_LINK)?.[0]);
        if (meeting) return meeting;
    }
    for (const text of texts) {
        const link = webLink(text);
        if (link) return link;
    }
    return null;
}

// A series asks once per date and the feed decides how long the text is, so
// each event's text is searched only once.
const eventLinks = new WeakMap();
function eventLink(event) {
    if (!eventLinks.has(event)) {
        eventLinks.set(event, findLink(event.component));
    }
    return eventLinks.get(event);
}

function isBusy(event) {
    const transp = event.component.getFirstPropertyValue('transp');
    return !(
        typeof transp === 'string' && transp.toUpperCase() === 'TRANSPARENT'
    );
}

// Minutes on the user's clock, not elapsed time: on a DST change day 16:00
// is 15 or 17 hours after midnight, but must still sit at 16:00.
function wallMinute(at, dayStart, dayEnd) {
    if (!at.isAfter(dayStart)) return 0;
    if (!at.isBefore(dayEnd)) return 24 * 60;
    const local = at.clone().tz(dayStart.tz());
    return local.hours() * 60 + local.minutes();
}

function dayBoundsBetween(startDate, endDate, userTimezone) {
    const bounds = [];
    const last = moment.tz(endDate, 'YYYY-MM-DD', userTimezone);
    for (
        const day = moment.tz(startDate, 'YYYY-MM-DD', userTimezone);
        !day.isAfter(last);
        day.add(1, 'day')
    ) {
        const date = day.format('YYYY-MM-DD');
        const dayStart = moment.tz(date, 'YYYY-MM-DD', userTimezone);
        const dayEnd = dayStart.clone().add(1, 'day');
        bounds.push({ date, dayStart, dayEnd });
    }
    return bounds;
}

// One entry per day of `dayBounds` that the occurrence touches.
function occurrencesByDay(event, start, end, dayBounds, userTimezone, tzid) {
    if (isCancelled(event)) return [];
    const results = [];

    if (start.isDate) {
        const first = dateOnly(start);
        const last = end ? dateOnly(end) : null;
        for (const { date } of dayBounds) {
            const overlaps =
                first <= date && (last ? date < last : date === first);
            if (!overlaps) continue;
            results.push({
                uid: event.uid,
                title: event.summary || '',
                link: eventLink(event),
                all_day: true,
                busy: false,
                start: first,
                end: last || first,
                start_minute: null,
                end_minute: null,
                date,
            });
        }
        return results;
    }

    const startAt = toMoment(start, tzid, userTimezone);
    const endAt = end
        ? toMoment(end, end.zone === start.zone ? tzid : null, userTimezone)
        : startAt.clone();
    const startMs = startAt.valueOf();
    const endMs = endAt.valueOf();

    for (const { date, dayStart, dayEnd } of dayBounds) {
        const dayStartMs = dayStart.valueOf();
        const touchesDay =
            startMs < dayEnd.valueOf() &&
            (endMs > dayStartMs ||
                (endMs === startMs && startMs >= dayStartMs));
        if (!touchesDay) continue;

        const clippedStart = moment.max(startAt, dayStart);
        const clippedEnd = moment.min(endAt, dayEnd);
        results.push({
            uid: event.uid,
            title: event.summary || '',
            link: eventLink(event),
            all_day: false,
            busy: isBusy(event),
            start: startAt.toISOString(),
            end: endAt.toISOString(),
            start_minute: wallMinute(clippedStart, dayStart, dayEnd),
            end_minute: wallMinute(clippedEnd, dayStart, dayEnd),
            date,
        });
    }
    return results;
}

// The calendar date printed on an ICAL.Time, as a day count. Comparing these
// needs no timezone work, which is what makes skipping old events cheap.
function dayNumber(year, month, day) {
    return Date.UTC(year, month - 1, day) / MS_PER_DAY;
}

function timeDayNumber(time) {
    return dayNumber(time.year, time.month, time.day);
}

// A moved instance can land in the window from anywhere in the series, and a
// RANGE=THISANDFUTURE exception shifts every later occurrence.
function hasExceptionInWindow(event, firstDay, lastDay) {
    if (event.rangeExceptions.length > 0) return true;
    return Object.values(event.exceptions).some(
        (exception) =>
            timeDayNumber(exception.endDate) >= firstDay &&
            timeDayNumber(exception.startDate) <= lastDay
    );
}

// The single RRULE of a series, or null when it also has RDATEs or several
// rules, whose dates cannot be reasoned about from one rule alone.
function singleRule(event) {
    if (event.component.hasProperty('rdate')) return null;
    const rules = event.component.getAllProperties('rrule');
    return rules.length === 1 ? rules[0].getFirstValue() : null;
}

function endedBefore(event, day) {
    const rule = singleRule(event);
    return Boolean(rule?.until) && timeDayNumber(rule.until) <= day;
}

// How many days apart a rule's cycles are, when every cycle looks the same.
// Months and years vary in length, and a COUNT has to be walked to be spent.
function fixedCycleDays(rule) {
    if (rule.count) return null;
    const parts = Object.keys(rule.parts);
    const interval = rule.interval || 1;
    if (rule.freq === 'DAILY' && parts.length === 0) return interval;
    if (
        rule.freq === 'WEEKLY' &&
        parts.every((part) => part === 'BYDAY') &&
        (rule.parts.BYDAY || []).every((byDay) => /^[A-Z]{2}$/.test(byDay))
    ) {
        return interval * 7;
    }
    return null;
}

// Where to start expanding a long-running series: a whole number of cycles
// after DTSTART, so the pattern stays aligned, and still before `day`.
function startNear(event, day) {
    const rule = singleRule(event);
    const cycleDays = rule && fixedCycleDays(rule);
    if (!cycleDays) return undefined;

    const cycles = Math.floor(
        (day - timeDayNumber(event.startDate)) / cycleDays
    );
    if (cycles <= 0) return undefined;

    const start = event.startDate.clone();
    start.adjust(cycles * cycleDays, 0, 0, 0);
    return start;
}

// Every event touching a day from `startDate` to `endDate` (YYYY-MM-DD) in
// the user's timezone, with recurring events expanded (RRULE, RDATE, EXDATE
// and moved instances). An event spanning several days appears once per day,
// each tagged with that `date`.
function eventsForRange(events, startDate, endDate, userTimezone) {
    const dayBounds = dayBoundsBetween(startDate, endDate, userTimezone);
    const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
    const [endYear, endMonth, endDay] = endDate.split('-').map(Number);
    const firstDay =
        dayNumber(startYear, startMonth, startDay) - WINDOW_PAD_DAYS;
    const lastDay = dayNumber(endYear, endMonth, endDay) + WINDOW_PAD_DAYS;
    const results = [];
    rangeSteps = 0;

    for (const event of events) {
        if (
            rangeSteps >= MAX_RANGE_STEPS ||
            results.length >= MAX_RANGE_OCCURRENCES
        ) {
            break;
        }

        const tzid = event.component
            .getFirstProperty('dtstart')
            ?.getParameter('tzid');

        if (!event.isRecurring()) {
            const { startDate: start, endDate: end } = event;
            if (
                timeDayNumber(end) < firstDay ||
                timeDayNumber(start) > lastDay
            ) {
                continue;
            }
            results.push(
                ...occurrencesByDay(
                    event,
                    start,
                    end,
                    dayBounds,
                    userTimezone,
                    tzid
                )
            );
            continue;
        }

        const lengthInDays =
            timeDayNumber(event.endDate) - timeDayNumber(event.startDate);
        const canSkipOld = !hasExceptionInWindow(event, firstDay, lastDay);
        const lastStartToSkip = firstDay - lengthInDays - 1;
        if (canSkipOld && endedBefore(event, lastStartToSkip)) continue;

        const iterator = event.iterator(
            canSkipOld ? startNear(event, lastStartToSkip) : undefined
        );
        let next;
        let count = 0;
        while (
            (next = iterator.next()) &&
            count++ < MAX_ITERATIONS &&
            rangeSteps++ < MAX_RANGE_STEPS &&
            results.length < MAX_RANGE_OCCURRENCES
        ) {
            const day = timeDayNumber(next);
            if (day > lastDay) break;
            if (canSkipOld && day <= lastStartToSkip) continue;

            const details = event.getOccurrenceDetails(next);
            results.push(
                ...occurrencesByDay(
                    details.item,
                    details.startDate,
                    details.endDate,
                    dayBounds,
                    userTimezone,
                    details.item === event
                        ? tzid
                        : details.item.component
                              .getFirstProperty('dtstart')
                              ?.getParameter('tzid')
                )
            );
        }
    }

    return results.sort((a, b) => {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        if (a.all_day !== b.all_day) return a.all_day ? -1 : 1;
        return (a.start_minute ?? 0) - (b.start_minute ?? 0);
    });
}

// Every event touching `date` (YYYY-MM-DD), in start order.
function eventsForDate(events, date, userTimezone) {
    return eventsForRange(events, date, date, userTimezone).map(
        ({ date: _date, ...occurrence }) => occurrence
    );
}

module.exports = {
    parseCalendar,
    dropPastEvents,
    readCurrentEvents,
    MAX_CURRENT_BYTES,
    dayNumber,
    eventsForDate,
    eventsForRange,
};
