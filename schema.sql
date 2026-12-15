BEGIN;
CREATE TABLE IF NOT EXISTS events (
  id serial PRIMARY KEY,
  title text NOT NULL,
  starts_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS seats (
  id serial PRIMARY KEY,
  event_id int NOT NULL REFERENCES events,
  label text NOT NULL,
  price_cents int NOT NULL CHECK (price_cents > 0),
  hold_digest text,
  expires_at timestamptz,
  sold boolean NOT NULL DEFAULT false,
  UNIQUE(event_id,label),
  CHECK ((hold_digest IS NULL) = (expires_at IS NULL)),
  CHECK (NOT sold OR hold_digest IS NULL)
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seat_id int UNIQUE NOT NULL REFERENCES seats,
  request_key uuid UNIQUE NOT NULL,
  hold_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- A local payment simulator. The primary key permits one debit per order.
CREATE TABLE IF NOT EXISTS charges (
  order_id uuid PRIMARY KEY REFERENCES orders,
  amount_cents int NOT NULL CHECK (amount_cents > 0)
);

CREATE OR REPLACE FUNCTION checkout(sid int, digest_in text, req uuid)
RETURNS TABLE(order_id uuid, amount_cents int, replay boolean)
LANGUAGE plpgsql AS $$
DECLARE
  s seats%ROWTYPE;
  previous orders%ROWTYPE;
  new_id uuid;
BEGIN
  -- Serialize same-key requests even when they target different seats.
  PERFORM pg_advisory_xact_lock(hashtextextended(req::text,0));
  SELECT * INTO previous FROM orders WHERE request_key=req;
  IF FOUND THEN
    IF previous.seat_id=sid AND previous.hold_digest=digest_in THEN
      RETURN QUERY SELECT previous.id,c.amount_cents,true FROM charges c WHERE c.order_id=previous.id;
    END IF;
    RETURN;
  END IF;
  SELECT * INTO s FROM seats WHERE id=sid FOR UPDATE;
  IF NOT FOUND OR s.sold OR s.hold_digest IS DISTINCT FROM digest_in
     OR s.expires_at IS NULL OR s.expires_at <= clock_timestamp() THEN
    RETURN;
  END IF;
  UPDATE seats SET sold=true,hold_digest=NULL,expires_at=NULL WHERE id=sid;
  INSERT INTO orders(seat_id,request_key,hold_digest) VALUES(sid,req,digest_in) RETURNING id INTO new_id;
  INSERT INTO charges VALUES(new_id,s.price_cents);
  RETURN QUERY SELECT new_id,s.price_cents,false;
END $$;
COMMIT;
