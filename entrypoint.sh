#!/bin/sh
set -eu
# Keep generated config and SQLite files private. Bun handles first-run setup.
umask 077
exec "$@"
