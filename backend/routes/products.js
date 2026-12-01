import { Router } from "express";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { query } from "../lib/db.js";
import { toPublicProduct } from "../lib/catalog.js";
import { requireAuth, requireRole, requireVerifiedEmail } from "../lib/auth.js";
import { uploadReviewPhoto } from "../lib/reviewImages.js";
const router = Router();
const reviewPhotoLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 12,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Photo upload limit reached. Please try again later." },
});
const reviewSubmissionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Review submission limit reached. Please try again later." },
});
const reviewVoteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Review vote limit reached. Please try again later." },
});
const reviewVoterCookieName = process.env.NODE_ENV === "production"
  ? "__Host-nuvanti_review_voter"
  : "nuvanti_review_voter";
function reviewVoterHash(req, res) {
  let token = req.cookies?.[reviewVoterCookieName];
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
    token = randomBytes(32).toString("base64url");
    res.cookie(reviewVoterCookieName, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 365 * 24 * 60 * 60 * 1000,
    });
  }
  const secret = process.env.JWT_SECRET || process.env.MFA_ENCRYPTION_KEY || "nuvanti-development-review-votes";
  return createHmac("sha256", secret).update(token).digest("hex");
}
const listQuery = z.object({
  category: z.string().max(80).optional(),
  collection: z.string().max(80).optional(),
  search: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
const columns =
  "id, slug, name, description, price_cents, category, collection, images, colors, sizes, inventory, is_active, metadata";
async function attachBundleComponents(products) {
  const componentIds = [
    ...new Set(
      products.flatMap((product) =>
        product.metadata?.bundle
          ? [
              Number(product.metadata.bundle.crewneckProductId),
              Number(product.metadata.bundle.sweatpantsProductId),
            ]
          : [],
      ),
    ),
  ].filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!componentIds.length) return products.map(toPublicProduct);

  const { rows } = await query(
    `SELECT ${columns} FROM products WHERE id = ANY($1::bigint[]) AND is_active = true`,
    [componentIds],
  );
  const componentMap = new Map(
    rows.map((row) => [String(row.id), toPublicProduct(row)]),
  );
  const addReviewSummary = (row) => ({
    ...toPublicProduct(row),
    reviewCount: Number(row.reviewCount) || 0,
    reviewAverage: Number(row.reviewAverage) || 0,
  });
  return products.map((row) => {
    const product = addReviewSummary(row);
    if (!product.bundle) return product;
    return {
      ...product,
      bundle: {
        ...product.bundle,
        crewneck: componentMap.get(
          String(product.bundle.crewneckProductId),
        ) || null,
        sweatpants: componentMap.get(
          String(product.bundle.sweatpantsProductId),
        ) || null,
      },
    };
  });
}
router.get("/", async (req, res) => {
  const { category, collection, search, limit, offset } = listQuery.parse(
    req.query,
  );
  const escapedSearch = search?.replace(
    /[\\%_]/g,
    (character) => `\\${character}`,
  );
  const { rows } = await query(
    `SELECT ${columns},
        coalesce(review_summary.review_count, 0)::int AS "reviewCount",
        coalesce(review_summary.review_average, 0)::numeric(3,2) AS "reviewAverage"
     FROM products p
     LEFT JOIN LATERAL (
       SELECT count(*) AS review_count, avg(r.rating) AS review_average
       FROM product_reviews r WHERE r.product_id = p.id AND r.is_hidden = false
     ) review_summary ON true
     WHERE p.is_active = true AND ($1::text IS NULL OR p.category = $1) AND ($2::text IS NULL OR p.collection = $2) AND ($3::text IS NULL OR p.name ILIKE $3 ESCAPE E'\\\\' OR p.description ILIKE $3 ESCAPE E'\\\\') ORDER BY p.created_at DESC LIMIT $4 OFFSET $5`,
    [
      category || null,
      collection || null,
      escapedSearch ? `%${escapedSearch}%` : null,
      limit,
      offset,
    ],
  );
  res
    .set("Cache-Control", "no-store")
    .json(await attachBundleComponents(rows));
});
router.get("/:slug", async (req, res) => {
  const { rows } = await query(
    `SELECT ${columns} FROM products WHERE slug = $1 AND is_active = true`,
    [req.params.slug],
  );
  if (!rows[0])
    return res
      .set("Cache-Control", "no-store")
      .status(404)
      .json({ error: "Product not found." });
  res
    .set("Cache-Control", "no-store")
    .json((await attachBundleComponents(rows))[0]);
});

router.get("/:slug/reviews", async (req, res) => {
  const { rows: productRows } = await query(
    "SELECT id FROM products WHERE slug = $1 AND is_active = true",
    [req.params.slug],
  );
  if (!productRows[0]) return res.status(404).json({ error: "Product not found." });
  const productId = productRows[0].id;
  const voterHash = reviewVoterHash(req, res);
  const [{ rows }, { rows: stats }] = await Promise.all([
    query(`SELECT r.id::text, r.rating, r.comment, r.photos, r.created_at AS "createdAt",
        r.admin_reply AS "storeReply", r.admin_reply_at AS "storeReplyAt",
        CASE WHEN r.guest_order_id IS NOT NULL THEN 'Anonymous' ELSE u.name END AS "reviewerName",
        (SELECT count(*)::int FROM product_review_votes v WHERE v.review_id = r.id AND v.vote = 1) AS likes,
        (SELECT count(*)::int FROM product_review_votes v WHERE v.review_id = r.id AND v.vote = -1) AS dislikes,
        mine.vote AS "myVote"
      FROM product_reviews r LEFT JOIN users u ON u.id = r.user_id
      LEFT JOIN product_review_votes mine ON mine.review_id = r.id AND mine.voter_hash = $2
      WHERE r.product_id = $1 AND r.is_hidden = false
      ORDER BY r.created_at DESC LIMIT 100`, [productId, voterHash]),
    query("SELECT count(*)::int AS count, coalesce(avg(rating), 0)::numeric(3,2) AS average FROM product_reviews WHERE product_id = $1 AND is_hidden = false", [productId]),
  ]);
  res.set("Cache-Control", "no-store").json({ reviews: rows, count: stats[0].count, average: Number(stats[0].average) });
});

router.post("/:slug/reviews/:reviewId([0-9]+)/vote", reviewVoteLimiter, async (req, res) => {
  const reviewId = Number(req.params.reviewId);
  if (!Number.isSafeInteger(reviewId) || reviewId < 1)
    return res.status(400).json({ error: "Invalid review." });
  const choice = req.body?.vote;
  if (![-1, 0, 1, "like", "dislike", "none"].includes(choice))
    return res.status(400).json({ error: "Choose like or dislike." });
  const { rows: reviewRows } = await query(
    `SELECT r.id FROM product_reviews r JOIN products p ON p.id = r.product_id
      WHERE r.id = $1 AND p.slug = $2 AND p.is_active = true AND r.is_hidden = false`,
    [reviewId, req.params.slug],
  );
  if (!reviewRows[0]) return res.status(404).json({ error: "Review not found." });
  const vote = choice === "like" ? 1 : choice === "dislike" ? -1 : choice === "none" ? 0 : choice;
  const voterHash = reviewVoterHash(req, res);
  if (vote === 0) {
    await query("DELETE FROM product_review_votes WHERE review_id = $1 AND voter_hash = $2", [reviewId, voterHash]);
  } else {
    await query(
      `INSERT INTO product_review_votes (review_id, voter_hash, vote) VALUES ($1, $2, $3)
       ON CONFLICT (review_id, voter_hash) DO UPDATE SET vote = EXCLUDED.vote, created_at = NOW()`,
      [reviewId, voterHash, vote],
    );
  }
  const { rows } = await query(
    `SELECT count(*) FILTER (WHERE vote = 1)::int AS likes,
        count(*) FILTER (WHERE vote = -1)::int AS dislikes
      FROM product_review_votes WHERE review_id = $1`,
    [reviewId],
  );
  res.set("Cache-Control", "no-store").json({ likes: rows[0].likes, dislikes: rows[0].dislikes, myVote: vote || null });
});

async function verifiedGuestOrder(slug, orderId, token) {
  const normalizedId = Number(orderId);
  if (!Number.isSafeInteger(normalizedId) || normalizedId < 1 || typeof token !== "string" || token.length < 32 || token.length > 128)
    return null;
  const { rows } = await query(
    `SELECT o.id, o.user_id AS "userId", o.status, o.payment_status AS "paymentStatus",
        o.tracking_token AS "trackingToken", p.id AS "productId"
      FROM orders o JOIN order_items i ON i.order_id = o.id
      JOIN products p ON p.id = i.product_id
      WHERE o.id = $1 AND p.slug = $2 AND p.is_active = true LIMIT 1`,
    [normalizedId, slug],
  );
  const order = rows[0];
  if (!order || order.userId !== null || order.status !== "fulfilled" || order.paymentStatus === "refunded") return null;
  const supplied = Buffer.from(token);
  const stored = Buffer.from(order.trackingToken || "");
  if (stored.length !== supplied.length || !stored.length) return null;
  if (!timingSafeEqual(stored, supplied)) return null;
  return { id: Number(order.id), productId: Number(order.productId) };
}

router.get("/:slug/reviews/guest/mine", async (req, res) => {
  const order = await verifiedGuestOrder(
    req.params.slug,
    req.get("X-Review-Order"),
    req.get("X-Review-Token"),
  );
  if (!order) return res.set("Cache-Control", "no-store").json({ isVerifiedBuyer: false });
  const { rows } = await query(
    `SELECT id::text, rating, comment, photos FROM product_reviews
      WHERE product_id = $1 AND guest_order_id = $2`,
    [order.productId, order.id],
  );
  res.set("Cache-Control", "no-store").json({ isVerifiedBuyer: true, ...(rows[0] || {}) });
});

router.post("/:slug/reviews/guest/photos", reviewPhotoLimiter, async (req, res, next) => {
  const order = await verifiedGuestOrder(
    req.params.slug,
    req.get("X-Review-Order"),
    req.get("X-Review-Token"),
  );
  if (!order) return res.status(403).json({ error: "Use the secure tracking link for a fulfilled guest order of this product." });
  req.reviewGuestOrder = order;
  return next();
}, uploadReviewPhoto, (req, res) => res.status(201).json(req.reviewPhoto));

router.post("/:slug/reviews/guest", reviewSubmissionLimiter, async (req, res) => {
  const rating = Number(req.body?.rating);
  const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
  const photos = Array.isArray(req.body?.photos) ? req.body.photos : [];
  if (!Number.isInteger(rating) || rating < 1 || rating > 5)
    return res.status(400).json({ error: "Choose a rating from 1 to 5 stars." });
  if (comment.length > 3000)
    return res.status(400).json({ error: "Keep your comment under 3,000 characters." });
  const reviewPhotoUrl = /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/(?:v\d+\/)?nuvanti\/reviews\/[a-z0-9_-][^?#]*$/i;
  if (photos.length > 4 || photos.some((url) => typeof url !== "string" || url.length > 2048 || !reviewPhotoUrl.test(url)))
    return res.status(400).json({ error: "Add up to 4 uploaded review photos." });
  const order = await verifiedGuestOrder(req.params.slug, req.body?.orderId, req.body?.token);
  if (!order) return res.status(403).json({ error: "Use the secure tracking link for a fulfilled guest order of this product." });
  const { rows } = await query(
    `INSERT INTO product_reviews (product_id, user_id, guest_order_id, rating, comment, photos)
      VALUES ($1, NULL, $2, $3, $4, $5::jsonb)
      ON CONFLICT (product_id, guest_order_id) WHERE guest_order_id IS NOT NULL
      DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment,
        photos = EXCLUDED.photos, updated_at = NOW()
      RETURNING id::text, rating, comment, photos, created_at AS "createdAt"`,
    [order.productId, order.id, rating, comment, JSON.stringify(photos)],
  );
  res.status(201).json({ ...rows[0], reviewerName: "Anonymous" });
});

router.get("/:slug/reviews/mine", requireAuth, requireRole("customer"), async (req, res) => {
  const { rows } = await query(
      `SELECT EXISTS (
        SELECT 1 FROM products purchased_product
        JOIN order_items i ON i.product_id = purchased_product.id
        JOIN orders o ON o.id = i.order_id
        WHERE purchased_product.id = p.id AND o.user_id = $2
          AND o.status = 'fulfilled' AND o.payment_status <> 'refunded'
      ) AS "isVerifiedBuyer", r.id::text, r.rating, r.comment, r.photos
      FROM products p LEFT JOIN product_reviews r ON r.product_id = p.id AND r.user_id = $2
      WHERE p.slug = $1 AND p.is_active = true LIMIT 1`,
    [req.params.slug, req.user.sub],
  );
  res.set("Cache-Control", "no-store").json(rows[0] || { isVerifiedBuyer: false });
});

router.post("/:slug/reviews/photos", requireAuth, requireRole("customer"), requireVerifiedEmail, reviewPhotoLimiter, async (req, res, next) => {
  const { rows } = await query(
    `SELECT p.id FROM products p WHERE p.slug = $1 AND p.is_active = true
      AND EXISTS (SELECT 1 FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.user_id = $2 AND o.status = 'fulfilled' AND o.payment_status <> 'refunded' AND i.product_id = p.id)`,
    [req.params.slug, req.user.sub],
  );
  if (!rows[0]) return res.status(403).json({ error: "Only customers with a fulfilled order for this product can post a review photo." });
  return next();
}, uploadReviewPhoto, (req, res) => res.status(201).json(req.reviewPhoto));

router.post("/:slug/reviews", requireAuth, requireRole("customer"), requireVerifiedEmail, reviewSubmissionLimiter, async (req, res) => {
  const rating = Number(req.body?.rating);
  const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
  const photos = Array.isArray(req.body?.photos) ? req.body.photos : [];
  if (!Number.isInteger(rating) || rating < 1 || rating > 5)
    return res.status(400).json({ error: "Choose a rating from 1 to 5 stars." });
  if (comment.length > 3000)
    return res.status(400).json({ error: "Keep your comment under 3,000 characters." });
  const reviewPhotoUrl = /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/(?:v\d+\/)?nuvanti\/reviews\/[a-z0-9_-][^?#]*$/i;
  if (photos.length > 4 || photos.some((url) => typeof url !== "string" || url.length > 2048 || !reviewPhotoUrl.test(url)))
    return res.status(400).json({ error: "Add up to 4 uploaded review photos." });
  const { rows } = await query(
    `SELECT p.id FROM products p WHERE p.slug = $1 AND p.is_active = true
      AND EXISTS (SELECT 1 FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.user_id = $2 AND o.status = 'fulfilled' AND o.payment_status <> 'refunded' AND i.product_id = p.id)`,
    [req.params.slug, req.user.sub],
  );
  if (!rows[0]) return res.status(403).json({ error: "Only customers with a fulfilled order for this product can review it." });
  const saved = await query(
    `INSERT INTO product_reviews (product_id, user_id, rating, comment, photos)
      VALUES ($1, $2, $3, $4, $5::jsonb)
      ON CONFLICT (product_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, photos = EXCLUDED.photos, updated_at = NOW()
      RETURNING id::text, rating, comment, photos, created_at AS "createdAt"`,
    [rows[0].id, req.user.sub, rating, comment, JSON.stringify(photos)],
  );
  const { rows: userRows } = await query("SELECT name FROM users WHERE id = $1", [req.user.sub]);
  res.status(201).json({ ...saved.rows[0], reviewerName: userRows[0]?.name || req.user.email.split("@")[0] });
});

export default router;
