#!/bin/sh
# Start the record service as the unprivileged `node` user.
#
# The host receiver runs the container with `--user 1000:1000` and no
# capabilities after handing the data directory to that user, so this only
# execs. A container started as root (an older receiver, or `docker run`
# without `--user`) first hands DATA_DIR to `node` (earlier releases wrote it
# as root), then drops to `node` before starting.
set -eu
if [ "$(id -u)" = 0 ]; then
  data="${DATA_DIR:-/data}"
  mkdir -p "$data"
  find "$data" -xdev ! -user node -exec chown -h node:node {} +
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi
exec "$@"
