WITH routes AS MATERIALIZED (
  SELECT json_extract(r.value,'$[0]') AS endpoint,json_extract(r.value,'$[1]') AS channel
  FROM json_each(?) r)
SELECT q.*, json_extract(m.data,'$.acceptedBy') AS acceptedBy FROM receipt_queue q
JOIN messages m ON m.project=q.project AND m.id=q.id
JOIN routes recipient ON q.target=recipient.endpoint AND q.space=recipient.channel
JOIN routes sender ON q.source=sender.endpoint AND q.space=sender.channel
WHERE q.project=? AND (nextAt<=? OR nextAt>?) ORDER BY nextAt,q.rowid LIMIT ?
