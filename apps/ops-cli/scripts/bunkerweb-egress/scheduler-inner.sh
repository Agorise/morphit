#!/bin/bash
# Second half of scheduler-run.sh: runs inside the scheduler's network
# namespace, in a private mount namespace, so every mount below disappears
# with it.
#   scheduler-inner.sh <work-dir> <env-file> <max-seconds> [host:container ...]
# BWH_PY, BWH_MODE and BWH_DATA come from scheduler-run.sh.
set -u
W=$1
ENVF=$2
SECS=$3
shift 3
H=$(dirname "$(readlink -f "$0")")
mount --make-rprivate /
for d in /etc/bunkerweb /var/tmp/bunkerweb /var/run/bunkerweb /var/log/bunkerweb /var/www /etc/nginx /var/log/bwh /usr/share/bunkerweb /etc/letsencrypt; do
	mkdir -p "$W/fs$d"
	mount --bind "$W/fs$d" "$d"
done
# /data is the Compose volume; the image links its folders into it.
mount --bind "$BWH_DATA" /data
for d in cache lib www pro pro/plugins configs plugins; do mkdir -p "/data/$d"; done
for d in http stream server-http server-stream default-server-http default-server-stream modsec modsec-crs crs-plugins-before crs-plugins-after; do mkdir -p "/data/configs/$d"; done
mount --bind /data/cache /var/cache/bunkerweb
mount --bind /data/lib /var/lib/bunkerweb
mkdir -p /var/www/html && mount --bind /data/www /var/www/html
for d in pro configs plugins; do mkdir -p "/etc/bunkerweb/$d" && mount --bind "/data/$d" "/etc/bunkerweb/$d"; done
cp -a "$W/usb/." /usr/share/bunkerweb/
cp "$W/mmdb/"*.mmdb /var/tmp/bunkerweb/
# Compose-style file mounts (a missing target is created first, as Docker does).
for b in "$@"; do
	t="${b#*:}"
	[ -e "$t" ] || {
		mkdir -p "$(dirname "$t")"
		touch "$t"
	}
	mount --bind "${b%%:*}" "$t"
done
printf '127.0.0.1 localhost bunkerweb\n::1 localhost\n' >"$W/hosts"
mount --bind "$W/hosts" /etc/hosts
printf 'nameserver 10.200.0.1\n' >"$W/resolv"
mount --bind "$W/resolv" /etc/resolv.conf
# The audit hook, for the Python the scheduler runs with and every job it starts.
PYV=$("$BWH_PY" -c 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")')
SC=$("$BWH_PY" -c 'import sitecustomize; print(sitecustomize.__file__)' 2>/dev/null || echo "/etc/python$PYV/sitecustomize.py")
[ -e "$SC" ] || { mkdir -p "$(dirname "$SC")"; touch "$SC"; }
cp "$H/sitecustomize.py" "$W/sc.py"
mount --bind "$W/sc.py" "$SC"
mount --bind "$BWH_PY" /usr/bin/python3
: >/var/log/bwh/audit.log
chmod 666 /var/log/bwh/audit.log
ip link set lo up
FD=
if [ "$BWH_MODE" = docker ]; then
	python3 "$H/fake_docker.py" "$W/docker.sock" "$ENVF" &
	FD=$!
fi
python3 "$H/fake_api.py" /var/log/bwh/api.log &
FA=$!
sleep 1
# The scheduler container's environment: the env file, read as Compose reads
# an env_file (a value in matching single or double quotes loses them).
mapfile -d '' -t ENVV < <(python3 - "$ENVF" <<'PY'
import sys
for line in open(sys.argv[1]):
    line = line.rstrip("\n")
    if not line.strip() or line.lstrip().startswith("#") or "=" not in line:
        continue
    k, v = line.split("=", 1)
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
        v = v[1:-1]
    sys.stdout.write(f"{k.strip()}={v}\0")
PY
)
if [ "$BWH_MODE" = docker ]; then
	EXTRA=("DOCKER_HOST=unix://$W/docker.sock")
else
	EXTRA=("BUNKERWEB_INSTANCES=bunkerweb")
fi
# The image's entrypoint, as the container runs it: it checks /data, migrates
# the database when the image is newer than it (1.6) and starts main.py.
cd /usr/share/bunkerweb/scheduler || exit 1
setsid env -i PATH=/usr/share/bunkerweb/deps/python/bin:/usr/bin:/bin HOME=/tmp LOG_LEVEL=info \
	PYTHONPATH=/usr/share/bunkerweb/deps/python:/usr/share/bunkerweb/db \
	DATABASE_URI=sqlite:////var/lib/bunkerweb/db.sqlite3 "${EXTRA[@]}" \
	"${ENVV[@]}" bash ./entrypoint.sh >/var/log/bwh/scheduler.log 2>&1 &
SP=$!
# Done once the first generated config was pushed and the instance asked to
# reload: both versions then log "Executing job scheduler" and only wait for
# the next scheduled run (or a reload went wrong).
T=0
while [ $T -lt "$SECS" ] && kill -0 $SP 2>/dev/null; do
	if grep -qE 'Executing job scheduler|reload failed|failing over to last working' /var/log/bwh/scheduler.log; then
		break
	fi
	sleep 2
	T=$((T + 2))
done
sleep 3
kill -TERM -- -$SP 2>/dev/null
kill $FA ${FD:+$FD} 2>/dev/null
sleep 3
kill -9 -- -$SP 2>/dev/null
sleep 1
cp -a /var/log/bwh/. "$W/out/"
cp -a /etc/nginx "$W/out/nginx" 2>/dev/null
cp -a /etc/bunkerweb/configs "$W/out/configs" 2>/dev/null
ls /var/cache/bunkerweb/jobs >"$W/out/jobs-cache.txt" 2>/dev/null
exit 0
