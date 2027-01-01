-- @linkQuestionRead
INSERT OR REPLACE INTO read_questions(read_id,project,actor,at,question)
SELECT r.rowid,r.project,r.actor,r.at,m.id
FROM tool_reads r JOIN messages m ON m.project=r.project
JOIN deliveries d ON d.project=m.project AND d.id=m.id AND d.target=r.actor
JOIN projects p ON p.id=r.project JOIN json_each(p.data,'$.agents') a
WHERE r.rowid=? AND m.id=? AND r.message IS NULL AND r.source IN ('library-team','library-local')
  AND json_extract(a.value,'$.id')=r.actor AND NOT coalesce(json_extract(a.value,'$.paused'),0)
  AND json_extract(m.data,'$.spaceId') IN (SELECT value FROM json_each(a.value,'$.spaceIds'))
  AND json_extract(m.data,'$.kind')='ask' AND json_extract(m.data,'$.to')=r.actor
  AND json_extract(m.data,'$.status') IS NOT 'cancelled' AND d.state IN ('delivered','read')
  AND NOT EXISTS (SELECT 1 FROM messages z WHERE z.project=r.project
     AND json_extract(z.data,'$.parentId')=m.id AND json_extract(z.data,'$.from')=r.actor
     AND json_extract(z.data,'$.kind')='reply' AND json_extract(z.data,'$.status') IS NOT 'cancelled')

-- @activityReads
SELECT path,version,message,space,at FROM tool_reads WHERE project=? AND actor=? AND
     ((message IS NULL AND source=?) OR (message IS NOT NULL AND space IN (SELECT value FROM json_each(?))))
     ORDER BY at DESC,rowid DESC LIMIT 100

-- @activitySent
SELECT data FROM messages WHERE project=? AND json_extract(data,'$.from')=? AND
      json_extract(data,'$.spaceId') IN (SELECT value FROM json_each(?))
      ORDER BY rowid DESC LIMIT 100

