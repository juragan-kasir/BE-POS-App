const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
// A reservation without an end time holds its table this long.
const DEFAULT_MINUTES = 120

const dayStart = (date) => Date.parse(`${String(date).slice(0, 10)}T00:00:00Z`)

const minutesOf = (time) => {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(time || ''))
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null
  return Number(match[1]) * 60 + Number(match[2])
}

const shiftDate = (date, days) =>
  new Date(dayStart(date) + days * DAY_MS).toISOString().slice(0, 10)

// The reservation as {start, end} on one time line (store wall-clock time).
// An end at or before the start is on the next day (23:00-01:00). Null when
// the date or the start time cannot be read.
const reservationSpan = ({ reservationDate, startTime, endTime }) => {
  const day = dayStart(reservationDate)
  const from = minutesOf(startTime)
  if (Number.isNaN(day) || from === null) return null
  const until = minutesOf(endTime)
  const minutes =
    until === null ? DEFAULT_MINUTES : until > from ? until - from : until - from + 24 * 60
  const start = day + from * MINUTE_MS
  return { start, end: start + minutes * MINUTE_MS }
}

const spansOverlap = (a, b) => Boolean(a && b) && a.start < b.end && b.start < a.end

module.exports = { reservationSpan, shiftDate, spansOverlap }
