-- Runs once, in the very first primary. The other region gets everything by replication.
CREATE TABLE orders (
  id uuid PRIMARY KEY,
  item text NOT NULL,
  region text NOT NULL,
  epoch int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
