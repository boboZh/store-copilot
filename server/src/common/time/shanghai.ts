export function shanghaiTime(now: Date) {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 19) + '+08:00';
}