-- @exchanges
AND m.rowid < COALESCE((SELECT rowid FROM messages WHERE project=? AND id=?),?)
       AND json_extract(m.data,'$.spaceId') IN (SELECT value FROM json_each(?))
       AND json_extract(m.data,'$.kind') IN ('ask','decision')
       AND (json_extract(m.data,'$.from')=? OR json_extract(m.data,'$.to')=?)
       AND (?='' OR (instr(fold_case(json_extract(m.data,'$.body')),?)>0 OR instr(fold_case(json_extract(m.data,'$.attachment.name')),?)>0) OR
         EXISTS (SELECT 1 FROM messages z WHERE z.rowid=(SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(m.data,'$.from')
    WHERE r.project=m.project AND json_extract(r.data,'$.parentId')=+m.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(m.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid DESC LIMIT 1)
           AND (instr(fold_case(json_extract(z.data,'$.body')),?)>0 OR instr(fold_case(json_extract(z.data,'$.attachment.name')),?)>0)))
       AND CASE ?
         WHEN 'all' THEN 1
         WHEN 'sent' THEN json_extract(m.data,'$.from')=? AND json_extract(m.data,'$.kind')='ask'
         WHEN 'received' THEN json_extract(m.data,'$.to')=? AND json_extract(m.data,'$.kind')='ask'
         WHEN 'decision' THEN json_extract(m.data,'$.kind')='decision'
         WHEN 'mine' THEN
           COALESCE(json_extract(m.data,'$.ownerHelp'),json_extract(m.data,'$.acceptedBy'),json_extract(m.data,'$.to'))=?
           AND (CASE json_extract(m.data,'$.kind')
             WHEN 'decision' THEN json_extract(m.data,'$.status')='pending'
             ELSE json_extract(m.data,'$.status') IS NOT 'cancelled'
               AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.project=m.project AND d.id=m.id AND d.state='cancelled')
               AND (SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(m.data,'$.from')
    WHERE r.project=m.project AND json_extract(r.data,'$.parentId')=+m.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(m.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid ASC LIMIT 1) IS NULL END)
       END
       ORDER BY m.rowid DESC LIMIT ?

-- @answerPreviews
AND m.rowid IN (
        SELECT rowid FROM messages WHERE project=? AND id IN (SELECT value FROM json_each(?))
        UNION ALL SELECT (SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(q.data,'$.from')
    WHERE r.project=q.project AND json_extract(r.data,'$.parentId')=+q.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(q.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid ASC LIMIT 1) FROM messages q
        WHERE q.project=? AND q.id IN (SELECT value FROM json_each(?)))

-- @answered
AND m.rowid IN (
      WITH actors AS MATERIALIZED (SELECT value FROM json_each(?)),
      answered AS MATERIALIZED (
        SELECT q.rowid AS seq, (SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(q.data,'$.from')
    WHERE r.project=q.project AND json_extract(r.data,'$.parentId')=+q.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(q.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid DESC LIMIT 1) AS reply FROM messages q
        WHERE q.project=? AND json_extract(q.data,'$.kind')='ask'
          AND (json_extract(q.data,'$.to') IN actors OR json_extract(q.data,'$.from') IN actors)
      )
      SELECT seq FROM answered WHERE reply IS NOT NULL ORDER BY reply DESC LIMIT 1000
    ) ORDER BY m.rowid

-- @answerBodies
SELECT id, json_extract(data,'$.body') AS body,
        json_extract(data,'$.attachment.name') AS fileName FROM messages
      WHERE project=? AND id IN (SELECT value FROM json_each(?))

-- @search
AND (instr(fold_case(json_extract(m.data,'$.body')),?)>0 OR instr(fold_case(json_extract(m.data,'$.attachment.name')),?)>0)
      ORDER BY rowid DESC LIMIT 81

-- @laterReplies
SELECT m.id AS hit,r.id,json_extract(r.data,'$.from') AS "from",
          substr(json_extract(r.data,'$.body'),1,180) AS excerpt
        FROM messages m JOIN messages r ON r.rowid=(
          SELECT n.rowid FROM messages n INDEXED BY message_thread WHERE n.project=m.project
            AND json_extract(n.data,'$.parentId')=coalesce(json_extract(m.data,'$.parentId'),+m.id)
            AND json_extract(n.data,'$.spaceId')=json_extract(m.data,'$.spaceId')
            AND json_extract(n.data,'$.kind')='reply' AND json_extract(n.data,'$.status') IS NOT 'cancelled'
            AND n.rowid>m.rowid ORDER BY n.rowid DESC LIMIT 1)
        WHERE m.project=? AND m.id IN (SELECT value FROM json_each(?))

-- @openItems
AND m.rowid IN (
      WITH incoming AS (
        SELECT a.rowid AS seq FROM messages a
        WHERE a.project=? AND json_extract(a.data,'$.kind')='ask'
          AND json_extract(a.data,'$.to') IN (SELECT value FROM json_each(?))
          AND json_extract(a.data,'$.status') IS NOT 'cancelled'
          AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.project=a.project AND d.id=a.id AND d.state='cancelled')
          AND (SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(a.data,'$.from')
    WHERE r.project=a.project AND json_extract(r.data,'$.parentId')=+a.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(a.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid ASC LIMIT 1) IS NULL
        ORDER BY a.rowid DESC LIMIT 1000), outgoing AS (
        SELECT a.rowid AS seq FROM messages a
        WHERE a.project=? AND json_extract(a.data,'$.kind')='ask'
          AND json_extract(a.data,'$.from') IN (SELECT value FROM json_each(?))
          AND json_extract(a.data,'$.status') IS NOT 'cancelled'
          AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.project=a.project AND d.id=a.id AND d.state='cancelled')
          AND (SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(a.data,'$.from')
    WHERE r.project=a.project AND json_extract(r.data,'$.parentId')=+a.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(a.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid ASC LIMIT 1) IS NULL
        ORDER BY a.rowid DESC LIMIT 1000), decisions AS (
        SELECT rowid AS seq FROM messages WHERE project=? AND json_extract(data,'$.kind')='decision'
          AND json_extract(data,'$.to')=? AND json_extract(data,'$.status')='pending'
        ORDER BY rowid DESC LIMIT 1000
      ), queued AS (
        SELECT DISTINCT q.rowid AS seq FROM deliveries d JOIN messages q USING(project,id)
        WHERE d.project=? AND d.state='queued' AND json_extract(q.data,'$.from') IN (SELECT value FROM json_each(?))
        ORDER BY q.rowid DESC LIMIT 1000
      )
      SELECT seq FROM incoming UNION SELECT seq FROM outgoing UNION SELECT seq FROM decisions UNION SELECT seq FROM queued
    ) ORDER BY m.rowid

-- @spaceCounts
SELECT json_extract(data,'$.spaceId') AS space,count(*) AS n
      FROM messages WHERE project=? GROUP BY json_extract(data,'$.spaceId')

-- @unread
WITH cursors AS (
      SELECT json_extract(value,'$[0]') AS space,json_extract(value,'$[1]') AS last FROM json_each(?)
    )
    SELECT c.space,count(*) AS n FROM cursors c
    LEFT JOIN messages seen ON seen.project=? AND seen.id=c.last AND json_extract(seen.data,'$.spaceId')=c.space
    JOIN messages m ON m.project=? AND json_extract(m.data,'$.spaceId')=c.space
      AND m.rowid>coalesce(seen.rowid,0)
    WHERE json_extract(m.data,'$.from')!=? GROUP BY c.space

-- @inboxCount
SELECT count(*) AS n FROM deliveries JOIN messages USING(project,id)
      WHERE project=? AND target=? AND state='delivered'
      AND (? IS NULL OR json_extract(data,'$.spaceId') IN (SELECT value FROM json_each(?)))

-- @sessionInbox
SELECT data,state,CASE WHEN json_extract(messages.data,'$.kind')='ask' THEN
  (SELECT json_patch(json_object('answerId',a.id,'answeredAt',json_extract(a.data,'$.createdAt'),
    'answeredBy',json_extract(a.data,'$.from')),
    CASE WHEN z.id!=a.id THEN json_object('latestAnswerId',z.id,'latestAnsweredAt',json_extract(z.data,'$.createdAt'),
      'latestAnsweredBy',json_extract(z.data,'$.from')) ELSE '{}' END)
    FROM messages a JOIN messages z ON z.rowid=(SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(messages.data,'$.from')
    WHERE r.project=messages.project AND json_extract(r.data,'$.parentId')=+messages.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(messages.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid DESC LIMIT 1)
    WHERE a.rowid=(SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(messages.data,'$.from')
    WHERE r.project=messages.project AND json_extract(r.data,'$.parentId')=+messages.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(messages.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid ASC LIMIT 1))
  END AS answer FROM deliveries JOIN messages USING(project,id)
      WHERE project=? AND target=? AND (state='delivered' OR (state='read' AND ?))
        AND messages.rowid>? AND messages.rowid<?
        AND (? IS NULL OR json_extract(data,'$.spaceId') IN (SELECT value FROM json_each(?)))
      ORDER BY messages.rowid LIMIT ?

-- @sessionReply
SELECT r.data FROM messages q JOIN messages r ON r.rowid=(SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(q.data,'$.from')
    WHERE r.project=q.project AND json_extract(r.data,'$.parentId')=+q.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(q.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid DESC LIMIT 1)
WHERE q.project=? AND json_extract(q.data,'$.from')=? AND q.id=?
