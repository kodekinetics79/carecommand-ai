-- A zero rating was previously indistinguishable from a missing/default value
-- and therefore could be ranked as an urgent competitor signal. Preserve the
-- distinction explicitly: values outside the valid 1–5 range become NULL;
-- future records may omit the rating without acquiring a synthetic default.
ALTER TABLE "Competitor"
  ALTER COLUMN "googleRating" DROP DEFAULT,
  ALTER COLUMN "googleRating" DROP NOT NULL;

UPDATE "Competitor"
SET "googleRating" = NULL
WHERE "googleRating" IS NOT NULL
  AND ("googleRating" < 1 OR "googleRating" > 5);

ALTER TABLE "Competitor"
  ADD CONSTRAINT "Competitor_googleRating_valid"
  CHECK ("googleRating" IS NULL OR "googleRating" BETWEEN 1 AND 5);
