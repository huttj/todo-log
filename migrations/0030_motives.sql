-- Motives: why each todo/project is on the list.
--   motives_json = [{kind, weight}] — kind in obligation|consequence|goal|joy|
--     upkeep|should (validated in code: no CHECK, see 0003), weight 1..3.
--   urgency = 0..3 at the entity level (0 whenever … 3 now).
--   why = the reasoning in the user's own words.
-- projects.priority is superseded by why (column kept; nothing reads it after 0030).
ALTER TABLE todos ADD COLUMN motives_json TEXT;
ALTER TABLE todos ADD COLUMN urgency INTEGER;
ALTER TABLE todos ADD COLUMN why TEXT;
ALTER TABLE projects ADD COLUMN motives_json TEXT;
ALTER TABLE projects ADD COLUMN urgency INTEGER;
ALTER TABLE projects ADD COLUMN why TEXT;
UPDATE projects SET why = priority WHERE why IS NULL AND priority IS NOT NULL;
