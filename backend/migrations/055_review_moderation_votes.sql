ALTER TABLE product_reviews
  ADD COLUMN admin_reply TEXT,
  ADD COLUMN admin_reply_at TIMESTAMPTZ,
  ADD COLUMN is_hidden BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT product_reviews_admin_reply_length_check
    CHECK (admin_reply IS NULL OR char_length(admin_reply) <= 3000);

CREATE TABLE product_review_votes (
  review_id BIGINT NOT NULL REFERENCES product_reviews(id) ON DELETE CASCADE,
  voter_hash CHAR(64) NOT NULL CHECK (voter_hash ~ '^[a-f0-9]{64}$'),
  vote SMALLINT NOT NULL CHECK (vote IN (-1, 1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (review_id, voter_hash)
);
CREATE INDEX product_review_votes_review_vote_idx
  ON product_review_votes (review_id, vote);
