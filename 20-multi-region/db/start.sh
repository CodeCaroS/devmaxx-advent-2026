#!/bin/sh
# Starts the Postgres of one region in the right role and keeps it in that role.
# The witness decides: the holder of the lease is the primary, the other region is a copy of it.
set -eu

witness() { PGCONNECT_TIMEOUT=2 psql -h witness -U app -d app -AtqF ' ' -c "$1" 2>/dev/null; }
ask_witness() { witness 'SELECT holder, filled FROM lease'; }
# For a witness from before this column existed.
until witness 'ALTER TABLE lease ADD COLUMN IF NOT EXISTS filled boolean NOT NULL DEFAULT false'; do
  echo "Waiting for the witness"
  sleep 1
done
until lease=$(ask_witness) && [ -n "$lease" ]; do
  echo "Waiting for the witness"
  sleep 1
done
holder=${lease% *}
filled=${lease#* }

if [ "$holder" = "$REGION" ]; then
  if [ ! -s "$PGDATA/PG_VERSION" ]; then
    # An empty disk may only become the primary on the very first start. Later it would wipe out the shop.
    [ "$filled" = f ] || { echo "Empty disk, but this region is in charge and has had data: restore it by hand"; sleep 5; exit 1; }
  fi
elif [ ! -f "$PGDATA/standby.signal" ]; then
  # Either new or a former primary. A former primary may have writes that never left this region, so it cannot
  # simply follow the new one. It starts again from a full copy. The old files stay until the next time.
  if [ -s "$PGDATA/PG_VERSION" ]; then
    rm -rf "$PGDATA.old"
    mv "$PGDATA" "$PGDATA.old"
  fi
  until pg_basebackup -h "db-$OTHER" -U app -D "$PGDATA.new" -R -X stream --checkpoint=fast; do
    rm -rf "$PGDATA.new"
    echo "Waiting for db-$OTHER"
    sleep 1
  done
  mv "$PGDATA.new" "$PGDATA"
fi

set -- postgres -c wal_keep_size=1GB -c wal_receiver_timeout=5s -c wal_sender_timeout=5s -c hot_standby_feedback=on

docker-entrypoint.sh "$@" &
server=$!
trap 'kill -INT $server; wait $server; exit 0' TERM INT

role() { psql -h 127.0.0.1 -U app -d app -Atc 'SELECT pg_is_in_recovery()' 2>/dev/null; }

# If the lease moves to the other region while this one still runs as a primary (it was cut off, not dead),
# stop. The restart then turns it into a copy.
while kill -0 $server 2>/dev/null; do
  sleep 1
  lease=$(ask_witness) && [ -n "$lease" ] || continue
  if [ "$lease" = "$REGION f" ]; then
    # From the first successful start on, an empty disk is a loss and no longer a beginning.
    if [ "$(role)" = f ]; then witness 'UPDATE lease SET filled = true' || true; fi
  elif [ "${lease% *}" != "$REGION" ] && [ "$(role)" = f ]; then
    echo "Region ${lease% *} is in charge now, starting again as its copy"
    kill -INT $server
    wait $server || true
    exit 1
  fi
done
wait $server
