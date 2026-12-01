ALTER TABLE product_reviews
  DROP CONSTRAINT product_reviews_comment_check,
  ADD CONSTRAINT product_reviews_comment_length_check
    CHECK (char_length(comment) <= 3000);
