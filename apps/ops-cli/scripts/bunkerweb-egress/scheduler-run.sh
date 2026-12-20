#!/bin/bash
# Run a REAL BunkerWeb scheduler (1.5.10 or 1.6.x: its main.py, every job it
# schedules, its config saver and nginx config generator) once, with a given
# env file and bind mounts, and record every network attempt it makes.
# Used by bunkerweb-no-phone-home-smoke.ts and bunkerweb16-migration-smoke.ts.
# Needs root, ip, nft, unshare and the Python the scheduler is run with.
#
#   scheduler-run.sh <usr-share-bunkerweb> <mmdb-dir> <env-file> <out-dir> <max-seconds> [host:container ...]
#
# Environment:
#   BWH_PY     the Python to run the scheduler with (default /usr/bin/python3.12)
#   BWH_MODE   docker    — 1.5.x: the scheduler finds its instance through a
#                          fake Docker API (fake_docker.py);
#              instances — 1.6.x: BUNKERWEB_INSTANCES=bunkerweb (default docker)
#   BWH_STATE  a folder kept across runs as the scheduler's /data (its database
#              in lib/, its cache, custom configs and Pro plugins), as the
#              Compose volume is: run 1.5.10 then 1.6.x on the same folder and
#              the second run is an upgrade. Default: a fresh empty one.
#
# <usr-share-bunkerweb>  the scheduler image's /usr/share/bunkerweb, rebuilt
#                        from the BunkerWeb source (src/scheduler/Dockerfile).
# <mmdb-dir>             the GeoIP files the image ships (src/bw/misc).
# host:container         files mounted over the image's, as Compose does.
#
# How attempts are seen: exactly as run.sh (a sink namespace that records and
# refuses every destination, and a Python audit hook that names each host).
# <out-dir> gets: scheduler.log, audit.log, sink.json, api.log, nginx/ (the
# generated config), configs/ and jobs-cache.txt.
set -u
USB=$1
MMDB=$2
ENVF=$(readlink -f "$3")
OUT=$4
SECS=$5
shift 5
export BWH_PY="${BWH_PY:-/usr/bin/python3.12}"
export BWH_MODE="${BWH_MODE:-docker}"
H=$(dirname "$(readlink -f "$0")")
W=$(mktemp -d /tmp/bwh-XXXXXX)
mkdir -p "$W/out" "$W/mmdb"
if [ -n "${BWH_STATE:-}" ]; then
	mkdir -p "$BWH_STATE"
	export BWH_DATA=$(readlink -f "$BWH_STATE")
else
	mkdir -p "$W/data"
	export BWH_DATA="$W/data"
fi
cp -a "$USB" "$W/usb"
# As the scheduler image sets them (src/scheduler/Dockerfile).
find "$W/usb/core" -path '*/jobs/*' -type f -exec chmod 750 {} +
chmod 750 "$W/usb/scheduler/main.py" "$W/usb/gen/"*.py
cp "$MMDB"/*.mmdb "$W/mmdb/"
for d in /etc/bunkerweb /var/tmp/bunkerweb /var/run/bunkerweb /var/log/bunkerweb /var/cache/bunkerweb /var/lib/bunkerweb /data /var/www /var/log/bwh /usr/share/bunkerweb /etc/letsencrypt /etc/nginx; do
	[ -e "$d" ] || mkdir -p "$d"
done
N=bwh$$
S=bws$$
ip netns add $N
ip netns add $S
ip link add vh$$ type veth peer name vs$$
ip link set vh$$ netns $N
ip link set vs$$ netns $S
ip -n $N addr add 10.200.0.2/24 dev vh$$
ip -n $N link set vh$$ up
ip -n $N link set lo up
ip -n $N route add default via 10.200.0.1
ip -n $S addr add 10.200.0.1/24 dev vs$$
ip -n $S link set vs$$ up
ip -n $S link set lo up
ip -n $S route add local 0.0.0.0/0 dev lo table local
ip netns exec $S nft -f - <<NFT
table inet sink {
	set seen {
		type ipv4_addr . inet_proto . inet_service
		flags dynamic
		size 65535
	}
	chain pre {
		type filter hook prerouting priority -300; policy accept;
		iifname "vs$$" meta l4proto { tcp, udp } add @seen { ip daddr . meta l4proto . th dport }
	}
	chain in {
		type filter hook input priority 0; policy accept;
		iifname "vs$$" meta l4proto tcp reject with tcp reset
		iifname "vs$$" meta l4proto udp reject
	}
}
NFT
ip netns exec $N unshare -m --propagation private bash "$H/scheduler-inner.sh" "$W" "$ENVF" "$SECS" "$@"
ip netns exec $S nft -j list set inet sink seen >"$W/out/sink.json" 2>/dev/null
ip netns del $N
ip netns del $S
rm -rf "$OUT"
mkdir -p "$OUT"
cp -a "$W/out/." "$OUT/"
rm -rf "$W"
