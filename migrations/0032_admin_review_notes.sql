ALTER TABLE cases ADD COLUMN review_note TEXT
  CHECK (review_note IS NULL OR length(review_note) BETWEEN 1 AND 500);
