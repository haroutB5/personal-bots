/**
 * The script the stats server runs, sent over ssh stdin (see serverStats.ts).
 * A compile-time constant: nothing from a request, a client or the environment
 * is ever put into it.
 *
 * Read-only on the server. Once it counts the cores and finds the CPU package
 * temperature file; per reading it reads the first line of /proc/stat, four
 * fields of /proc/meminfo, `df` of `/`, /proc/uptime, /proc/loadavg and that
 * temperature, and writes one line to stdout:
 *
 *   hbs2 <user> <nice> <system> <idle> <iowait> <irq> <softirq> <steal>
 *        <MemTotal kB> <MemAvailable kB> <SwapTotal kB> <SwapFree kB>
 *        <disk size bytes> <disk available bytes> <uptime s>
 *        <load 1 min> <load 5 min> <load 15 min> <cores> <CPU temp m°C>
 *
 * (one line, single spaces; a part it could not read is `-`, the disk pair
 * `- -`). The laptop works out CPU use from two readings, so the first reading
 * comes at once, the second a second later, then one every 5 s.
 *
 * It writes nothing, installs nothing and kills nothing. It ends by itself
 * after `max` readings (25 lines, about 2 minutes), a failed write (the laptop
 * went away) ends it at once, and the remote command runs it under
 * `timeout 170`, so neither a dropped link nor a stalled read leaves it running.
 */
export const SERVER_STATS_SCRIPT = String.raw`n=0
max=25
c=$(nproc 2>/dev/null)
[ -n "$c" ] || c=-
tz=
for z in /sys/class/thermal/thermal_zone*; do
  [ -r "$z/type" ] || continue
  read -r ty < "$z/type"
  if [ "$ty" = x86_pkg_temp ]; then tz=$z/temp; break; fi
done
while :; do
  read -r _c u ni sy id io irq si st _r < /proc/stat
  m=$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^SwapTotal:/{s=$2} /^SwapFree:/{f=$2} END{print t+0, a+0, s+0, f+0}' /proc/meminfo)
  d=$(df -P -B1 / 2>/dev/null | awk 'NR==2{print $2+0, $4+0}')
  [ -n "$d" ] || d='- -'
  up=
  read -r up _r < /proc/uptime
  [ -n "$up" ] || up=-
  l='- - -'
  read -r l1 l5 l15 _r < /proc/loadavg && l="$l1 $l5 $l15"
  t=
  [ -n "$tz" ] && [ -r "$tz" ] && read -r t < "$tz"
  [ -n "$t" ] || t=-
  printf 'hbs2 %s %s %s %s %s %s %s %s %s %s %s %s %s %s\n' "$u" "$ni" "$sy" "$id" "$io" "$irq" "$si" "$st" "$m" "$d" "$up" "$l" "$c" "$t" || exit 0
  n=$((n+1))
  [ "$n" -ge "$max" ] && exit 0
  if [ "$n" -eq 1 ]; then sleep 1; else sleep 5; fi
done
`;
