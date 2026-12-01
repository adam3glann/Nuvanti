ALTER TABLE product_reviews
  DROP CONSTRAINT product_reviews_single_owner_check,
  ADD CONSTRAINT product_reviews_single_owner_check
    CHECK (user_id IS NULL OR guest_order_id IS NULL);
