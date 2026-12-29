WITH routes AS MATERIALIZED (
  SELECT json_extract(r.value,'$[0]') AS endpoint,
         json_extract(r.value,'$[1]') AS space,
         json_extract(r.value,'$[2]') AS member
  FROM json_each(?) r
)
SELECT d.id,d.target,m.data,coalesce(t.attempts,0) AS attempts,coalesce(t.nextAttemptAt,0) AS due
FROM deliveries d JOIN messages m USING(project,id)
LEFT JOIN delivery_meta t USING(project,id,target)
LEFT JOIN deliveries parent ON parent.project=d.project AND parent.target=d.target
  AND parent.id=json_extract(m.data,'$.parentId')
JOIN routes peer ON d.target=peer.endpoint AND peer.space=json_extract(m.data,'$.spaceId')
  AND peer.member IS NOT NULL
JOIN routes sender ON sender.endpoint=json_extract(m.data,'$.from') AND sender.space=peer.space
  AND sender.member IS NULL
WHERE d.project=? AND d.state='queued'
  AND (parent.state IS NULL OR parent.state IN ('delivered','read'))
  AND (json_extract(m.data,'$.parentId') IS NULL OR (m.rowid,d.target) IN (
    SELECT min(reply.rowid), q.target
    FROM deliveries q INDEXED BY by_state JOIN messages reply USING(project,id)
    WHERE q.project=? AND q.state='queued' AND json_extract(reply.data,'$.parentId') IS NOT NULL
    GROUP BY q.target, json_extract(reply.data,'$.parentId'),
      CASE WHEN json_extract(reply.data,'$.to')='*' THEN json_extract(reply.data,'$.from') END
  ))
  AND (json_extract(t.binding,'$.memberId') IS NULL OR peer.member=json_extract(t.binding,'$.memberId'))
  AND (coalesce(t.nextAttemptAt,0)<=? OR t.nextAttemptAt>?)
ORDER BY CASE WHEN t.nextAttemptAt=-1 THEN 0 ELSE 1 END,
  coalesce(nullif(t.lastAttemptAt,0),t.updatedAt,0),d.rowid LIMIT ?
