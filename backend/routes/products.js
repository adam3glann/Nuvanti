import { Router } from "express";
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
  return products.map((row) => {
    const product = toPublicProduct(row);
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
    `SELECT ${columns} FROM products WHERE is_active = true AND ($1::text IS NULL OR category = $1) AND ($2::text IS NULL OR collection = $2) AND ($3::text IS NULL OR name ILIKE $3 ESCAPE E'\\\\' OR description ILIKE $3 ESCAPE E'\\\\') ORDER BY created_at DESC LIMIT $4 OFFSET $5`,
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
  const [{ rows }, { rows: stats }] = await Promise.all([
    query(`SELECT r.id::text, r.rating, r.comment, r.photos, r.created_at AS "createdAt", u.name AS "reviewerName"
      FROM product_reviews r JOIN users u ON u.id = r.user_id
      WHERE r.product_id = $1 ORDER BY r.created_at DESC LIMIT 100`, [productId]),
    query("SELECT count(*)::int AS count, coalesce(avg(rating), 0)::numeric(3,2) AS average FROM product_reviews WHERE product_id = $1", [productId]),
  ]);
  res.set("Cache-Control", "no-store").json({ reviews: rows, count: stats[0].count, average: Number(stats[0].average) });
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
  if (comment.length < 1 || comment.length > 3000)
    return res.status(400).json({ error: "Write a comment up to 3,000 characters." });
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
