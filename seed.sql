WITH show AS (
  INSERT INTO events(title, starts_at) VALUES ('Midnight Sessions',now()+interval '30 days') RETURNING id
)
INSERT INTO seats(event_id,label,price_cents)
SELECT show.id, 'A'||n, 2500 FROM show CROSS JOIN generate_series(1,50) n;
