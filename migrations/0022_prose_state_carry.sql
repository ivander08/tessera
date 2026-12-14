-- Backfill: carry the turn's state snapshot onto prose-repair rows.
--
-- Repairs were inserted without `state_json`, so a repaired version inherited the snapshot
-- from BEFORE its turn: the scene line under 2/2 read as the previous scene instead of
-- this one. A repair rewords the turn; it does not move the scene — the row should carry
-- the same snapshot as the version it corrected. New repairs copy it at write time (see
-- `addProseAlternative`); this fixes the rows written before that.
--
-- The original is the oldest snapshotted non-prose sibling: same position (same parent),
-- not itself a repair. Regenerates and hand-added swipes write no snapshot, so the only
-- row matching is the turn the repair corrected. A prose row with no such sibling (its
-- original is gone) keeps NULL and inherits forward exactly as before.
UPDATE messages
   SET state_json = (
     SELECT o.state_json
       FROM messages o
      WHERE o.chat_id = messages.chat_id
        AND o.parent_id IS messages.parent_id
        AND (o.source IS NULL OR o.source != 'prose')
        AND o.state_json IS NOT NULL
      ORDER BY o.seq
      LIMIT 1
   )
 WHERE messages.source = 'prose'
   AND messages.state_json IS NULL
   AND EXISTS (
     SELECT 1
       FROM messages o
      WHERE o.chat_id = messages.chat_id
        AND o.parent_id IS messages.parent_id
        AND (o.source IS NULL OR o.source != 'prose')
        AND o.state_json IS NOT NULL
   );
