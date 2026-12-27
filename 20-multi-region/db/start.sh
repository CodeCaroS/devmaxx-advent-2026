#!/bin/sh
# Starts the Postgres of one region in the right role and keeps it in that role.
# The witness decides: the holder of the lease is the primary, the other region is a copy of it.
set -eu

ask_witness() { PGCONNECT_TIMEOUT=2 psql -h witness -U app -d app -AtF ' ' -c 'SELECT holder, epoch FROM lease' 2>/dev/null; }
until lease=$(ask_witness) && [ -n "$lease" ]; do
  echo "Waiting for the witness"
  sleep 1
done
holder=${lease% *}
epoch=${lease#* }

if [ "$holder" = "$REGION" ]; then
  if [ ! -s "$PGDATA/PG_VERSION" ]; then
    # An empty disk may only become the primary on the very first start. Later it would wipe out the shop.
    [ "$epoch" = 1 ] || { echo "Empty disk, but this region is in charge since epoch $epoch: restore it by hand"; sleep 5; exit 1; }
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

# If the lease moves to the other region while this one still runs as a primary (it was cut off, not dead),
# stop. The restart then turns it into a copy.
while kill -0 $server 2>/dev/null; do
  sleep 1
  if lease=$(ask_witness) && [ -n "$lease" ] && [ "${lease% *}" != "$REGION" ] &&
    [ "$(psql -h 127.0.0.1 -U app -d app -Atc 'SELECT pg_is_in_recovery()' 2>/dev/null)" = f ]; then
    echo "Region ${lease% *} is in charge now, starting again as its copy"
    kill -INT $server
    wait $server || true
    exit 1
  fi
done
wait $server
