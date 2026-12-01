ALTER TABLE product_reviews
  ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN guest_order_id BIGINT REFERENCES orders(id) ON DELETE CASCADE,
  ADD CONSTRAINT product_reviews_single_owner_check
    CHECK ((user_id IS NULL) <> (guest_order_id IS NULL));

CREATE UNIQUE INDEX product_reviews_guest_order_unique_idx
  ON product_reviews (product_id, guest_order_id)
  WHERE guest_order_id IS NOT NULL;
