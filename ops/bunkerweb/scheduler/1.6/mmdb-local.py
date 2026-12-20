#!/usr/bin/env python3
# Morphit: BunkerWeb 1.6's GeoIP databases, from the copies inside its own image.
#
# BunkerWeb 1.6's (1.6.19 and 1.6.20 alike) mmdb-country and mmdb-asn jobs ask
# db-ip.com every day (src/common/utils/mmdb.py, fetch_metadata) and download a
# new database from it. No setting turns them off, so Morphit's scheduler runs this job in their
# place (ops/bunkerweb/scheduler/1.6/jobs-plugin.json, mounted over the image's
# list of internal jobs). It runs BunkerWeb's own routine, update_runtime_mmdb,
# with its one network step replaced by "not available": the path BunkerWeb
# itself takes when db-ip.com cannot be reached. The database already in the
# job cache is kept; without one, the copy the image ships
# (/var/tmp/bunkerweb/*.mmdb) is put in the cache the instance reads
# (/var/cache/bunkerweb/jobs/*.mmdb). Nothing is fetched. Nothing on a Morphit
# instance uses them: there are no country or ASN rules (no instance turns
# visitors away by where they are).

from os import sep
from os.path import join
from pathlib import Path
from sys import exit as sys_exit, path as sys_path
from traceback import format_exc

for deps_path in [join(sep, "usr", "share", "bunkerweb", *paths) for paths in (("deps", "python"), ("utils",), ("db",))]:
    if deps_path not in sys_path:
        sys_path.append(deps_path)

from logger import getLogger  # type: ignore
from jobs import Job  # type: ignore
import mmdb  # type: ignore

LOGGER = getLogger("JOBS.MMDB-LOCAL")


def _not_downloaded(descriptor, logger=None):
    raise mmdb.MetadataError(f"Morphit does not download the {descriptor.display_name} database")


mmdb.fetch_metadata = _not_downloaded

status = 0
try:
    JOB = Job(LOGGER, __file__)
    for descriptor in (mmdb.COUNTRY, mmdb.ASN):
        bundled = Path(sep, "var", "tmp", "bunkerweb", descriptor.local_name)
        # 0 unchanged, 1 changed (the scheduler reloads), 2 failed
        status = max(status, mmdb.update_runtime_mmdb(descriptor, JOB, bundled, logger=LOGGER))
except Exception as e:
    status = 2
    LOGGER.debug(format_exc())
    LOGGER.error(f"Exception while running mmdb-local.py :\n{e}")

sys_exit(status)
