/**
 * numbers as the app shows them: the same on every machine. the browser's own locale would write 2.66B as 266.4Cr
 * in India, or 2,7 Mrd. in Germany, next to text that's English.
 */
const COMPACT = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 })

/** a count, short: 950, 12.3K, 2.66B. */
export const compactCount = (n: number) => COMPACT.format(n)
