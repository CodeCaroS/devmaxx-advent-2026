CREATE TABLE lease (
  only_one boolean PRIMARY KEY DEFAULT true CHECK (only_one),
  holder text NOT NULL,
  -- Counts the changes of power.
  epoch int NOT NULL,
  until timestamptz NOT NULL,
  -- Planned handover: this region shall take over.
  wanted text
);
-- One minute for the first start, before the other region may take over.
INSERT INTO lease (holder, epoch, until) VALUES ('eu', 1, now() + interval '60 seconds');
