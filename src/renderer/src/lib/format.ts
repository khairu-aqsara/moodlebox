const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Dates read "12 Nov 2026" whatever the system locale, so day and month can't be swapped.
export function formatDate(year: number, monthIndex: number, day: number): string {
  return `${day} ${MONTHS[monthIndex]} ${year}`
}

/** A saved time as "12 Nov 2026, 09:05", in the user's own time zone. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso)
  const time = [date.getHours(), date.getMinutes()].map((n) => String(n).padStart(2, '0'))
  return `${formatDate(date.getFullYear(), date.getMonth(), date.getDate())}, ${time.join(':')}`
}

export function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`
}
