/**
 * The app's days are the kit's: a moment's day on this device's own calendar, as YYYY-MM-DD, and local midnight of such a day.
 * localDay() throws the kit's DayError for a date that is not a time, so a caller with a stored or typed value looks first.
 */
export { dayStart, isDay, localDay } from "pwa-kit/day";
