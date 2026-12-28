SELECT m.data, CASE WHEN json_extract(m.data,'$.kind')='ask' THEN
  (SELECT json_patch(json_object('answerId',a.id,'answeredAt',json_extract(a.data,'$.createdAt'),
    'answeredBy',json_extract(a.data,'$.from')),
    CASE WHEN z.id!=a.id THEN json_object('latestAnswerId',z.id,'latestAnsweredAt',json_extract(z.data,'$.createdAt'),
      'latestAnsweredBy',json_extract(z.data,'$.from')) ELSE '{}' END)
    FROM messages a JOIN messages z ON z.rowid=(SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(m.data,'$.from')
    WHERE r.project=m.project AND json_extract(r.data,'$.parentId')=+m.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(m.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid DESC LIMIT 1)
    WHERE a.rowid=(SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(m.data,'$.from')
    WHERE r.project=m.project AND json_extract(r.data,'$.parentId')=+m.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(m.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid ASC LIMIT 1))
  END AS answer,
  (SELECT f.fetchedAt FROM session_fetches f
    WHERE f.project=m.project AND f.id=m.id AND f.target=json_extract(m.data,'$.to')
  ) AS sessionFetchedAt,
  (SELECT json_object(
    'total',count(*),
    'queued',count(*) FILTER (WHERE state='queued'),
    'blocked',count(*) FILTER (WHERE state='queued' AND EXISTS (
      SELECT 1 FROM deliveries root
        WHERE root.project=d.project AND root.id=json_extract(m.data,'$.parentId')
          AND root.target=d.target AND root.state='cancelled')),
    'delivered',count(*) FILTER (WHERE state='delivered'),
    'read',count(*) FILTER (WHERE state='read'),
    'cancelled',count(*) FILTER (WHERE state='cancelled'))
    FROM deliveries d WHERE d.project=m.project AND d.id=m.id
  ) AS stats
FROM messages m WHERE project=?
