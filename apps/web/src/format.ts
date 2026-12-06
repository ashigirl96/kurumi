const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

const units: readonly [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
]

export const relativeTime = (ms: number, now: number) => {
  const diff = ms - now
  const [unit, size] = units.find(([, s]) => Math.abs(diff) >= s) ?? units[3]!
  return relative.format(Math.round(diff / size), unit)
}

export const absoluteTime = (ms: number) => new Date(ms).toLocaleString('en')
