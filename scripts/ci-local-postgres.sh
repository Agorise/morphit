#!/bin/sh
# CI only (v1.24.12): a PostgreSQL 16 of this job's own, inside the job's
# container, reachable as `postgres:5432` like the service sidecar it replaces.
#
# Why not a service sidecar: the runner puts every job of every workflow on one
# shared Docker network (`forgejo-runners`) and names each service container by
# its service key alone, so the integration job and the three smoke shards each
# started a database called `postgres` on the same network. With four
# databases answering to one name, each connection reached any of them: one
# job's schema vanished under another's tests ("relation … does not exist"),
# role settings changed mid-test. The v1.24.12 shards were the first jobs to run
# side by side, so the first sharded push failed in all three.
#
# So each job runs its own server here, and `postgres` names it in this
# container's /etc/hosts (read before DNS), which is checked before anything
# uses it. The PostgreSQL Global Development Group's repository carries the
# current 16.x (the restore needs psql's `\restrict`, 16.10+); its signing key
# is trusted only by its checked fingerprint. The cluster is UTF-8 with the
# C.UTF-8 locale, as the local battery's.
#
# Run as root (the container executor's user) before the tests; prints one ✓
# line, or names what failed and exits non-zero.
set -eu

apt_update() {
	for i in 1 2 3; do
		apt-get update -qq && return 0
		echo "apt-get update attempt $i failed; retrying in 5s..."
		sleep 5
	done
	return 1
}

apt_update
apt-get install -y --no-install-recommends ca-certificates curl gnupg
install -d /usr/share/postgresql-common/pgdg
curl -fsSL --retry 3 https://www.postgresql.org/media/keys/ACCC4CF8.asc \
	-o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
fpr=$(gpg --show-keys --with-colons /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc | awk -F: '$1=="fpr"{print $10; exit}')
if [ "$fpr" != "B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8" ]; then
	echo "PGDG signing key fingerprint is '$fpr', not the expected one; refusing to trust it" >&2
	exit 1
fi
. /etc/os-release
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" \
	>/etc/apt/sources.list.d/pgdg.list
apt_update
apt-get install -y --no-install-recommends postgresql-16 postgresql-client-16

# This job's own cluster, UTF-8 / C.UTF-8 (the package may have made one in
# the container's default locale; it holds nothing yet).
if pg_lsclusters -h | grep -q '^16 \+main '; then
	pg_dropcluster --stop 16 main
fi
pg_createcluster --locale C.UTF-8 --encoding UTF8 --port 5432 16 main
pg_ctlcluster 16 main start
i=0
until pg_isready -q -h 127.0.0.1 -p 5432; do
	i=$((i + 1))
	if [ "$i" -ge 30 ]; then
		echo "this job's Postgres did not start" >&2
		pg_lsclusters >&2 || true
		tail -n 30 /var/log/postgresql/postgresql-16-main.log >&2 || true
		exit 1
	fi
	sleep 1
done

# The role and database the service sidecar made (its POSTGRES_USER is a
# superuser; the role tests ALTER ROLE).
su postgres -s /bin/sh -c "psql -X -q -p 5432 -v ON_ERROR_STOP=1 -c \"CREATE ROLE morphit_test LOGIN SUPERUSER PASSWORD 'test'\""
su postgres -s /bin/sh -c "createdb -p 5432 -O morphit_test morphit_test"

# `postgres` is this job's own server, never another job's on the shared network.
grep -q '^127\.0\.0\.1[[:space:]]\{1,\}postgres$' /etc/hosts || echo '127.0.0.1 postgres' >>/etc/hosts
resolved=$(getent ahostsv4 postgres | awk 'NR==1{print $1}')
if [ "$resolved" != "127.0.0.1" ]; then
	echo "the name postgres resolves to '$resolved', not this job's own server" >&2
	exit 1
fi
PGPASSWORD=test psql -X -q -h postgres -p 5432 -U morphit_test -d morphit_test -v ON_ERROR_STOP=1 \
	-c 'SELECT 1' >/dev/null
echo "✓ this job's own PostgreSQL $(su postgres -s /bin/sh -c "psql -X -p 5432 -Atc 'show server_version'") at postgres:5432 (127.0.0.1), UTF-8 / C.UTF-8"
