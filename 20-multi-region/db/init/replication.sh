# Lets the other region copy this database.
echo "host replication all all scram-sha-256" >> "$PGDATA/pg_hba.conf"
