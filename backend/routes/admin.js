import { Router } from "express";
import { z } from "zod";
import { paymobReady } from "../lib/paymob.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { query, transaction } from "../lib/db.js";
import {
  productPayload,
  toAdminProduct,
  toPublicProduct,
} from "../lib/catalog.js";
import { hasPermission, requirePermission } from "../lib/permissions.js";
import { logAudit } from "../lib/audit.js";
import {
  emailDeliveryStatus,
  sendAdminWelcome,
  sendTestEmail,
  sendOrderStatusUpdate,
} from "../lib/mail.js";
import { adminPublicOrigin, storePublicOrigin } from "../lib/publicOrigins.js";
import { restoreOrderInventory } from "../lib/orderLifecycle.js";
import { clearAdminNetworkBlocks } from "../lib/adminLoginSecurity.js";
import {
  restoreStoreBackup,
  validateStoreBackup,
} from "../lib/maintenanceBackup.js";
const router = Router();
const adminPresenceLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 180,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    error: "The live visitor count is refreshing too often. Retry shortly.",
  },
});
const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);
const MANAGEABLE_ROLES = ["staff", "manager", "admin", "super_admin"];
const STAFF_ROLES = ["staff", "manager", "admin", "super_admin"];
const SUPER_ADMIN_GUARD_LOCK = 724062;
const restoreBackupUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
});
function requireStoreMaintenanceRole(req, res, next) {
  if (!["admin", "super_admin"].includes(req.user?.role))
    return res
      .status(403)
      .json({ error: "Only an administrator can export store data." });
  next();
}
function requireSuperAdmin(req, res, next) {
  if (req.user?.role !== "super_admin")
    return res
      .status(403)
      .json({ error: "Only a super admin can restore or reset store data." });
  next();
}
const productImage = z
  .string()
  .trim()
  .max(1000)
  .refine((value) => {
    if (/^https:\/\//i.test(value)) {
      try {
        return new URL(value).protocol === "https:";
      } catch {
        return false;
      }
    }
    return (
      /^\/?assets\/[\w./-]+(?:\?[\w%=&.-]*)?$/.test(value) &&
      !value.includes("..")
    );
  }, "Use an HTTPS image URL or an image path under assets/.");
const productFields = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .max(160),
  name: z.string().min(2).max(160),
  description: z.string().max(5000).optional(),
  material: z.string().max(200).optional(),
  price: z.coerce.number().min(0).max(21474836.47).optional(),
  priceCents: z.coerce.number().int().min(0).max(2147483647).optional(),
  cost: z.number().min(0).max(21474836.47).nullable().optional(),
  category: z.string().min(1).max(80),
  collection: z.string().max(80).nullable().optional(),
  images: z.array(productImage).max(12).optional(),
  colors: z
    .array(
      z
        .string()
        .max(40)
        .refine(
          (value) => !value.includes("::"),
          "Color names cannot contain ::.",
        ),
    )
    .max(20)
    .optional(),
  colorImages: z
    .record(z.string().max(40), z.array(productImage).max(12))
    .optional(),
  colorSwatches: z
    .record(z.string().max(40), z.string().regex(/^#[0-9a-fA-F]{6}$/))
    .optional(),
  sizes: z
    .array(
      z
        .string()
        .max(20)
        .refine(
          (value) => !value.includes("::"),
          "Size names cannot contain ::.",
        ),
    )
    .max(20)
    .optional(),
  inventory: z
    .union([
      z.coerce.number().int().min(0),
      z.record(z.coerce.number().int().min(0)),
    ])
    .optional(),
  inventoryByVariant: z
    .record(z.string().max(100), z.coerce.number().int().min(0))
    .optional(),
  sizeGuide: z.string().max(2000).optional(),
  sizeGuideImage: z
    .string()
    .max(1000)
    .refine(
      (value) => !value || /^https:\/\//i.test(value),
      "Use an HTTPS image URL.",
    )
    .optional(),
  sizeGuideMeasurements: z
    .object({
      columns: z.array(z.string().max(40)).max(10).optional(),
      rows: z
        .array(
          z.object({
            size: z.string().max(20),
            values: z.array(z.string().max(40)).max(10),
          }),
        )
        .max(20)
        .optional(),
    })
    .optional(),
  infoSections: z.array(z.object({
    title: z.string().max(120),
    body: z.string().max(5000),
  })).max(20).optional(),
  status: z.enum(["active", "draft"]).optional(),
  isActive: z.boolean().optional(),
  badges: z.array(z.string().max(30)).optional(),
  featured: z.boolean().optional(),
  bestseller: z.boolean().optional(),
  newArrival: z.boolean().optional(),
  sku: z.string().max(100).optional(),
  compareAtPrice: z.coerce
    .number()
    .min(0)
    .max(21474836.47)
    .nullable()
    .optional(),
  bundle: z
    .object({
      crewneckProductId: z.coerce.number().int().positive(),
      sweatpantsProductId: z.coerce.number().int().positive(),
    })
    .nullable()
    .optional()
    .refine(
      (bundle) =>
        !bundle || bundle.crewneckProductId !== bundle.sweatpantsProductId,
      "Choose two different products for the set.",
    ),
  setCardStyle: z.enum(["none", "outline", "neon", "double", "gradient"]).optional(),
  setCardEffect: z.enum(["none", "fire", "ice", "aurora", "electric", "ember", "ocean", "prism", "gold"]).optional(),
  setCardAccent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  setCardIntensity: z.coerce.number().int().min(1).max(5).optional(),
});
const productInput = productFields.refine(
  (value) => value.price !== undefined || value.priceCents !== undefined,
  { message: "Price is required." },
);
const columns =
  "id, slug, name, description, price_cents, category, collection, images, colors, sizes, inventory, is_active, metadata";
async function validateBundleComponents(client, bundle, productId = null) {
  if (!bundle) return;
  const componentIds = [
    Number(bundle.crewneckProductId),
    Number(bundle.sweatpantsProductId),
  ];
  if (
    componentIds.some((id) => !Number.isSafeInteger(id) || id < 1) ||
    componentIds[0] === componentIds[1] ||
    componentIds.includes(Number(productId))
  ) {
    const error = new Error("Choose two different component products.");
    error.status = 400;
    throw error;
  }
  const { rows } = await client.query(
    `SELECT id, metadata, colors FROM products WHERE id = ANY($1::bigint[])`,
    [componentIds],
  );
  if (
    rows.length !== 2 ||
    rows.some((row) => row.metadata?.bundle)
  ) {
    const error = new Error(
      "Choose two existing, regular products for the set components.",
    );
    error.status = 400;
    throw error;
  }
  const crewneckColors = rows.find((row) => Number(row.id) === componentIds[0])?.colors || [];
  const sweatpantsColors = rows.find((row) => Number(row.id) === componentIds[1])?.colors || [];
  const normalizedSweatpantsColors = new Set((sweatpantsColors.length ? sweatpantsColors : ["Default"]).map((color) => String(color).trim().toLowerCase()));
  if (!(crewneckColors.length ? crewneckColors : ["Default"]).some((color) => normalizedSweatpantsColors.has(String(color).trim().toLowerCase()))) {
    const error = new Error("The crewneck and sweatpants must have at least one matching color.");
    error.status = 400;
    throw error;
  }
}
const categoryImage = z
  .string()
  .trim()
  .max(1000)
  .refine((value) => {
    if (/^https:\/\//i.test(value)) {
      try {
        return new URL(value).protocol === "https:";
      } catch {
        return false;
      }
    }
    return (
      /^\/?assets\/[\w./-]+(?:\?[\w%=&.-]*)?$/.test(value) &&
      !value.includes("..")
    );
  }, "Use an HTTPS image URL or an image path under assets.");
const menuStyles = [
  "link",
  "pill",
  "card",
  "outline",
  "soft",
  "glass",
  "gradient",
  "elevated",
  "glow",
  "cut",
  "underline",
  "double",
  "sticker",
  "gradient-outline",
  "neon",
  "dashed",
  "tag",
  "corner",
  "inset",
  "bevel",
  "bubble",
  "ribbon",
  "hollow",
  "gloss",
  "aurora",
  "frost",
  "chrome",
  "rainbow-edge",
  "satin",
  "ticket",
  "pixel",
  "mesh",
  "halo",
  "stamp",
  "arch",
  "notched",
  "pearl",
  "slime",
  "starlight",
  "ice-glass",
  "ice-border",
  "prism",
  "foil",
  "split",
  "frost-corner",
  "badge",
  "orbit",
  "paper",
];
const menuIcons = [
  "none",
  "sparkle",
  "star",
  "heart",
  "arrow",
  "leaf",
  "diamond",
  "bolt",
  "flower",
  "crown",
  "dot",
  "sun",
  "moon",
  "wave",
  "check",
  "smile",
  "plus",
  "ribbon",
  "flame",
  "music",
  "infinity",
  "clover",
  "flag",
  "snowflake",
  "ice-crystal",
  "comet",
  "planet",
  "butterfly",
  "lightning",
  "sparkles",
  "flower-star",
  "eye",
  "mountain",
  "sunrise",
  "cloud",
  "drop",
  "circular-arrow",
  "check-circle",
  "cross",
  "crown-small",
  "peace",
  "diamond-ring",
  "crescent",
  "snowman",
  "asterisk",
  "ice-cube",
  "icicle",
  "frost-star",
  "snowfall",
  "iceberg",
  "mittens",
  "mountain-snow",
  "evergreen",
  "north-star",
];
const menuAnimations = [
  "none",
  "ice",
  "ice-rain",
  "icicle-drop",
  "ice-drip",
  "snowfall",
  "snowstorm",
  "blizzard",
  "sleet",
  "snowflake-spin",
  "ice-crack",
  "frost",
  "glacier-glow",
  "polar-lights",
  "frozen",
  "aurora",
  "comet-trail",
  "confetti",
  "spark-rain",
  "pulse",
  "float",
  "glow",
  "bounce",
  "sweep",
  "shine",
  "tilt",
  "orbit",
  "twinkle",
  "wave",
  "pop",
  "wiggle",
  "heartbeat",
  "spin",
  "jelly",
  "ripple",
  "neon-flicker",
  "flame",
  "shimmer",
  "drift",
  "march",
  "breathe",
  "sparkle-burst",
  "swing",
  "flip",
  "magnet",
  "glitch",
  "rainbow",
];
const menuAppearanceVariant = z.object({
  style: z.enum(menuStyles),
  shape: z
    .enum([
      "design",
      "pill",
      "rounded",
      "square",
      "cut",
      "arch",
      "capsule",
      "organic",
    ])
    .optional(),
  fill: z.boolean().optional(),
  backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  backgroundEndColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .nullable(),
  gradientDirection: z
    .enum(["110deg", "135deg", "to bottom", "circle"])
    .optional(),
  textColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  icon: z.enum(menuIcons),
  iconPosition: z.enum(["left", "right", "top"]).optional(),
  animation: z.enum(menuAnimations),
});
const menuAppearance = z.object({
  menuShow: z.boolean().optional(),
  menuLabel: z.string().trim().max(80).nullable().optional(),
  menuStyle: z.enum(menuStyles).optional(),
  menuBackgroundColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .nullable()
    .optional(),
  menuBackgroundEndColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .nullable()
    .optional(),
  menuTextColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .nullable()
    .optional(),
  menuIcon: z.enum(menuIcons).optional(),
  menuAnimation: z.enum(menuAnimations).optional(),
  menuDesktopAppearance: menuAppearanceVariant.optional(),
  menuMobileAppearance: menuAppearanceVariant.optional(),
});
const categoryInput = z
  .object({
    name: z.string().trim().min(2).max(80),
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]+$/)
      .max(80),
    description: z.string().max(1000).optional(),
    imageUrl: categoryImage.nullable().optional(),
  })
  .extend(menuAppearance.shape);
const collectionInput = z
  .object({
    name: z.string().trim().min(2).max(80),
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]+$/)
      .max(80),
  })
  .extend(menuAppearance.shape);
const slideAsset = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine((value) => {
    if (/^https:\/\//i.test(value)) {
      try {
        return new URL(value).protocol === "https:";
      } catch {
        return false;
      }
    }
    return (
      /^\/?assets\/[\w./-]+(?:\?[\w%=&.-]*)?$/.test(value) &&
      !value.includes("..")
    );
  }, "Use an HTTPS image URL or an image path under assets/.");
const slideLink = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((value) => {
    if (/^https:\/\//i.test(value)) {
      try {
        return new URL(value).protocol === "https:";
      } catch {
        return false;
      }
    }
    return (
      /^(?!\/\/)[\w./?%&=+#-]+$/.test(value) &&
      !value.toLowerCase().startsWith("javascript:")
    );
  }, "Use an internal page link or an HTTPS URL.");
const slideColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const gradientPair = z.object({
  start: slideColor.default("#83a88a"),
  end: slideColor.default("#f5f2eb"),
});
const slideTextGradients = z
  .object({
    all: gradientPair
      .extend({ enabled: z.boolean().default(true) })
      .default({}),
    eyebrow: gradientPair
      .extend({
        mode: z.enum(["inherit", "gradient", "solid"]).default("inherit"),
      })
      .default({}),
    title: gradientPair
      .extend({
        mode: z.enum(["inherit", "gradient", "solid"]).default("inherit"),
      })
      .default({}),
    description: gradientPair
      .extend({
        mode: z.enum(["inherit", "gradient", "solid"]).default("inherit"),
      })
      .default({}),
    button: gradientPair
      .extend({
        mode: z.enum(["inherit", "gradient", "solid"]).default("inherit"),
      })
      .default({}),
  })
  .default({});
const slideFont = z.enum(["display", "body", "serif", "system"]);
const slideTextFonts = z
  .object({
    all: z
      .object({
        enabled: z.boolean().default(false),
        font: slideFont.default("display"),
      })
      .default({}),
    eyebrow: z.union([z.literal("inherit"), slideFont]).default("inherit"),
    title: z.union([z.literal("inherit"), slideFont]).default("inherit"),
    description: z.union([z.literal("inherit"), slideFont]).default("inherit"),
    button: z.union([z.literal("inherit"), slideFont]).default("inherit"),
  })
  .default({});
const homepageSlideInput = z
  .object({
    imageUrl: slideAsset,
    mobileImageUrl: slideAsset.nullable().default(null),
    eyebrow: z.string().trim().max(80).default(""),
    title: z.string().trim().min(3).max(160),
    description: z.string().trim().max(500).default(""),
    ctaLabel: z.string().trim().min(1).max(50),
    ctaHref: slideLink,
    secondaryLabel: z.string().trim().max(50).default(""),
    secondaryHref: z.string().trim().max(500).default(""),
    position: z.coerce.number().int().min(0).max(1000).default(0),
    durationSeconds: z.coerce.number().int().min(3).max(30).default(5),
    textColor: slideColor.default("#f5f2eb"),
    eyebrowColor: slideColor.nullable().default(null),
    titleColor: slideColor.nullable().default(null),
    descriptionColor: slideColor.nullable().default(null),
    buttonTextColor: slideColor.nullable().default(null),
    textGradients: slideTextGradients,
    textFonts: slideTextFonts,
    isActive: z.boolean().default(true),
  })
  .refine((slide) => !slide.secondaryLabel || slide.secondaryHref, {
    message: "Add a link for the secondary button.",
  });
const homepageSlideColumns =
  'id::text, image_url AS "imageUrl", mobile_image_url AS "mobileImageUrl", eyebrow, title, description, cta_label AS "ctaLabel", cta_href AS "ctaHref", secondary_label AS "secondaryLabel", secondary_href AS "secondaryHref", position, duration_seconds AS "durationSeconds", text_color AS "textColor", eyebrow_color AS "eyebrowColor", title_color AS "titleColor", description_color AS "descriptionColor", button_text_color AS "buttonTextColor", text_gradients AS "textGradients", text_fonts AS "textFonts", is_active AS "isActive"';
router.get(
  "/store-presence",
  adminPresenceLimiter,
  asyncRoute(async (req, res) => {
    const { rows } =
      await query(`SELECT count(DISTINCT visitor_id)::int AS "activeVisitors",
      COALESCE((SELECT total_views FROM storefront_metrics WHERE id = 1), 0)::text AS "totalViews"
    FROM storefront_presence WHERE last_seen_at >= NOW() - INTERVAL '12 seconds'`);
    res
      .set("Cache-Control", "no-store")
      .json(rows[0] || { activeVisitors: 0, totalViews: "0" });
  }),
);

// This backup intentionally omits password hashes, MFA secrets, sessions,
// reset/verification tokens, payment gateway references, IPs, and visitor IDs.
router.get(
  "/maintenance/backup",
  requireStoreMaintenanceRole,
  asyncRoute(async (req, res) => {
    const backup = await transaction(async (client) => {
      await client.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      const read = async (sql) => (await client.query(sql)).rows;
      const [
        customers,
        administrators,
        products,
        categories,
        collections,
        homepageSlides,
        storeSettings,
        discounts,
        orders,
        orderItems,
        productReviews,
        productReviewVotes,
        addresses,
        contactMessages,
        newsletterSubscribers,
        inventoryAdjustments,
        auditLogs,
        storefrontMetrics,
      ] = await Promise.all([
        read(
          `SELECT id::text, email, name, is_active AS "isActive", email_verified_at AS "emailVerifiedAt", created_at AS "createdAt" FROM users WHERE role = 'customer' ORDER BY id`,
        ),
        read(
          `SELECT id::text, email, name, role, is_active AS "isActive", created_at AS "createdAt" FROM users WHERE role <> 'customer' ORDER BY id`,
        ),
        read(
          `SELECT id::text, slug, name, description, price_cents AS "priceCents", category, collection, images, colors, sizes, inventory, is_active AS "isActive", metadata, created_at AS "createdAt", updated_at AS "updatedAt" FROM products ORDER BY id`,
        ),
        read(
          `SELECT id::text, slug, name, description, image_url AS "imageUrl", is_active AS "isActive", menu_position AS "menuPosition", menu_show AS "menuShow", menu_label AS "menuLabel", menu_style AS "menuStyle", menu_background_color AS "menuBackgroundColor", menu_background_end_color AS "menuBackgroundEndColor", menu_text_color AS "menuTextColor", menu_icon AS "menuIcon", menu_animation AS "menuAnimation", menu_desktop_appearance AS "menuDesktopAppearance", menu_mobile_appearance AS "menuMobileAppearance", created_at AS "createdAt" FROM categories ORDER BY id`,
        ),
        read(
          `SELECT id::text, slug, name, is_active AS "isActive", menu_position AS "menuPosition", menu_show AS "menuShow", menu_label AS "menuLabel", menu_style AS "menuStyle", menu_background_color AS "menuBackgroundColor", menu_background_end_color AS "menuBackgroundEndColor", menu_text_color AS "menuTextColor", menu_icon AS "menuIcon", menu_animation AS "menuAnimation", menu_desktop_appearance AS "menuDesktopAppearance", menu_mobile_appearance AS "menuMobileAppearance", created_at AS "createdAt" FROM collections ORDER BY id`,
        ),
        read(`SELECT * FROM homepage_slides ORDER BY position, id`),
        read(`SELECT * FROM store_settings ORDER BY id`),
        read(
          `SELECT id::text, code, type, value, min_subtotal_cents AS "minSubtotalCents", usage_limit AS "usageLimit", used_count AS "usedCount", is_active AS "isActive", expires_at AS "expiresAt", created_at AS "createdAt" FROM discounts ORDER BY id`,
        ),
        read(
          `SELECT id::text, user_id::text AS "userId", status, subtotal_cents AS "subtotalCents", shipping_cents AS "shippingCents", total_cents AS "totalCents", shipping_address AS "shippingAddress", created_at AS "createdAt", discount_code AS "discountCode", discount_cents AS "discountCents", delivery, payment_method AS "paymentMethod", payment_status AS "paymentStatus", payment_provider AS "paymentProvider", payment_updated_at AS "paymentUpdatedAt", tracking_token AS "trackingToken", instapay_recipient_snapshot AS "instapayRecipient", instapay_whatsapp_phone_snapshot AS "instapayWhatsappPhone" FROM orders ORDER BY id`,
        ),
        read(
          `SELECT id::text, order_id::text AS "orderId", product_id::text AS "productId", product_name AS "productName", unit_price_cents AS "unitPriceCents", unit_cost_cents AS "unitCostCents", quantity, color, size, image_url AS "imageUrl" FROM order_items ORDER BY id`,
        ),
        read(
          `SELECT r.id::text, r.product_id::text AS "productId", r.user_id::text AS "userId", r.guest_order_id::text AS "guestOrderId", u.email AS "reviewerEmail", r.rating, r.comment, r.photos, r.admin_reply AS "adminReply", r.admin_reply_at AS "adminReplyAt", r.is_hidden AS "isHidden", r.created_at AS "createdAt", r.updated_at AS "updatedAt" FROM product_reviews r LEFT JOIN users u ON u.id = r.user_id ORDER BY r.id`,
        ),
        read(
          `SELECT review_id::text AS "reviewId", voter_hash AS "voterHash", vote, created_at AS "createdAt" FROM product_review_votes ORDER BY review_id`,
        ),
        read(
          `SELECT id::text, user_id::text AS "userId", label, name, phone, address1, city, country, postal_code AS "postalCode", is_default AS "isDefault", created_at AS "createdAt" FROM addresses ORDER BY id`,
        ),
        read(
          `SELECT id::text, name, email, message, is_read AS "isRead", created_at AS "createdAt" FROM contact_messages ORDER BY id`,
        ),
        read(
          `SELECT id::text, email, consented_at AS "consentedAt", confirmed_at AS "confirmedAt", unsubscribed_at AS "unsubscribedAt", unsubscribe_token_hash AS "unsubscribeTokenHash", created_at AS "createdAt" FROM newsletter_subscribers ORDER BY id`,
        ),
        read(
          `SELECT id::text, product_id::text AS "productId", size, change, reason, actor_user_id::text AS "actorUserId", created_at AS "createdAt" FROM inventory_adjustments ORDER BY id`,
        ),
        read(
          `SELECT id::text, actor_user_id::text AS "actorUserId", actor_email AS "actorEmail", action, target_type AS "targetType", target_id AS "targetId", metadata, created_at AS "createdAt" FROM audit_logs ORDER BY id`,
        ),
        read(
          `SELECT total_views AS "totalViews", updated_at AS "updatedAt" FROM storefront_metrics WHERE id = 1`,
        ),
      ]);
      return {
        format: "nuvanti-store-backup",
        version: 1,
        generatedAt: new Date().toISOString(),
        note: "Authentication secrets, sessions, payment gateway references, IP addresses, and anonymous storefront visitor IDs are excluded. Hashed review-voter identifiers are included to preserve review votes.",
        customers,
        administrators,
        products,
        categories,
        collections,
        homepageSlides,
        storeSettings,
        discounts,
        orders,
        orderItems,
        productReviews,
        productReviewVotes,
        addresses,
        contactMessages,
        newsletterSubscribers,
        inventoryAdjustments,
        auditLogs,
        storefrontMetrics: storefrontMetrics[0] || null,
      };
    });
    res
      .set({
        "Cache-Control": "no-store",
        "Content-Disposition":
          'attachment; filename="nuvanti-store-backup.json"',
      })
      .json(backup);
  }),
);

router.post(
  "/maintenance/emergency",
  asyncRoute(async (req, res) => {
    if (req.user?.role !== "super_admin") {
      return res
        .status(403)
        .json({ error: "Only a super admin can manage emergency lockdown." });
    }
    if (!req.user?.totpEnabledAt) {
      return res.status(403).json({
        error: "Set up authenticator two-factor authentication to manage emergency lockdown.",
      });
    }
    const confirmation = req.body?.confirmation;
    if (confirmation === "RELEASE STORE LOCKDOWN") {
      const { rows } = await query(
        `UPDATE emergency_lockdown
         SET is_active = FALSE, activated_at = NULL, activated_by = NULL
         WHERE id = 1 AND is_active = TRUE
         RETURNING id`,
      );
      await logAudit({
        req,
        action: "security.emergency_lockdown_released",
        targetType: "store",
        targetId: "1",
      });
      return res
        .set("Cache-Control", "no-store")
        .json({ ok: true, released: rows.length > 0 });
    }
    if (confirmation !== "LOCK DOWN STORE") {
      return res.status(400).json({
        error:
          "Type LOCK DOWN STORE to activate or RELEASE STORE LOCKDOWN to restore access.",
      });
    }

    const result = await transaction(async (client) => {
      await client.query(
        `UPDATE emergency_lockdown SET is_active = TRUE, activated_at = NOW(), activated_by = $1 WHERE id = 1`,
        [req.user.sub],
      );
      const { rows: staff } = await client.query(
        `UPDATE users
      SET session_version = session_version + 1
      WHERE role = ANY($1::text[]) AND role <> 'super_admin' AND is_active = true
      RETURNING id`,
        [STAFF_ROLES],
      );
      const { rowCount: revokedSessions } = await client.query(
        `UPDATE auth_sessions
      SET revoked_at = NOW()
      WHERE user_id IN (SELECT id FROM users WHERE role = ANY($1::text[]) AND role <> 'super_admin')
        AND revoked_at IS NULL`,
        [STAFF_ROLES],
      );
      const { rowCount: clearedEmailChallenges } = await client.query(
        `DELETE FROM admin_email_login_challenges
      WHERE user_id IN (SELECT id FROM users WHERE role = ANY($1::text[]) AND role <> 'super_admin')`,
        [STAFF_ROLES],
      );
      const { rowCount: clearedResetTokens } = await client.query(
        `DELETE FROM password_reset_tokens
      WHERE user_id IN (SELECT id FROM users WHERE role = ANY($1::text[]) AND role <> 'super_admin')`,
        [STAFF_ROLES],
      );
      return {
        staffAccountsInvalidated: staff.length,
        sessionsRevoked: revokedSessions,
        emailChallengesCleared: clearedEmailChallenges,
        passwordResetTokensCleared: clearedResetTokens,
      };
    });

    await logAudit({
      req,
      action: "security.emergency_lockdown_activated",
      targetType: "staff",
      targetId: "all",
      metadata: result,
    });
    res.set("Cache-Control", "no-store").json({ ok: true, ...result });
  }),
);

router.post(
  "/maintenance/restore",
  requireSuperAdmin,
  restoreBackupUpload.single("backupFile"),
  asyncRoute(async (req, res) => {
    if (req.body?.confirmation !== "RESTORE STORE BACKUP") {
      return res.status(400).json({
        error: "Type RESTORE STORE BACKUP to confirm this operation.",
      });
    }
    if (!req.file)
      return res
        .status(400)
        .json({ error: "Choose a Nuvanti JSON backup file first." });

    let backup;
    try {
      backup = validateStoreBackup(
        JSON.parse(req.file.buffer.toString("utf8")),
      );
    } catch (error) {
      return res.status(400).json({
        error: error.message || "The selected backup file is not valid JSON.",
      });
    }

    const result = await transaction((client) =>
      restoreStoreBackup(client, backup),
    );
    await logAudit({
      req,
      action: "store.backup_restored",
      targetType: "store",
      targetId: "backup",
      metadata: result,
    });
    res.set("Cache-Control", "no-store").json({ ok: true, ...result });
  }),
);

router.post(
  "/maintenance/reset",
  requireSuperAdmin,
  asyncRoute(async (req, res) => {
    if (req.body?.confirmation !== "RESET STORE DATA") {
      return res
        .status(400)
        .json({ error: "Type RESET STORE DATA to confirm this operation." });
    }
    const result = await transaction(async (client) => {
      await client.query(
        "LOCK TABLE products, orders, users IN SHARE ROW EXCLUSIVE MODE",
      );

      // Checkout subtracts stock when an order is placed. Put back quantities
      // from every non-cancelled test order before removing its history.
      const { rows: soldRows } =
        await client.query(`SELECT oi.product_id::text AS "productId", oi.color, oi.size,
        SUM(oi.quantity)::int AS quantity, p.inventory, p.metadata
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
      JOIN products p ON p.id = oi.product_id
      WHERE o.status <> 'cancelled'
      GROUP BY oi.product_id, oi.color, oi.size, p.inventory, p.metadata
      ORDER BY oi.product_id, oi.color, oi.size`);
      const stockByProduct = new Map();
      const legacyStockRestore = new Map();
      for (const row of soldRows) {
        const size = row.size || "One Size";
        if (
          !row.metadata?.inventory ||
          !Object.keys(row.metadata.inventory).length
        ) {
          legacyStockRestore.set(row.productId, {
            inventory: Number(row.inventory) || 0,
            quantity:
              (legacyStockRestore.get(row.productId)?.quantity || 0) +
              Number(row.quantity),
          });
          continue;
        }
        if (
          row.metadata?.inventoryByVariant &&
          Object.keys(row.metadata.inventoryByVariant).length
        ) {
          const color = row.color || "Default";
          const key = `${color}::${size}`;
          const current = stockByProduct.get(row.productId) || {
            stock: { ...row.metadata.inventory },
            stockByVariant: { ...row.metadata.inventoryByVariant },
          };
          current.stockByVariant[key] =
            Math.max(0, Number(current.stockByVariant[key]) || 0) +
            Number(row.quantity);
          current.stock[size] =
            Math.max(0, Number(current.stock[size]) || 0) +
            Number(row.quantity);
          stockByProduct.set(row.productId, current);
          continue;
        }
        const current = stockByProduct.get(row.productId) || {
          stock: { ...row.metadata.inventory },
        };
        current.stock[size] =
          Math.max(0, Number(current.stock[size]) || 0) + Number(row.quantity);
        stockByProduct.set(row.productId, current);
      }
      for (const [productId, current] of stockByProduct) {
        const inventory = Object.values(
          current.stockByVariant || current.stock,
        ).reduce((total, value) => total + Math.max(0, Number(value) || 0), 0);
        await client.query(
          `UPDATE products SET inventory = $1,
        metadata = jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{inventory}', $2::jsonb, true), '{inventoryByVariant}', $3::jsonb, true), updated_at = NOW()
        WHERE id = $4`,
          [
            inventory,
            JSON.stringify(current.stock),
            JSON.stringify(current.stockByVariant || {}),
            productId,
          ],
        );
      }
      for (const [productId, current] of legacyStockRestore) {
        await client.query(
          "UPDATE products SET inventory = inventory + $1, updated_at = NOW() WHERE id = $2",
          [current.quantity, productId],
        );
      }

      const orders = await client.query("DELETE FROM orders");
      // Delayed until after orders so customer foreign keys remain valid.
      const messages = await client.query("DELETE FROM contact_messages");
      const subscribers = await client.query(
        "DELETE FROM newsletter_subscribers",
      );
      const adjustments = await client.query(
        "DELETE FROM inventory_adjustments",
      );
      const deletedCustomers = await client.query(
        `DELETE FROM users WHERE role = 'customer'`,
      );
      await client.query("DELETE FROM storefront_presence");
      await client.query(
        "UPDATE storefront_metrics SET total_views = 0, updated_at = NOW() WHERE id = 1",
      );
      await client.query("UPDATE discounts SET used_count = 0");
      return {
        orders: orders.rowCount,
        customers: deletedCustomers.rowCount,
        messages: messages.rowCount,
        subscribers: subscribers.rowCount,
        inventoryAdjustments: adjustments.rowCount,
        productsWithRestoredStock:
          stockByProduct.size + legacyStockRestore.size,
      };
    });
    await logAudit({
      req,
      action: "store.prelaunch_reset",
      targetType: "store",
      targetId: "operational-data",
      metadata: result,
    });
    res.set("Cache-Control", "no-store").json({ ok: true, ...result });
  }),
);
router.get(
  "/homepage-slides",
  requirePermission("content.manage"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT ${homepageSlideColumns} FROM homepage_slides ORDER BY position, id`,
    );
    res.json(rows);
  },
);
router.patch(
  "/homepage-slides/text-color",
  requirePermission("content.manage"),
  async (req, res) => {
    const { textColor } = z.object({ textColor: slideColor }).parse(req.body);
    const textGradients = slideTextGradients.parse({
      all: { enabled: false },
      eyebrow: { mode: "solid" },
      title: { mode: "solid" },
      description: { mode: "solid" },
      button: { mode: "solid" },
    });
    const { rowCount } = await query(
      `UPDATE homepage_slides SET text_color = $1,
    eyebrow_color = NULL, title_color = NULL, description_color = NULL, button_text_color = NULL,
    text_gradients = $2::jsonb, updated_at = NOW()`,
      [textColor, JSON.stringify(textGradients)],
    );
    await logAudit({
      req,
      action: "homepage_slide.text_color_applied",
      targetType: "homepage_slides",
      targetId: "all",
      metadata: { textColor, count: rowCount },
    });
    res.json({ updated: rowCount, textColor });
  },
);
router.post(
  "/homepage-slides",
  requirePermission("content.manage"),
  async (req, res) => {
    const slide = homepageSlideInput.parse(req.body);
    const { rows } = await query(
      `INSERT INTO homepage_slides (image_url, mobile_image_url, eyebrow, title, description, cta_label, cta_href, secondary_label, secondary_href, position, duration_seconds, text_color, eyebrow_color, title_color, description_color, button_text_color, text_gradients, text_fonts, is_active)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19) RETURNING ${homepageSlideColumns}`,
      [
        slide.imageUrl,
        slide.mobileImageUrl,
        slide.eyebrow,
        slide.title,
        slide.description,
        slide.ctaLabel,
        slide.ctaHref,
        slide.secondaryLabel,
        slide.secondaryHref,
        slide.position,
        slide.durationSeconds,
        slide.textColor,
        slide.eyebrowColor,
        slide.titleColor,
        slide.descriptionColor,
        slide.buttonTextColor,
        JSON.stringify(slide.textGradients),
        JSON.stringify(slide.textFonts),
        slide.isActive,
      ],
    );
    await logAudit({
      req,
      action: "homepage_slide.created",
      targetType: "homepage_slide",
      targetId: rows[0].id,
      metadata: { title: slide.title },
    });
    res.status(201).json(rows[0]);
  },
);
router.patch(
  "/homepage-slides/:id",
  requirePermission("content.manage"),
  async (req, res) => {
    const current = await query(
      `SELECT ${homepageSlideColumns} FROM homepage_slides WHERE id = $1`,
      [req.params.id],
    );
    if (!current.rows[0])
      return res.status(404).json({ error: "Homepage slide not found." });
    const slide = homepageSlideInput.parse({ ...current.rows[0], ...req.body });
    const { rows } = await query(
      `UPDATE homepage_slides SET image_url=$1, mobile_image_url=$2, eyebrow=$3, title=$4, description=$5, cta_label=$6, cta_href=$7, secondary_label=$8, secondary_href=$9, position=$10, duration_seconds=$11, text_color=$12, eyebrow_color=$13, title_color=$14, description_color=$15, button_text_color=$16, text_gradients=$17::jsonb, text_fonts=$18::jsonb, is_active=$19, updated_at=NOW()
    WHERE id=$20 RETURNING ${homepageSlideColumns}`,
      [
        slide.imageUrl,
        slide.mobileImageUrl,
        slide.eyebrow,
        slide.title,
        slide.description,
        slide.ctaLabel,
        slide.ctaHref,
        slide.secondaryLabel,
        slide.secondaryHref,
        slide.position,
        slide.durationSeconds,
        slide.textColor,
        slide.eyebrowColor,
        slide.titleColor,
        slide.descriptionColor,
        slide.buttonTextColor,
        JSON.stringify(slide.textGradients),
        JSON.stringify(slide.textFonts),
        slide.isActive,
        req.params.id,
      ],
    );
    await logAudit({
      req,
      action: "homepage_slide.updated",
      targetType: "homepage_slide",
      targetId: rows[0].id,
      metadata: { title: slide.title },
    });
    res.json(rows[0]);
  },
);
router.delete(
  "/homepage-slides/:id",
  requirePermission("content.manage"),
  async (req, res) => {
    const result = await query("DELETE FROM homepage_slides WHERE id = $1", [
      req.params.id,
    ]);
    if (!result.rowCount)
      return res.status(404).json({ error: "Homepage slide not found." });
    await logAudit({
      req,
      action: "homepage_slide.deleted",
      targetType: "homepage_slide",
      targetId: req.params.id,
    });
    res.status(204).end();
  },
);
router.get("/email/status", requirePermission("settings.view"), (req, res) => {
  res.json(emailDeliveryStatus());
});
router.post(
  "/email/test",
  requirePermission("settings.edit"),
  async (req, res) => {
    const status = emailDeliveryStatus();
    if (!status.configured) {
      return res.status(503).json({
        error: "Email is not configured yet.",
        missing: status.missing,
      });
    }
    try {
      await sendTestEmail({ to: req.user.email });
      await logAudit({
        req,
        action: "email.test_sent",
        targetType: "email",
        targetId: "self",
        metadata: { provider: status.provider },
      });
      res.json({
        ok: true,
        message: `Test email accepted by ${status.provider} for ${req.user.email}.`,
      });
    } catch (error) {
      console.error("Admin email test failed:", error);
      await logAudit({
        req,
        action: "email.test_failed",
        targetType: "email",
        targetId: "self",
        metadata: { provider: status.provider },
      });
      res.status(502).json({
        error:
          "The email provider rejected or could not send the test email. Check the provider credentials, sender verification, and server logs.",
      });
    }
  },
);
router.get(
  "/dashboard",
  requirePermission("analytics.view"),
  asyncRoute(async (req, res) => {
    const { rows } = await query(`WITH product_stock AS (
    SELECT p.id, p.name,
      CASE WHEN p.metadata->'inventoryByVariant' IS NOT NULL AND p.metadata->'inventoryByVariant' <> '{}'::jsonb
        THEN p.metadata->'inventoryByVariant'
        WHEN p.metadata->'inventory' IS NULL OR p.metadata->'inventory' = '{}'::jsonb
          THEN jsonb_build_object('One Size', p.inventory) ELSE p.metadata->'inventory' END AS stock_by_size
    FROM products p WHERE p.is_active = true
  ), stock_totals AS (
    SELECT p.id, sum(CASE WHEN kv.value #>> '{}' ~ '^-?[0-9]+$'
      THEN GREATEST((kv.value #>> '{}')::int, 0) ELSE 0 END)::int AS total_stock
    FROM product_stock p CROSS JOIN LATERAL jsonb_each(p.stock_by_size) kv GROUP BY p.id
  ), low_stock AS (
    SELECT p.name AS "productName", kv.key AS size,
      CASE WHEN kv.value #>> '{}' ~ '^-?[0-9]+$'
        THEN GREATEST((kv.value #>> '{}')::int, 0) ELSE 0 END AS stock
    FROM product_stock p CROSS JOIN LATERAL jsonb_each(p.stock_by_size) kv
    WHERE CASE WHEN kv.value #>> '{}' ~ '^-?[0-9]+$'
      THEN GREATEST((kv.value #>> '{}')::int, 0) ELSE 0 END <= 5
  )
  SELECT
    (SELECT count(*)::int FROM orders) AS "orders",
    (SELECT count(*)::int FROM orders WHERE status IN ('pending', 'paid', 'processing', 'shipped', 'out_for_delivery')) AS "pendingOrders",
    (SELECT count(*)::int FROM orders WHERE status = 'fulfilled') AS "fulfilledOrders",
    (SELECT count(*)::int FROM orders WHERE status = 'cancelled') AS "cancelledOrders",
    (SELECT count(*)::int FROM products WHERE is_active) AS "products",
    (SELECT count(*)::int FROM stock_totals WHERE total_stock = 0) AS "outOfStockProducts",
    (SELECT count(*)::int FROM stock_totals WHERE total_stock BETWEEN 1 AND 5) AS "lowStockProducts",
    (SELECT count(*)::int FROM users WHERE role = 'customer' AND is_active) AS "customers",
    (SELECT count(*)::int FROM users WHERE role = 'customer' AND is_active AND created_at >= (date_trunc('month', NOW() AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo')) AS "newCustomersThisMonth",
    (SELECT coalesce(sum(GREATEST(subtotal_cents - COALESCE(discount_cents, 0), 0)), 0)::bigint
      FROM orders WHERE (status = 'fulfilled' OR (payment_status = 'paid' AND status <> 'cancelled')) AND payment_status <> 'refunded' AND COALESCE(payment_updated_at, created_at) >= ((NOW() AT TIME ZONE 'Africa/Cairo')::date::timestamp AT TIME ZONE 'Africa/Cairo')) AS "revenueTodayCents",
    (SELECT coalesce(sum(GREATEST(subtotal_cents - COALESCE(discount_cents, 0), 0)), 0)::bigint
      FROM orders WHERE (status = 'fulfilled' OR (payment_status = 'paid' AND status <> 'cancelled')) AND payment_status <> 'refunded' AND COALESCE(payment_updated_at, created_at) >= (date_trunc('month', NOW() AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo')) AS "revenueMonthCents",
    (SELECT coalesce(json_agg(alert), '[]'::json) FROM (
      SELECT "productName", size, stock FROM low_stock ORDER BY stock, "productName" LIMIT 5
    ) alert) AS "lowStockAlerts"`);
    const row = rows[0];
    res.json({
      ...row,
      revenueToday: Number(row.revenueTodayCents) / 100,
      revenueMonth: Number(row.revenueMonthCents) / 100,
    });
  }),
);
router.get(
  "/analytics",
  requirePermission("analytics.view"),
  asyncRoute(async (req, res) => {
    const days =
      { "7d": 7, "30d": 30, "90d": 90, "1y": 365 }[req.query.range] || 30;
    const [seriesResult, productsResult, categoriesResult, countsResult] =
      await Promise.all([
        query(
          `WITH days AS (
    SELECT generate_series((NOW() AT TIME ZONE 'Africa/Cairo')::date - ($1::int - 1), (NOW() AT TIME ZONE 'Africa/Cairo')::date, interval '1 day')::date AS day
  )
  SELECT to_char(days.day, 'YYYY-MM-DD') AS date,
    coalesce(sum(GREATEST(o.subtotal_cents - COALESCE(o.discount_cents, 0), 0))
      FILTER (WHERE (o.status = 'fulfilled' OR (o.payment_status = 'paid' AND o.status <> 'cancelled')) AND o.payment_status <> 'refunded'), 0)::bigint AS "revenueCents",
    count(o.id) FILTER (WHERE (o.status = 'fulfilled' OR (o.payment_status = 'paid' AND o.status <> 'cancelled')) AND o.payment_status <> 'refunded')::int AS orders
  FROM days LEFT JOIN orders o ON COALESCE(o.payment_updated_at, o.created_at) >= (days.day::timestamp AT TIME ZONE 'Africa/Cairo')
    AND COALESCE(o.payment_updated_at, o.created_at) < ((days.day + interval '1 day')::timestamp AT TIME ZONE 'Africa/Cairo')
  GROUP BY days.day ORDER BY days.day`,
          [days],
        ),
        query(
          `SELECT i.product_name AS name, sum(i.quantity)::int AS "unitsSold",
    coalesce(sum(i.unit_price_cents::numeric * i.quantity * GREATEST(o.subtotal_cents - COALESCE(o.discount_cents, 0), 0) / NULLIF(o.subtotal_cents, 0)), 0)::bigint AS "revenueCents"
    FROM orders o JOIN order_items i ON i.order_id = o.id
    WHERE (o.status = 'fulfilled' OR (o.payment_status = 'paid' AND o.status <> 'cancelled')) AND o.payment_status <> 'refunded' AND COALESCE(o.payment_updated_at, o.created_at) >= (((NOW() AT TIME ZONE 'Africa/Cairo')::date - ($1::int - 1))::timestamp AT TIME ZONE 'Africa/Cairo')
    GROUP BY i.product_id, i.product_name ORDER BY "revenueCents" DESC LIMIT 8`,
          [days],
        ),
        query(
          `SELECT p.category AS name,
    coalesce(sum(i.unit_price_cents::numeric * i.quantity * GREATEST(o.subtotal_cents - COALESCE(o.discount_cents, 0), 0) / NULLIF(o.subtotal_cents, 0)), 0)::bigint AS "revenueCents"
    FROM orders o JOIN order_items i ON i.order_id = o.id JOIN products p ON p.id = i.product_id
    WHERE (o.status = 'fulfilled' OR (o.payment_status = 'paid' AND o.status <> 'cancelled')) AND o.payment_status <> 'refunded' AND COALESCE(o.payment_updated_at, o.created_at) >= (((NOW() AT TIME ZONE 'Africa/Cairo')::date - ($1::int - 1))::timestamp AT TIME ZONE 'Africa/Cairo')
    GROUP BY p.category ORDER BY "revenueCents" DESC LIMIT 8`,
          [days],
        ),
        query(
          `SELECT count(*) FILTER (WHERE status IN ('pending', 'paid', 'processing', 'shipped', 'out_for_delivery'))::int AS "pendingOrders"
    FROM orders`,
        ),
      ]);
    const { rows: series } = seriesResult;
    const { rows: topProducts } = productsResult;
    const { rows: topCategories } = categoriesResult;
    const { rows: counts } = countsResult;
    res.json({
      series: series.map((row) => ({
        ...row,
        revenue: Number(row.revenueCents) / 100,
      })),
      topProducts: topProducts.map((row) => ({
        ...row,
        revenue: Number(row.revenueCents) / 100,
      })),
      topCategories: topCategories.map((row) => ({
        ...row,
        revenue: Number(row.revenueCents) / 100,
      })),
      pendingOrders: counts[0].pendingOrders,
    });
  }),
);
router.get(
  "/financial-summary",
  requirePermission("analytics.view"),
  asyncRoute(async (req, res) => {
    const { rows } = await query(`WITH completed_orders AS (
    SELECT o.id,
      GREATEST(o.subtotal_cents - COALESCE(o.discount_cents, 0), 0)::bigint AS net_revenue_cents,
      count(i.id)::int AS line_count,
      count(i.unit_cost_cents)::int AS costed_line_count,
      coalesce(sum(i.unit_cost_cents::bigint * i.quantity) FILTER (WHERE i.unit_cost_cents IS NOT NULL), 0)::bigint AS cost_cents
    FROM orders o
    JOIN order_items i ON i.order_id = o.id
    WHERE (o.status = 'fulfilled' OR (o.payment_status = 'paid' AND o.status <> 'cancelled')) AND o.payment_status <> 'refunded'
    GROUP BY o.id
  ), financial_totals AS (
  SELECT coalesce(sum(net_revenue_cents), 0)::bigint AS "revenueCents",
    coalesce(sum(net_revenue_cents) FILTER (WHERE line_count = costed_line_count), 0)::bigint AS "costedRevenueCents",
    coalesce(sum(cost_cents) FILTER (WHERE line_count = costed_line_count), 0)::bigint AS "costCents",
    count(*)::int AS "completedOrders",
    count(*) FILTER (WHERE line_count = costed_line_count)::int AS "costedOrders",
    (SELECT coalesce(sum(total_cents), 0)::bigint FROM orders
      WHERE status IN ('pending', 'paid', 'processing', 'shipped', 'out_for_delivery') AND payment_status = 'pending') AS "pendingOrderValueCents",
    (SELECT count(*)::int FROM orders
      WHERE status IN ('pending', 'paid', 'processing', 'shipped', 'out_for_delivery') AND payment_status = 'pending') AS "pendingOrderCount",
    (SELECT count(*)::int FROM order_items i JOIN orders o ON o.id = i.order_id
      WHERE (o.status = 'fulfilled' OR (o.payment_status = 'paid' AND o.status <> 'cancelled')) AND o.payment_status <> 'refunded' AND i.unit_cost_cents IS NULL) AS "uncostedLines",
    coalesce((SELECT sum(i.quantity)::bigint FROM order_items i JOIN orders o ON o.id = i.order_id
      WHERE (o.status = 'fulfilled' OR (o.payment_status = 'paid' AND o.status <> 'cancelled')) AND o.payment_status <> 'refunded'), 0)::bigint AS "unitsSold"
  FROM completed_orders
  ), stock_products AS (
    SELECT p.id, p.price_cents,
      CASE WHEN p.metadata->>'costCents' ~ '^[0-9]+$'
        THEN (p.metadata->>'costCents')::bigint ELSE NULL END AS unit_cost_cents,
      CASE
        WHEN p.metadata->'inventoryByVariant' IS NOT NULL AND p.metadata->'inventoryByVariant' <> '{}'::jsonb
          THEN p.metadata->'inventoryByVariant'
        WHEN p.metadata->'inventory' IS NOT NULL AND p.metadata->'inventory' <> '{}'::jsonb
          THEN p.metadata->'inventory'
        ELSE jsonb_build_object('One Size', p.inventory)
      END AS stock_by_variant
    FROM products p
  ), stock_totals AS (
    SELECT p.id, p.price_cents, p.unit_cost_cents,
      coalesce(sum(CASE WHEN kv.value #>> '{}' ~ '^-?[0-9]+$'
        THEN greatest((kv.value #>> '{}')::bigint, 0) ELSE 0 END), 0)::bigint AS units
    FROM stock_products p
    CROSS JOIN LATERAL jsonb_each(p.stock_by_variant) kv
    GROUP BY p.id, p.price_cents, p.unit_cost_cents
  ), inventory_totals AS (
    SELECT coalesce(sum(units), 0)::bigint AS "inventoryUnits",
      coalesce(sum(units * price_cents), 0)::bigint AS "inventoryRetailCents",
      coalesce(sum(units * unit_cost_cents) FILTER (WHERE unit_cost_cents IS NOT NULL), 0)::bigint AS "inventoryCostCents",
      coalesce(sum(units) FILTER (WHERE unit_cost_cents IS NULL), 0)::bigint AS "uncostedStockUnits",
      count(*) FILTER (WHERE units > 0 AND unit_cost_cents IS NULL)::int AS "uncostedStockProducts"
    FROM stock_totals
  )
  SELECT financial_totals.*, inventory_totals.*
  FROM financial_totals CROSS JOIN inventory_totals`);
    const row = rows[0];
    const costedRevenueCents = Number(row.costedRevenueCents);
    const grossProfitCents = costedRevenueCents - Number(row.costCents);
    res.json({
      revenue: Number(row.revenueCents) / 100,
      costedRevenue: costedRevenueCents / 100,
      costOfGoods: Number(row.costCents) / 100,
      pendingOrderValue: Number(row.pendingOrderValueCents) / 100,
      pendingOrderCount: row.pendingOrderCount,
      grossProfit: Number(row.costedOrders)
        ? grossProfitCents / 100
        : Number(row.completedOrders) === 0
          ? 0
          : null,
      grossMargin:
        costedRevenueCents > 0
          ? (grossProfitCents / costedRevenueCents) * 100
          : null,
      completedOrders: row.completedOrders,
      unitsSold: Number(row.unitsSold),
      costedOrders: row.costedOrders,
      uncostedLines: row.uncostedLines,
      inventoryUnits: Number(row.inventoryUnits),
      inventoryRetailValue: Number(row.inventoryRetailCents) / 100,
      inventoryCostValue: Number(row.inventoryCostCents) / 100,
      uncostedStockUnits: Number(row.uncostedStockUnits),
      uncostedStockProducts: row.uncostedStockProducts,
      expectedInventoryProfit:
        Number(row.uncostedStockUnits) === 0
          ? (Number(row.inventoryRetailCents) -
              Number(row.inventoryCostCents)) /
            100
          : null,
      combinedOwnerValue:
        Number(row.uncostedStockUnits) === 0 &&
        Number(row.costedOrders) === Number(row.completedOrders) &&
        Number(row.uncostedLines) === 0
          ? (grossProfitCents + Number(row.inventoryCostCents)) / 100
          : null,
    });
  }),
);
router.get(
  "/reviews",
  requirePermission("content.manage"),
  asyncRoute(async (req, res) => {
    const input = z.object({
      visibility: z.enum(["all", "visible", "hidden"]).default("all"),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    const visibility = input.visibility === "all" ? null : input.visibility === "hidden";
    const [{ rows }, { rows: counts }] = await Promise.all([query(
      `SELECT r.id::text, r.product_id::text AS "productId", p.slug AS "productSlug",
        p.name AS "productName", r.rating, r.comment, r.photos,
        CASE WHEN r.guest_order_id IS NOT NULL THEN 'Anonymous' ELSE u.name END AS "reviewerName",
        r.admin_reply AS "adminReply", r.admin_reply_at AS "adminReplyAt",
        r.is_hidden AS "isHidden", r.created_at AS "createdAt",
        (SELECT count(*)::int FROM product_review_votes v WHERE v.review_id = r.id AND v.vote = 1) AS likes,
        (SELECT count(*)::int FROM product_review_votes v WHERE v.review_id = r.id AND v.vote = -1) AS dislikes
       FROM product_reviews r JOIN products p ON p.id = r.product_id
       LEFT JOIN users u ON u.id = r.user_id
       WHERE ($1::boolean IS NULL OR r.is_hidden = $1)
       ORDER BY r.created_at DESC, r.id DESC LIMIT $2 OFFSET $3`,
      [visibility, input.limit, input.offset],
    ), query(
      "SELECT count(*)::int AS count FROM product_reviews WHERE ($1::boolean IS NULL OR is_hidden = $1)",
      [visibility],
    )]);
    res.set("Cache-Control", "no-store").json({ items: rows, total: counts[0].count, limit: input.limit, offset: input.offset });
  }),
);
router.post(
  "/reviews/:id/reply",
  requirePermission("content.manage"),
  asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(req.params.id);
    const input = z.object({ reply: z.string().max(3000) }).parse(req.body);
    const reply = input.reply.trim();
    const { rows } = await query(
      `UPDATE product_reviews SET admin_reply = $1, admin_reply_at = CASE WHEN $1 IS NULL THEN NULL ELSE NOW() END, updated_at = NOW()
       WHERE id = $2 RETURNING id::text, admin_reply AS "adminReply", admin_reply_at AS "adminReplyAt"`,
      [reply || null, id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Review not found." });
    await logAudit({ req, action: "product_review.reply.updated", targetType: "product_review", targetId: id, metadata: { replyLength: reply.length, cleared: !reply } });
    res.json(rows[0]);
  }),
);
router.patch(
  "/reviews/:id",
  requirePermission("content.manage"),
  asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(req.params.id);
    const { isHidden } = z.object({ isHidden: z.boolean() }).strict().parse(req.body);
    const { rows } = await query(
      `UPDATE product_reviews SET is_hidden = $1, updated_at = NOW() WHERE id = $2
       RETURNING id::text, is_hidden AS "isHidden"`,
      [isHidden, id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Review not found." });
    await logAudit({ req, action: isHidden ? "product_review.hidden" : "product_review.restored", targetType: "product_review", targetId: id });
    res.json(rows[0]);
  }),
);
router.delete(
  "/reviews/:id",
  requirePermission("content.manage"),
  asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(req.params.id);
    const { rows } = await query(
      "DELETE FROM product_reviews WHERE id = $1 RETURNING id::text, product_id::text AS \"productId\"",
      [id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Review not found." });
    await logAudit({ req, action: "product_review.deleted", targetType: "product_review", targetId: id, metadata: { productId: rows[0].productId } });
    res.status(204).end();
  }),
);

router.get(
  "/products",
  requirePermission("products.view"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT ${columns} FROM products ORDER BY updated_at DESC`,
    );
    const canViewCosts = hasPermission(req.user.role, "analytics.view");
    res.json(
      rows.map((row) => toAdminProduct(row, { includeCost: canViewCosts })),
    );
  },
);
const PAYMENT_METHOD_LABELS = {
  cod: "Cash on Delivery",
  paymob: "Online payment (Paymob)",
  instapay: "InstaPay manual transfer",
};
router.get(
  "/orders",
  requirePermission("orders.view"),
  asyncRoute(async (req, res) => {
    const paginated = [
      "page",
      "perPage",
      "search",
      "status",
      "payment",
      "sort",
    ].some((key) => req.query[key] !== undefined);
    if (paginated) {
      const page = z.coerce
        .number()
        .int()
        .min(1)
        .max(1000000)
        .default(1)
        .parse(req.query.page);
      const allRows = req.query.perPage === "all";
      const perPage = allRows
        ? null
        : z.coerce
            .number()
            .int()
            .min(1)
            .max(100)
            .default(10)
            .parse(req.query.perPage);
      const search = z
        .string()
        .trim()
        .max(100)
        .default("")
        .parse(req.query.search || "");
      const status = z
        .enum([
          "pending",
          "paid",
          "processing",
          "shipped",
          "out_for_delivery",
          "fulfilled",
          "cancelled",
        ])
        .or(z.literal(""))
        .default("")
        .parse(req.query.status || "");
      const payment = z
        .enum(["pending", "paid", "failed", "refunded"])
        .or(z.literal(""))
        .default("")
        .parse(req.query.payment || "");
      const sort = z
        .enum(["newest", "oldest", "total-desc", "total-asc"])
        .default("newest")
        .parse(req.query.sort || "newest");
      const escapedSearch = search.replace(
        /[\\%_]/g,
        (character) => `\\${character}`,
      );
      const conditions = `($1 = '' OR o.id::text ILIKE '%' || $1 || '%' ESCAPE '\\' OR coalesce(u.name, o.shipping_address->>'name', '') ILIKE '%' || $1 || '%' ESCAPE '\\' OR coalesce(u.email, o.shipping_address->>'email', '') ILIKE '%' || $1 || '%' ESCAPE '\\') AND ($2 = '' OR o.status = $2) AND ($3 = '' OR coalesce(o.payment_status, CASE WHEN o.status IN ('paid','fulfilled') THEN 'paid' ELSE 'pending' END) = $3)`;
      const orderBy = {
        newest: "o.created_at DESC",
        oldest: "o.created_at ASC",
        "total-desc": "o.total_cents DESC",
        "total-asc": "o.total_cents ASC",
      }[sort];
      const listSql = `SELECT o.id, o.status, o.payment_status AS "paymentStatus", o.payment_transaction_id AS "paymentTransactionId", o.total_cents AS "totalCents", o.subtotal_cents AS "subtotalCents", o.shipping_cents AS "shippingCents", o.delivery, o.payment_method AS "paymentMethod", o.created_at AS "createdAt", o.shipping_address AS "shippingAddress", coalesce(u.email, o.shipping_address->>'email') AS email, coalesce(u.name, o.shipping_address->>'name') AS name,
          coalesce(json_agg(json_build_object('productId', i.product_id, 'name', i.product_name, 'price', i.unit_price_cents::numeric / 100, 'quantity', i.quantity, 'color', i.color, 'size', i.size, 'image', i.image_url)) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
          FROM orders o LEFT JOIN users u ON u.id = o.user_id LEFT JOIN order_items i ON i.order_id = o.id WHERE ${conditions} GROUP BY o.id, u.email, u.name ORDER BY ${orderBy}, o.id DESC`;
      const [{ rows: countRows }, { rows }] = await Promise.all([
        query(
          `SELECT count(*)::int AS total FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE ${conditions}`,
          [escapedSearch, status, payment],
        ),
        allRows
          ? query(listSql, [escapedSearch, status, payment])
          : query(`${listSql} LIMIT $4 OFFSET $5`, [
              escapedSearch,
              status,
              payment,
              perPage,
              (page - 1) * perPage,
            ]),
      ]);
      return res.json({
        items: rows.map(mapAdminOrder),
        total: countRows[0].total,
        page,
        perPage: allRows ? countRows[0].total : perPage,
      });
    }
    const limit =
      req.query.limit === undefined
        ? 100
        : z.coerce.number().int().min(1).max(100).parse(req.query.limit);
    const { rows } = await query(
      `SELECT o.id, o.status, o.payment_status AS "paymentStatus", o.customer_confirmed_at AS "customerConfirmedAt", o.payment_transaction_id AS "paymentTransactionId", o.total_cents AS "totalCents", o.subtotal_cents AS "subtotalCents", o.shipping_cents AS "shippingCents", o.delivery, o.payment_method AS "paymentMethod", o.created_at AS "createdAt", o.shipping_address AS "shippingAddress", coalesce(u.email, o.shipping_address->>'email') AS email, coalesce(u.name, o.shipping_address->>'name') AS name,
    coalesce(json_agg(json_build_object('productId', i.product_id, 'name', i.product_name, 'price', i.unit_price_cents::numeric / 100, 'quantity', i.quantity, 'color', i.color, 'size', i.size, 'image', i.image_url)) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
    FROM orders o LEFT JOIN users u ON u.id = o.user_id LEFT JOIN order_items i ON i.order_id = o.id GROUP BY o.id, u.email, u.name ORDER BY o.created_at DESC LIMIT $1`,
      [limit],
    );
    res.json(rows.map(mapAdminOrder));
  }),
);
function mapAdminOrder(row) {
  return {
    id: `NV-${row.id}`,
    dbId: String(row.id),
    status: row.status,
    customerConfirmedAt: row.customerConfirmedAt || null,
    paymentStatus:
      row.paymentStatus ||
      (["paid", "fulfilled"].includes(row.status) ? "paid" : "pending"),
    total: Number(row.totalCents) / 100,
    totalCents: Number(row.totalCents),
    subtotal: Number(row.subtotalCents) / 100,
    shipping: Number(row.shippingCents) / 100,
    delivery: row.delivery,
    paymentMethod:
      PAYMENT_METHOD_LABELS[row.paymentMethod] || row.paymentMethod,
    paymentMethodCode: row.paymentMethod,
    createdAt: row.createdAt,
    customer: {
      name: row.name,
      email: row.email,
      phone: row.shippingAddress?.phone || "—",
    },
    shippingAddress: {
      ...row.shippingAddress,
      method: row.delivery === "express" ? "Express" : "Standard",
    },
    trackingNumber: null,
    transactionRef: row.paymentTransactionId || null,
    items: row.items,
    notes: [],
  };
}
router.get(
  "/orders/:id",
  requirePermission("orders.view"),
  asyncRoute(async (req, res) => {
    const id = z.coerce
      .number()
      .int()
      .positive()
      .parse(String(req.params.id).replace(/^NV-/i, ""));
    const { rows } = await query(
      `SELECT o.id, o.status, o.payment_status AS "paymentStatus", o.customer_confirmed_at AS "customerConfirmedAt", o.payment_transaction_id AS "paymentTransactionId", o.total_cents AS "totalCents", o.subtotal_cents AS "subtotalCents", o.shipping_cents AS "shippingCents", o.delivery, o.payment_method AS "paymentMethod", o.created_at AS "createdAt", o.shipping_address AS "shippingAddress", coalesce(u.email, o.shipping_address->>'email') AS email, coalesce(u.name, o.shipping_address->>'name') AS name,
        coalesce(json_agg(json_build_object('productId', i.product_id, 'name', i.product_name, 'price', i.unit_price_cents::numeric / 100, 'quantity', i.quantity, 'color', i.color, 'size', i.size, 'image', i.image_url)) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
        FROM orders o LEFT JOIN users u ON u.id = o.user_id LEFT JOIN order_items i ON i.order_id = o.id WHERE o.id = $1 GROUP BY o.id, u.email, u.name`,
      [id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Order not found." });
    res.json(mapAdminOrder(rows[0]));
  }),
);
router.patch(
  "/orders/:id",
  requirePermission("orders.edit"),
  async (req, res) => {
    const status = z
      .enum([
        "pending",
        "paid",
        "processing",
        "shipped",
        "out_for_delivery",
        "fulfilled",
        "cancelled",
      ])
      .parse(req.body?.status);
    if (
      status === "cancelled" &&
      !hasPermission(req.user.role, "orders.cancel")
    )
      return res
        .status(403)
        .json({ error: "You do not have permission to cancel orders." });
    const result = await transaction(async (client) => {
      const { rows } = await client.query(
        `SELECT o.id, o.status, o.payment_method AS "paymentMethod", o.payment_status AS "paymentStatus", o.discount_code AS "discountCode", o.tracking_token AS "trackingToken", coalesce(u.email, o.shipping_address->>'email') AS email, coalesce(u.name, o.shipping_address->>'name') AS name FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.id = $1 FOR UPDATE OF o`,
        [req.params.id],
      );
      const order = rows[0];
      if (!order) return { notFound: true };
      if (order.status === status) return { ...order, unchanged: true };
      if (
        ["instapay", "paymob"].includes(order.paymentMethod) &&
        order.paymentStatus !== "paid" &&
        [
          "paid",
          "processing",
          "shipped",
          "out_for_delivery",
          "fulfilled",
        ].includes(status)
      ) {
        return {
          conflict: "Confirm the online payment before advancing this order.",
        };
      }
      if (order.status === "cancelled") {
        return {
          conflict:
            "Cancelled orders cannot be reopened. Create a new order if the customer still wants the items.",
        };
      }
      if (status === "cancelled" && order.status !== "pending") {
        return {
          conflict:
            "Only pending orders can be cancelled. Correct the fulfillment status instead.",
        };
      }
      if (status === "cancelled") {
        await restoreOrderInventory(
          client,
          order.id,
          `Cancelled order NV-${order.id}`,
          req.user.sub,
        );
        if (order.discountCode)
          await client.query(
            "UPDATE discounts SET used_count = GREATEST(0, used_count - 1) WHERE code = $1",
            [order.discountCode],
          );
        if (
          order.paymentMethod === "paymob" &&
          order.paymentStatus === "pending"
        ) {
          await client.query(
            "UPDATE orders SET payment_status = 'failed', payment_updated_at = NOW() WHERE id = $1",
            [order.id],
          );
        }
      }
      const paidCashOrder =
        order.paymentMethod === "cod" && ["paid", "fulfilled"].includes(status);
      const updated = await client.query(
        `UPDATE orders SET status = $1,
      payment_status = CASE WHEN $3::boolean THEN 'paid' ELSE payment_status END,
      payment_updated_at = CASE WHEN $3::boolean AND payment_status <> 'paid' THEN NOW() ELSE payment_updated_at END
      WHERE id = $2 RETURNING id, status`,
        [status, order.id, paidCashOrder],
      );
      return {
        ...updated.rows[0],
        email: order.email,
        name: order.name,
        trackingToken: order.trackingToken,
      };
    });
    if (result.notFound)
      return res.status(404).json({ error: "Order not found." });
    if (result.conflict)
      return res.status(409).json({ error: result.conflict });
    await logAudit({
      req,
      action: "order.status_changed",
      targetType: "order",
      targetId: result.id,
      metadata: { status },
    });
    res.json({ id: result.id, status: result.status });
    if (result.email && !result.unchanged) {
      const trackingUrl = `${storePublicOrigin()}/track.html?order=${result.id}&token=${encodeURIComponent(result.trackingToken)}`;
      sendOrderStatusUpdate({
        to: result.email,
        name: result.name || "Customer",
        orderId: result.id,
        status,
        trackingUrl,
      }).catch((error) => console.error("Order status email failed:", error));
    }
  },
);
router.patch(
  "/orders/:id/payment",
  requirePermission("orders.edit"),
  async (req, res) => {
    const input = z
      .object({ paymentStatus: z.literal("paid") })
      .parse(req.body);
    const result = await transaction(async (client) => {
      const { rows } = await client.query(
        `SELECT o.id, o.status, o.payment_method AS "paymentMethod", o.payment_status AS "paymentStatus",
          tracking_token AS "trackingToken", coalesce(u.email, o.shipping_address->>'email') AS email,
          coalesce(u.name, o.shipping_address->>'name') AS name
        FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.id = $1 FOR UPDATE OF o`,
        [req.params.id],
      );
      const order = rows[0];
      if (!order) return { notFound: true };
      if (order.paymentMethod !== "instapay")
        return {
          conflict: "Only InstaPay transfers can be manually verified here.",
        };
      if (order.status === "cancelled")
        return { conflict: "Cancelled orders cannot be marked paid." };
      if (order.paymentStatus === "paid") return { ...order, unchanged: true };
      const { rows: updated } = await client.query(
        "UPDATE orders SET payment_status = 'paid', payment_updated_at = NOW(), status = CASE WHEN status = 'pending' THEN 'paid' ELSE status END WHERE id = $1 RETURNING id, status, payment_status AS \"paymentStatus\"",
        [order.id],
      );
      return {
        ...updated[0],
        email: order.email,
        name: order.name,
        trackingToken: order.trackingToken,
      };
    });
    if (result.notFound)
      return res.status(404).json({ error: "Order not found." });
    if (result.conflict)
      return res.status(409).json({ error: result.conflict });
    await logAudit({
      req,
      action: "order.instapay_verified",
      targetType: "order",
      targetId: result.id,
      metadata: input,
    });
    res.json({
      id: result.id,
      status: result.status,
      paymentStatus: result.paymentStatus,
    });
    if (result.email && !result.unchanged) {
      const trackingUrl = `${storePublicOrigin()}/track.html?order=${result.id}&token=${encodeURIComponent(result.trackingToken)}`;
      sendOrderStatusUpdate({
        to: result.email,
        name: result.name || "Customer",
        orderId: result.id,
        status: "paid",
        trackingUrl,
      }).catch((error) =>
        console.error("InstaPay confirmation email failed:", error),
      );
    }
  },
);
router.get(
  "/categories",
  requirePermission("products.view"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT c.id::text, c.name, c.slug, c.description, c.image_url AS "imageUrl", c.is_active AS "isActive", c.menu_position AS "menuPosition", c.menu_show AS "menuShow", c.menu_label AS "menuLabel", c.menu_style AS "menuStyle", c.menu_background_color AS "menuBackgroundColor", c.menu_background_end_color AS "menuBackgroundEndColor", c.menu_text_color AS "menuTextColor", c.menu_icon AS "menuIcon", c.menu_animation AS "menuAnimation", c.menu_desktop_appearance AS "menuDesktopAppearance", c.menu_mobile_appearance AS "menuMobileAppearance", count(p.id)::int AS "productCount" FROM categories c LEFT JOIN products p ON p.category = c.slug GROUP BY c.id ORDER BY c.menu_position, c.name`,
    );
    res.json(
      rows.map((c) => ({ ...c, status: c.isActive ? "active" : "disabled" })),
    );
  },
);
router.put(
  "/categories/order",
  requirePermission("products.edit"),
  asyncRoute(async (req, res) => {
    const { ids } = z
      .object({ ids: z.array(z.string().regex(/^\d+$/)).min(1).max(1000) })
      .parse(req.body);
    if (new Set(ids).size !== ids.length)
      return res
        .status(400)
        .json({ error: "The category order contains duplicates." });
    const result = await transaction(async (client) => {
      const current = await client.query(
        "SELECT id::text FROM categories FOR UPDATE",
      );
      if (
        current.rows.length !== ids.length ||
        current.rows.some((row) => !ids.includes(row.id))
      )
        return null;
      return client.query(
        `UPDATE categories AS c SET menu_position = ordering.position * 100
      FROM unnest($1::bigint[]) WITH ORDINALITY AS ordering(id, position)
      WHERE c.id = ordering.id RETURNING c.id::text`,
        [ids],
      );
    });
    if (!result)
      return res.status(409).json({
        error:
          "Categories changed while saving the order. Reload and try again.",
      });
    await logAudit({
      req,
      action: "category.order.updated",
      targetType: "category",
      metadata: { count: ids.length },
    });
    res.json({ updatedCount: result.rowCount });
  }),
);
router.post(
  "/categories",
  requirePermission("products.create"),
  async (req, res) => {
    const c = categoryInput.parse(req.body);
    try {
      const { rows } = await query(
        'INSERT INTO categories (name, slug, description, image_url, menu_show, menu_label, menu_style, menu_background_color, menu_background_end_color, menu_text_color, menu_icon, menu_animation, menu_desktop_appearance, menu_mobile_appearance) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb) RETURNING id::text, name, slug, description, image_url AS "imageUrl", is_active AS "isActive"',
        [
          c.name,
          c.slug,
          c.description || "",
          c.imageUrl || null,
          c.menuShow || false,
          c.menuLabel || null,
          c.menuStyle || "link",
          c.menuBackgroundColor || null,
          c.menuBackgroundEndColor || null,
          c.menuTextColor || null,
          c.menuIcon || "none",
          c.menuAnimation || "none",
          JSON.stringify(c.menuDesktopAppearance || {}),
          JSON.stringify(c.menuMobileAppearance || {}),
        ],
      );
      await logAudit({
        req,
        action: "category.created",
        targetType: "category",
        targetId: rows[0].id,
        metadata: { name: c.name, slug: c.slug, hasImage: Boolean(c.imageUrl) },
      });
      res.status(201).json({ ...rows[0], productCount: 0, status: "active" });
    } catch (error) {
      if (error.code === "23505")
        return res
          .status(409)
          .json({ error: "A category with that slug already exists." });
      throw error;
    }
  },
);
router.patch(
  "/categories/:id",
  requirePermission("products.edit"),
  async (req, res) => {
    const patch = categoryInput
      .partial()
      .extend({ isActive: z.boolean().optional() })
      .parse(req.body);
    const columns = {
      name: "name",
      slug: "slug",
      description: "description",
      imageUrl: "image_url",
      isActive: "is_active",
      menuShow: "menu_show",
      menuLabel: "menu_label",
      menuStyle: "menu_style",
      menuBackgroundColor: "menu_background_color",
      menuBackgroundEndColor: "menu_background_end_color",
      menuTextColor: "menu_text_color",
      menuIcon: "menu_icon",
      menuAnimation: "menu_animation",
      menuDesktopAppearance: "menu_desktop_appearance",
      menuMobileAppearance: "menu_mobile_appearance",
    };
    const values = [];
    const assignments = [];
    for (const [key, column] of Object.entries(columns)) {
      if (patch[key] !== undefined) {
        values.push(
          key === "menuDesktopAppearance" || key === "menuMobileAppearance"
            ? JSON.stringify(patch[key])
            : patch[key],
        );
        assignments.push(
          `${column} = $${values.length}${key === "menuDesktopAppearance" || key === "menuMobileAppearance" ? "::jsonb" : ""}`,
        );
      }
    }
    if (!assignments.length)
      return res
        .status(400)
        .json({ error: "Provide a category field to update." });
    try {
      const rows = await transaction(async (client) => {
        const current = await client.query(
          "SELECT slug FROM categories WHERE id = $1 FOR UPDATE",
          [req.params.id],
        );
        if (!current.rows[0]) return [];
        const oldSlug = current.rows[0].slug;
        values.push(req.params.id);
        const updated = await client.query(
          `UPDATE categories SET ${assignments.join(", ")} WHERE id = $${values.length}
        RETURNING id::text, name, slug, description, image_url AS "imageUrl", is_active AS "isActive"`,
          values,
        );
        if (patch.slug && patch.slug !== oldSlug) {
          await client.query(
            "UPDATE products SET category = $1, updated_at = NOW() WHERE category = $2",
            [patch.slug, oldSlug],
          );
        }
        return updated.rows;
      });
      if (!rows[0])
        return res.status(404).json({ error: "Category not found." });
      await logAudit({
        req,
        action: "category.updated",
        targetType: "category",
        targetId: rows[0].id,
        metadata: {
          name: rows[0].name,
          slug: rows[0].slug,
          hasImage: Boolean(rows[0].imageUrl),
        },
      });
      res.json({
        ...rows[0],
        status: rows[0].isActive ? "active" : "disabled",
      });
    } catch (error) {
      if (error.code === "23505")
        return res
          .status(409)
          .json({ error: "A category with that slug already exists." });
      throw error;
    }
  },
);
router.delete(
  "/categories/:id",
  requirePermission("products.delete"),
  async (req, res) => {
    const result = await transaction(async (client) => {
      const { rows } = await client.query(
        "SELECT slug FROM categories WHERE id = $1 FOR UPDATE",
        [req.params.id],
      );
      if (!rows[0]) return { missing: true };
      const { rows: assigned } = await client.query(
        "SELECT count(*)::int AS count FROM products WHERE category = $1",
        [rows[0].slug],
      );
      if (assigned[0].count) return { assigned: assigned[0].count };
      await client.query("DELETE FROM categories WHERE id = $1", [
        req.params.id,
      ]);
      return { deleted: true };
    });
    if (result.missing)
      return res.status(404).json({ error: "Category not found." });
    if (result.assigned)
      return res.status(409).json({
        error: `This category is assigned to ${result.assigned} product(s). Reassign those products before deleting it.`,
      });
    await logAudit({
      req,
      action: "category.deleted",
      targetType: "category",
      targetId: req.params.id,
    });
    res.status(204).end();
  },
);
router.get(
  "/collections",
  requirePermission("products.view"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT c.id::text, c.name, c.slug, c.is_active AS "isActive", c.menu_position AS "menuPosition", c.menu_show AS "menuShow", c.menu_label AS "menuLabel", c.menu_style AS "menuStyle", c.menu_background_color AS "menuBackgroundColor", c.menu_background_end_color AS "menuBackgroundEndColor", c.menu_text_color AS "menuTextColor", c.menu_icon AS "menuIcon", c.menu_animation AS "menuAnimation", c.menu_desktop_appearance AS "menuDesktopAppearance", c.menu_mobile_appearance AS "menuMobileAppearance", count(p.id)::int AS "productCount" FROM collections c LEFT JOIN products p ON p.collection = c.slug GROUP BY c.id ORDER BY c.menu_position, c.name`,
    );
    res.json(
      rows.map((c) => ({ ...c, status: c.isActive ? "published" : "draft" })),
    );
  },
);
router.put(
  "/collections/order",
  requirePermission("products.edit"),
  asyncRoute(async (req, res) => {
    const { ids } = z
      .object({ ids: z.array(z.string().regex(/^\d+$/)).min(1).max(1000) })
      .parse(req.body);
    if (new Set(ids).size !== ids.length)
      return res
        .status(400)
        .json({ error: "The collection order contains duplicates." });
    const result = await transaction(async (client) => {
      const current = await client.query(
        "SELECT id::text FROM collections FOR UPDATE",
      );
      if (
        current.rows.length !== ids.length ||
        current.rows.some((row) => !ids.includes(row.id))
      )
        return null;
      return client.query(
        `UPDATE collections AS c SET menu_position = ordering.position * 100
      FROM unnest($1::bigint[]) WITH ORDINALITY AS ordering(id, position)
      WHERE c.id = ordering.id RETURNING c.id::text`,
        [ids],
      );
    });
    if (!result)
      return res.status(409).json({
        error:
          "Collections changed while saving the order. Reload and try again.",
      });
    await logAudit({
      req,
      action: "collection.order.updated",
      targetType: "collection",
      metadata: { count: ids.length },
    });
    res.json({ updatedCount: result.rowCount });
  }),
);
router.post(
  "/collections",
  requirePermission("products.create"),
  async (req, res) => {
    const c = collectionInput.parse(req.body);
    const { rows } = await query(
      'INSERT INTO collections (name, slug, menu_show, menu_label, menu_style, menu_background_color, menu_background_end_color, menu_text_color, menu_icon, menu_animation, menu_desktop_appearance, menu_mobile_appearance) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb) RETURNING id::text, name, slug, is_active AS "isActive"',
      [
        c.name,
        c.slug,
        c.menuShow || false,
        c.menuLabel || null,
        c.menuStyle || "link",
        c.menuBackgroundColor || null,
        c.menuBackgroundEndColor || null,
        c.menuTextColor || null,
        c.menuIcon || "none",
        c.menuAnimation || "none",
        JSON.stringify(c.menuDesktopAppearance || {}),
        JSON.stringify(c.menuMobileAppearance || {}),
      ],
    );
    await logAudit({
      req,
      action: "collection.created",
      targetType: "collection",
      targetId: rows[0].id,
      metadata: { name: c.name, slug: c.slug },
    });
    res.status(201).json({ ...rows[0], productCount: 0, status: "published" });
  },
);
router.patch(
  "/collections/:id",
  requirePermission("products.edit"),
  async (req, res) => {
    const patch = collectionInput
      .partial()
      .extend({ isActive: z.boolean().optional() })
      .parse(req.body);
    const columns = {
      name: "name",
      slug: "slug",
      isActive: "is_active",
      menuShow: "menu_show",
      menuLabel: "menu_label",
      menuStyle: "menu_style",
      menuBackgroundColor: "menu_background_color",
      menuBackgroundEndColor: "menu_background_end_color",
      menuTextColor: "menu_text_color",
      menuIcon: "menu_icon",
      menuAnimation: "menu_animation",
      menuDesktopAppearance: "menu_desktop_appearance",
      menuMobileAppearance: "menu_mobile_appearance",
    };
    const values = [];
    const assignments = [];
    for (const [key, column] of Object.entries(columns))
      if (patch[key] !== undefined) {
        values.push(
          key === "menuDesktopAppearance" || key === "menuMobileAppearance"
            ? JSON.stringify(patch[key])
            : patch[key],
        );
        assignments.push(
          `${column} = $${values.length}${key === "menuDesktopAppearance" || key === "menuMobileAppearance" ? "::jsonb" : ""}`,
        );
      }
    if (!assignments.length)
      return res
        .status(400)
        .json({ error: "Provide a collection field to update." });
    try {
      const rows = await transaction(async (client) => {
        const current = await client.query(
          "SELECT slug FROM collections WHERE id = $1 FOR UPDATE",
          [req.params.id],
        );
        if (!current.rows[0]) return [];
        const oldSlug = current.rows[0].slug;
        values.push(req.params.id);
        const updated = await client.query(
          `UPDATE collections SET ${assignments.join(", ")} WHERE id = $${values.length}
        RETURNING id::text, name, slug, is_active AS "isActive", menu_show AS "menuShow", menu_label AS "menuLabel", menu_style AS "menuStyle", menu_background_color AS "menuBackgroundColor", menu_background_end_color AS "menuBackgroundEndColor", menu_text_color AS "menuTextColor", menu_icon AS "menuIcon", menu_animation AS "menuAnimation", menu_desktop_appearance AS "menuDesktopAppearance", menu_mobile_appearance AS "menuMobileAppearance"`,
          values,
        );
        if (patch.slug && patch.slug !== oldSlug) {
          await client.query(
            "UPDATE products SET collection = $1, updated_at = NOW() WHERE collection = $2",
            [patch.slug, oldSlug],
          );
        }
        return updated.rows;
      });
      if (!rows[0])
        return res.status(404).json({ error: "Collection not found." });
      await logAudit({
        req,
        action: "collection.updated",
        targetType: "collection",
        targetId: rows[0].id,
        metadata: {
          name: rows[0].name,
          slug: rows[0].slug,
          menuShow: rows[0].menuShow,
        },
      });
      res.json({
        ...rows[0],
        status: rows[0].isActive ? "published" : "draft",
      });
    } catch (error) {
      if (error.code === "23505")
        return res
          .status(409)
          .json({ error: "A collection with that slug already exists." });
      throw error;
    }
  },
);
router.delete(
  "/collections/:id",
  requirePermission("products.delete"),
  async (req, res) => {
    const result = await transaction(async (client) => {
      const { rows } = await client.query(
        "SELECT slug FROM collections WHERE id = $1 FOR UPDATE",
        [req.params.id],
      );
      if (!rows[0]) return { missing: true };
      const { rows: assigned } = await client.query(
        "SELECT count(*)::int AS count FROM products WHERE collection = $1",
        [rows[0].slug],
      );
      if (assigned[0].count) return { assigned: assigned[0].count };
      await client.query("DELETE FROM collections WHERE id = $1", [
        req.params.id,
      ]);
      return { deleted: true };
    });
    if (result.missing)
      return res.status(404).json({ error: "Collection not found." });
    if (result.assigned)
      return res.status(409).json({
        error: `This collection is assigned to ${result.assigned} product(s). Remove those assignments before deleting it.`,
      });
    await logAudit({
      req,
      action: "collection.deleted",
      targetType: "collection",
      targetId: req.params.id,
    });
    res.status(204).end();
  },
);
router.patch(
  "/collections/:id/products",
  requirePermission("products.edit"),
  asyncRoute(async (req, res) => {
    const input = z
      .object({ productIds: z.array(z.string().regex(/^\d+$/)).max(3500) })
      .parse(req.body);
    const collection = await query(
      "SELECT slug FROM collections WHERE id = $1",
      [req.params.id],
    );
    if (!collection.rows[0])
      return res.status(404).json({ error: "Collection not found." });
    const { rows } = await query(
      `UPDATE products
    SET collection = CASE WHEN id = ANY($2::bigint[]) THEN $1 ELSE NULL END, updated_at = NOW()
    WHERE collection = $1 OR id = ANY($2::bigint[])
    RETURNING id::text`,
      [collection.rows[0].slug, input.productIds],
    );
    await logAudit({
      req,
      action: "collection.products.updated",
      targetType: "collection",
      targetId: req.params.id,
      metadata: {
        assignedCount: input.productIds.length,
        changedCount: rows.length,
      },
    });
    res.json({ updatedCount: rows.length });
  }),
);
router.post(
  "/products",
  requirePermission("products.create"),
  async (req, res) => {
    const p = productPayload(productInput.parse(req.body));
    try {
      const { rows } = await transaction(async (client) => {
        await validateBundleComponents(client, p.metadata.bundle);
        return client.query(
          `INSERT INTO products (slug,name,description,price_cents,category,collection,images,colors,sizes,inventory,is_active,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12::jsonb) RETURNING ${columns}`,
          [
            p.slug,
            p.name,
            p.description,
            p.priceCents,
            p.category,
            p.collection,
            JSON.stringify(p.images),
            JSON.stringify(p.colors),
            JSON.stringify(p.sizes),
            p.inventory,
            p.isActive,
            JSON.stringify(p.metadata),
          ],
        );
      });
      res.status(201).json(
        toAdminProduct(rows[0], {
          includeCost: hasPermission(req.user.role, "analytics.view"),
        }),
      );
    } catch (error) {
      if (error.code === "23505")
        return res
          .status(409)
          .json({ error: "A product with that slug already exists." });
      throw error;
    }
  },
);
router.patch(
  "/products/:id",
  requirePermission("products.edit"),
  async (req, res) => {
    const patch = productFields.partial().parse(req.body);
    const updated = await transaction(async (client) => {
      const existing = await client.query(
        `SELECT ${columns} FROM products WHERE id = $1 FOR UPDATE`,
        [req.params.id],
      );
      if (!existing.rows[0]) return null;
      const current = toAdminProduct(existing.rows[0], {
        includeCost: hasPermission(req.user.role, "analytics.view"),
      });
      const merged = { ...current, ...patch }; // The public product includes both EGP and cents; drop the stale counterpart when either is explicitly changed.
      if (patch.priceCents !== undefined && patch.price === undefined)
        merged.price = undefined;
      else merged.priceCents = undefined;
      // Stock belongs to the Inventory workflow. Preserve live values in SQL
      // so a stale product form cannot overwrite recent sales.
      delete merged.inventory;
      delete merged.inventoryByVariant;
      const p = productPayload(productInput.parse(merged));
      await validateBundleComponents(client, p.metadata.bundle, current.id);
      delete p.metadata.inventory;
      delete p.metadata.inventoryByVariant;
      const oldVariantStock = current.inventoryByVariant || {};
      const colors = p.colors.length ? p.colors : ["Default"];
      const sizes = p.sizes.length ? p.sizes : ["One Size"];
      const inventoryByVariant = Object.fromEntries(
        colors.flatMap((color) =>
          sizes.map((size) => [
            `${color}::${size}`,
            Math.max(0, Number(oldVariantStock[`${color}::${size}`]) || 0),
          ]),
        ),
      );
      const inventory = Object.fromEntries(
        sizes.map((size) => [
          size,
          Object.entries(inventoryByVariant)
            .filter(([key]) => key.endsWith(`::${size}`))
            .reduce((sum, [, amount]) => sum + amount, 0),
        ]),
      );
      const totalInventory = Object.values(inventory).reduce(
        (sum, amount) => sum + amount,
        0,
      );
      const { rows } = await client.query(
        `UPDATE products SET slug=$1,name=$2,description=$3,price_cents=$4,category=$5,collection=$6,images=$7::jsonb,colors=$8::jsonb,sizes=$9::jsonb,is_active=$10,inventory=$11,
       metadata = (COALESCE(metadata, '{}'::jsonb) - 'inventory' - 'inventoryByVariant') || $12::jsonb || jsonb_build_object(
         'inventory', $13::jsonb, 'inventoryByVariant', $14::jsonb
       ), updated_at=NOW() WHERE id=$15 RETURNING ${columns}`,
        [
          p.slug,
          p.name,
          p.description,
          p.priceCents,
          p.category,
          p.collection,
          JSON.stringify(p.images),
          JSON.stringify(p.colors),
          JSON.stringify(p.sizes),
          p.isActive,
          totalInventory,
          JSON.stringify(p.metadata),
          JSON.stringify(inventory),
          JSON.stringify(inventoryByVariant),
          req.params.id,
        ],
      );
      return rows[0];
    });
    if (!updated) return res.status(404).json({ error: "Product not found." });
    res.json(
      toAdminProduct(updated, {
        includeCost: hasPermission(req.user.role, "analytics.view"),
      }),
    );
  },
);
router.get(
  "/inventory/history",
  requirePermission("inventory.view"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT a.product_id::text AS "productId", a.size, a.change, a.reason, a.created_at AS "createdAt", u.name AS "actorName" FROM inventory_adjustments a LEFT JOIN users u ON u.id = a.actor_user_id ORDER BY a.created_at DESC LIMIT 2000`,
    );
    res.json(rows);
  },
);
router.post(
  "/inventory/:productId/:size/adjust",
  requirePermission("inventory.adjust"),
  async (req, res) => {
    const input = z
      .object({
        change: z
          .number()
          .int()
          .min(-100000)
          .max(100000)
          .refine((value) => value !== 0),
        color: z
          .string()
          .max(60)
          .refine((value) => !value.includes("::"), "Color cannot contain ::")
          .optional(),
        reason: z.string().trim().min(2).max(240),
      })
      .parse(req.body);
    const size = z.string().min(1).max(20).parse(req.params.size);
    const color = input.color || "Default";
    const variantKey = `${color}::${size}`;
    const result = await transaction(async (client) => {
      const existing = await client.query(
        `SELECT inventory, colors, sizes, metadata->'inventoryByVariant' AS "stockByVariant",
      CASE WHEN metadata->'inventory' IS NULL OR metadata->'inventory' = '{}'::jsonb
      THEN jsonb_build_object('One Size', inventory) ELSE metadata->'inventory' END AS "stockBySize"
      FROM products WHERE id = $1 FOR UPDATE`,
        [req.params.productId],
      );
      if (!existing.rows[0]) return null;
      const stockBySize = existing.rows[0].stockBySize || {};
      let stockByVariant = existing.rows[0].stockByVariant || {};
      if (!Object.keys(stockByVariant).length) {
        const legacyColors = existing.rows[0].colors?.length
          ? existing.rows[0].colors
          : ["Default"];
        const legacySizes = existing.rows[0].sizes?.length
          ? existing.rows[0].sizes
          : Object.keys(stockBySize);
        stockByVariant = Object.fromEntries(
          legacyColors.flatMap((legacyColor, index) =>
            legacySizes.map((legacySize) => [
              `${legacyColor}::${legacySize}`,
              index === 0 ? Number(stockBySize[legacySize] || 0) : 0,
            ]),
          ),
        );
      }
      const tracked = stockByVariant;
      const key = variantKey;
      if (!(key in tracked))
        return { error: "This color and size do not exist for the product." };
      const currentStock = Number(tracked[key]) || 0;
      const actualChange =
        input.change < 0 ? Math.max(input.change, -currentStock) : input.change;
      if (actualChange === 0)
        return { error: "This size has no stock left to remove." };
      const newStock = currentStock + actualChange;
      tracked[key] = newStock;
      stockBySize[size] = Object.entries(stockByVariant)
        .filter(([variant]) => variant.endsWith(`::${size}`))
        .reduce((sum, [, value]) => sum + Math.max(0, Number(value) || 0), 0);
      const totalStock = Object.values(tracked).reduce(
        (sum, value) => sum + Math.max(0, Number(value) || 0),
        0,
      );
      await client.query(
        `UPDATE products SET inventory = $2,
      metadata = jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{inventory}', $3::jsonb, true), '{inventoryByVariant}', $4::jsonb, true), updated_at = NOW()
      WHERE id = $1`,
        [
          req.params.productId,
          totalStock,
          JSON.stringify(stockBySize),
          JSON.stringify(stockByVariant),
        ],
      );
      await client.query(
        "INSERT INTO inventory_adjustments (product_id, size, change, reason, actor_user_id) VALUES ($1, $2, $3, $4, $5)",
        [
          req.params.productId,
          variantKey,
          actualChange,
          input.reason,
          req.user.sub,
        ],
      );
      return { stock: newStock, change: actualChange };
    });
    if (result === null)
      return res.status(404).json({ error: "Product size was not found." });
    if (result.error) return res.status(400).json(result);
    await logAudit({
      req,
      action: "inventory.adjusted",
      targetType: "product",
      targetId: req.params.productId,
      metadata: { color, size, change: result.change, reason: input.reason },
    });
    res.json({ stock: result.stock, change: result.change });
  },
);
router.delete(
  "/products/:id",
  requirePermission("products.delete"),
  async (req, res) => {
    const setReference = await query(
      `SELECT id FROM products WHERE id <> $1 AND (
        metadata->'bundle'->>'crewneckProductId' = $1::text OR
        metadata->'bundle'->>'sweatpantsProductId' = $1::text
      ) LIMIT 1`,
      [req.params.id],
    );
    if (setReference.rowCount)
      return res.status(409).json({
        error:
          "This product is used by a set. Remove it from the set or unpublish the set before deleting it.",
      });
    let result;
    try {
      result = await query("DELETE FROM products WHERE id = $1", [
        req.params.id,
      ]);
    } catch (error) {
      if (error.code === "23503")
        return res.status(409).json({
          error:
            "This product appears in order history and cannot be deleted. Unpublish it to remove it from the storefront.",
        });
      throw error;
    }
    if (!result.rowCount)
      return res.status(404).json({ error: "Product not found." });
    await logAudit({
      req,
      action: "product.deleted",
      targetType: "product",
      targetId: req.params.id,
    });
    res.status(204).end();
  },
);

// --- Administrator accounts (staff/manager/admin/super_admin) ---
const adminUserCreateInput = z.object({
  name: z.string().min(2).max(100),
  email: z
    .string()
    .email()
    .max(254)
    .transform((v) => v.toLowerCase().trim()),
  role: z.enum(["staff", "manager", "admin", "super_admin"]),
});

router.get(
  "/admin-users",
  requirePermission("admins.view"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT u.id::text, u.email, u.name, u.role, u.is_active AS "isActive", u.created_at AS "createdAt",
        EXISTS (SELECT 1 FROM admin_login_ip_blocks b WHERE b.user_id = u.id AND b.blocked_until > NOW()) AS "networkBlocked",
        u.totp_enabled_at IS NOT NULL AS "mfaEnabled"
       FROM users u WHERE u.role = ANY($1) ORDER BY u.created_at DESC`,
      [MANAGEABLE_ROLES],
    );
    res.json(rows);
  },
);

router.post(
  "/admin-users/:id/disable-mfa",
  requirePermission("admins.manage"),
  asyncRoute(async (req, res) => {
    if (String(req.user.sub) === String(req.params.id)) {
      return res.status(400).json({ error: "You cannot disable 2FA on your own account here." });
    }
    const { rows: targets } = await query(
      "SELECT id::text FROM users WHERE id = $1 AND role = ANY($2)",
      [req.params.id, MANAGEABLE_ROLES],
    );
    if (!targets[0]) return res.status(404).json({ error: "Administrator not found." });
    const { rows: updated } = await query(
      `UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL,
        totp_recovery_codes = '[]'::jsonb, totp_pending_secret_enc = NULL,
        totp_pending_expires_at = NULL, totp_last_step = -1, admin_mfa_exempt = true,
        session_version = session_version + 1
       WHERE id = $1 AND role = ANY($2) AND totp_enabled_at IS NOT NULL
       RETURNING id::text`,
      [req.params.id, MANAGEABLE_ROLES],
    );
    if (!updated[0]) {
      return res.status(409).json({ error: "Two-factor authentication is not enabled for this admin." });
    }
    await logAudit({
      req,
      action: "admin_user.mfa_disabled_by_admin",
      targetType: "user",
      targetId: req.params.id,
    });
    res.json({ success: true });
  }),
);

router.post(
  "/admin-users/:id/unblock-network",
  requirePermission("admins.manage"),
  asyncRoute(async (req, res) => {
    const { rows } = await query(
      "SELECT id::text FROM users WHERE id = $1 AND role = ANY($2)",
      [req.params.id, MANAGEABLE_ROLES],
    );
    if (!rows[0]) return res.status(404).json({ error: "Administrator not found." });
    const cleared = await clearAdminNetworkBlocks(req.params.id);
    await logAudit({
      req,
      action: "admin_user.network_unblocked",
      targetType: "user",
      targetId: req.params.id,
      metadata: { clearedBlocks: cleared },
    });
    res.json({ success: true, clearedBlocks: cleared });
  }),
);

router.post(
  "/admin-users",
  requirePermission("admins.manage"),
  asyncRoute(async (req, res) => {
    const input = adminUserCreateInput.parse(req.body);
    if (input.role === "super_admin" && req.user.role !== "super_admin") {
      await logAudit({
        req,
        action: "admin_user.super_admin_creation_denied",
        targetType: "user",
        metadata: { email: input.email },
      });
      return res
        .status(403)
        .json({ error: "Only a Super Admin can create another Super Admin." });
    }
    // The account starts with an unusable random password. The only way to
    // sign in is to set a real one via the emailed setup link — the same
    // token-based flow used for password resets.
    const randomPassword = crypto.randomBytes(24).toString("hex");
    const passwordHash = await bcrypt.hash(randomPassword, 12);
    try {
      const token = crypto.randomBytes(32).toString("hex");
      const hash = crypto.createHash("sha256").update(token).digest("hex");
      const createdUser = await transaction(async (client) => {
        const { rows } = await client.query(
          'INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id::text, email, name, role, is_active AS "isActive", created_at AS "createdAt"',
          [input.email, input.name, passwordHash, input.role],
        );
        await client.query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '24 hours')`,
          [rows[0].id, hash],
        );
        return rows[0];
      });
      const baseUrl = adminPublicOrigin();
      try {
        await sendAdminWelcome({
          to: createdUser.email,
          name: createdUser.name,
          resetUrl: `${baseUrl}/login.html?reset=${token}`,
        });
      } catch (error) {
        await transaction(async (client) => {
          await client.query(
            "DELETE FROM password_reset_tokens WHERE user_id = $1",
            [createdUser.id],
          );
          await client.query("DELETE FROM users WHERE id = $1 AND role = $2", [
            createdUser.id,
            input.role,
          ]);
        });
        await logAudit({
          req,
          action: "admin_user.invite_failed",
          targetType: "user",
          targetId: createdUser.id,
          metadata: { role: input.role },
        });
        console.error("Administrator invitation email failed:", error);
        return res.status(503).json({
          error:
            "The setup email could not be sent, so no administrator account was created. Check email settings and retry.",
        });
      }
      await logAudit({
        req,
        action: "admin_user.created",
        targetType: "user",
        targetId: createdUser.id,
        metadata: { email: input.email, role: input.role },
      });
      res.status(201).json(createdUser);
    } catch (error) {
      if (error.code === "23505")
        return res
          .status(409)
          .json({ error: "An account already exists for this email." });
      throw error;
    }
  }),
);

router.patch(
  "/admin-users/:id",
  requirePermission("admins.manage"),
  asyncRoute(async (req, res) => {
    const isActive = z.boolean().parse(req.body?.isActive);
    const outcome = await transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1)", [
        SUPER_ADMIN_GUARD_LOCK,
      ]);
      const { rows: targets } = await client.query(
        'SELECT id::text, role, is_active AS "isActive" FROM users WHERE id = $1 AND role = ANY($2) FOR UPDATE',
        [req.params.id, MANAGEABLE_ROLES],
      );
      const target = targets[0];
      if (!target) return { missing: true };
      if (String(req.user.sub) === req.params.id) return { self: true };
      if (!isActive && target.role === "super_admin" && target.isActive) {
        const { rows } = await client.query(
          `SELECT count(*)::int AS n FROM users WHERE role = 'super_admin' AND is_active = true AND id <> $1`,
          [req.params.id],
        );
        if (rows[0].n === 0) return { lastSuperAdmin: true };
      }
      const { rows } = await client.query(
        `UPDATE users SET is_active = $1, session_version = session_version + CASE WHEN is_active IS DISTINCT FROM $1 THEN 1 ELSE 0 END WHERE id = $2 AND role = ANY($3) RETURNING id::text, is_active AS "isActive"`,
        [isActive, req.params.id, MANAGEABLE_ROLES],
      );
      return { user: rows[0] };
    });
    if (outcome.missing)
      return res.status(404).json({ error: "Administrator not found." });
    if (outcome.self)
      return res
        .status(400)
        .json({ error: "You cannot change your own account status." });
    if (outcome.lastSuperAdmin)
      return res
        .status(400)
        .json({ error: "At least one active Super Admin must remain." });
    await logAudit({
      req,
      action: isActive ? "admin_user.enabled" : "admin_user.disabled",
      targetType: "user",
      targetId: req.params.id,
    });
    res.json(outcome.user);
  }),
);

router.delete(
  "/admin-users/:id",
  requirePermission("admins.manage"),
  asyncRoute(async (req, res) => {
    const outcome = await transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1)", [
        SUPER_ADMIN_GUARD_LOCK,
      ]);
      const { rows: targets } = await client.query(
        'SELECT id::text, role, is_active AS "isActive" FROM users WHERE id = $1 AND role = ANY($2) FOR UPDATE',
        [req.params.id, MANAGEABLE_ROLES],
      );
      const target = targets[0];
      if (!target) return { missing: true };
      if (String(req.user.sub) === req.params.id) return { self: true };
      if (target.role === "super_admin" && target.isActive) {
        const { rows } = await client.query(
          `SELECT count(*)::int AS n FROM users WHERE role = 'super_admin' AND is_active = true AND id <> $1`,
          [req.params.id],
        );
        if (rows[0].n === 0) return { lastSuperAdmin: true };
      }
      await client.query("DELETE FROM users WHERE id = $1 AND role = ANY($2)", [
        req.params.id,
        MANAGEABLE_ROLES,
      ]);
      return { deleted: true };
    });
    if (outcome.missing)
      return res.status(404).json({ error: "Administrator not found." });
    if (outcome.self)
      return res
        .status(400)
        .json({ error: "You cannot delete your own account." });
    if (outcome.lastSuperAdmin)
      return res
        .status(400)
        .json({ error: "At least one active Super Admin must remain." });
    await logAudit({
      req,
      action: "admin_user.deleted",
      targetType: "user",
      targetId: req.params.id,
    });
    res.status(204).end();
  }),
);

// --- Audit log ---
router.get("/audit-logs", requirePermission("audit.view"), async (req, res) => {
  const { rows } = await query(
    `SELECT a.id::text, a.actor_email AS "actorEmail", u.name AS "actorName", u.role AS "actorRole", a.action, a.target_type AS "targetType", a.target_id AS "targetId", a.metadata, a.ip, a.created_at AS "createdAt" FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id ORDER BY a.created_at DESC LIMIT 200`,
  );
  res.json(rows);
});
// --- Contact messages ---
router.get(
  "/messages",
  requirePermission("customers.view"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT id::text, name, email, message, is_read AS "isRead", created_at AS "createdAt" FROM contact_messages ORDER BY created_at DESC LIMIT 200`,
    );
    res.json(rows);
  },
);
router.get(
  "/newsletter-subscribers",
  requirePermission("content.manage"),
  async (req, res) => {
    const { rows } =
      await query(`SELECT id::text, email, confirmed_at AS "confirmedAt", consented_at AS "consentedAt"
    FROM newsletter_subscribers WHERE confirmed_at IS NOT NULL AND unsubscribed_at IS NULL
    ORDER BY confirmed_at DESC LIMIT 5000`);
    res.json(rows);
  },
);
router.patch(
  "/messages/:id",
  requirePermission("customers.view"),
  async (req, res) => {
    const isRead = z.boolean().parse(req.body?.isRead);
    const { rows } = await query(
      'UPDATE contact_messages SET is_read = $1 WHERE id = $2 RETURNING id::text, is_read AS "isRead"',
      [isRead, req.params.id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Message not found." });
    res.json(rows[0]);
  },
);
router.delete(
  "/messages/:id",
  requirePermission("customers.edit"),
  async (req, res) => {
    const result = await query("DELETE FROM contact_messages WHERE id = $1", [
      req.params.id,
    ]);
    if (!result.rowCount)
      return res.status(404).json({ error: "Message not found." });
    res.status(204).end();
  },
);

// --- Customers (registered and guest purchasers) ---
router.get(
  "/customers",
  requirePermission("customers.view"),
  async (req, res) => {
    const page = z.coerce
      .number()
      .int()
      .min(1)
      .max(1000000)
      .default(1)
      .parse(req.query.page);
    const perPage = z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .default(50)
      .parse(req.query.perPage);
    const search = z
      .string()
      .trim()
      .max(100)
      .default("")
      .parse(req.query.search || "");
    const status = z
      .enum(["active", "disabled", "guest"])
      .or(z.literal(""))
      .default("")
      .parse(req.query.status || "");
    const sort = z
      .enum(["recent", "spent-desc", "orders-desc"])
      .default("recent")
      .parse(req.query.sort || "recent");
    const escapedSearch = search.replace(
      /[\\%_]/g,
      (character) => `\\${character}`,
    );
    const { rows } = await query(
      `WITH registered_orders AS (
  SELECT user_id, count(*) FILTER (WHERE status <> 'cancelled')::int AS "orderCount",
    max(created_at) FILTER (WHERE status <> 'cancelled') AS "lastOrder",
    coalesce(sum(total_cents) FILTER (WHERE payment_status = 'paid' AND status <> 'cancelled' AND payment_status <> 'refunded'), 0)::bigint AS "totalSpentCents"
  FROM orders WHERE user_id IS NOT NULL GROUP BY user_id
), latest_order_phone AS (
  SELECT DISTINCT ON (user_id) user_id, nullif(btrim(shipping_address->>'phone'), '') AS phone
  FROM orders WHERE user_id IS NOT NULL AND nullif(btrim(shipping_address->>'phone'), '') IS NOT NULL
  ORDER BY user_id, created_at DESC, id DESC
), latest_address_phone AS (
  SELECT DISTINCT ON (user_id) user_id, nullif(btrim(phone), '') AS phone
  FROM addresses WHERE nullif(btrim(phone), '') IS NOT NULL
  ORDER BY user_id, is_default DESC, created_at DESC, id DESC
), registered AS (
  SELECT u.id::text, u.name, u.email, u.is_active AS "isActive", u.created_at AS "createdAt",
    false AS "isGuest", coalesce(op.phone, ap.phone) AS phone,
    coalesce(o."orderCount", 0) AS "orderCount", o."lastOrder",
    coalesce(o."totalSpentCents", 0)::bigint AS "totalSpentCents",
    count(*) OVER (PARTITION BY lower(btrim(u.email)))::int AS "matchingEmailAccounts"
  FROM users u
  LEFT JOIN registered_orders o ON o.user_id = u.id
  LEFT JOIN latest_order_phone op ON op.user_id = u.id
  LEFT JOIN latest_address_phone ap ON ap.user_id = u.id
  WHERE u.role = 'customer'
), guests AS (
  SELECT ('guest:' || md5(lower(btrim(o.shipping_address->>'email')))) AS id,
    coalesce((array_agg(nullif(btrim(o.shipping_address->>'name'), '') ORDER BY o.created_at DESC) FILTER (WHERE nullif(btrim(o.shipping_address->>'name'), '') IS NOT NULL))[1], 'Guest customer') AS name,
    lower(btrim(o.shipping_address->>'email')) AS email, true AS "isActive",
    min(o.created_at) AS "createdAt", true AS "isGuest",
    (array_agg(nullif(btrim(o.shipping_address->>'phone'), '') ORDER BY o.created_at DESC) FILTER (WHERE nullif(btrim(o.shipping_address->>'phone'), '') IS NOT NULL))[1] AS phone,
    count(*) FILTER (WHERE o.status <> 'cancelled')::int AS "orderCount",
    max(o.created_at) FILTER (WHERE o.status <> 'cancelled') AS "lastOrder",
    coalesce(sum(o.total_cents) FILTER (WHERE o.payment_status = 'paid' AND o.status <> 'cancelled'), 0)::bigint AS "totalSpentCents",
    1::int AS "matchingEmailAccounts"
  FROM orders o
  WHERE o.user_id IS NULL AND nullif(btrim(o.shipping_address->>'email'), '') IS NOT NULL
  GROUP BY lower(btrim(o.shipping_address->>'email'))
), customers AS (
  SELECT * FROM registered UNION ALL SELECT * FROM guests
)
SELECT customers.*, count(*) OVER()::int AS "totalCount"
FROM customers
WHERE ($1 = '' OR name ILIKE '%' || $1 || '%' ESCAPE E'\\\\' OR email ILIKE '%' || $1 || '%' ESCAPE E'\\\\')
  AND ($2 = '' OR CASE WHEN "isGuest" THEN 'guest' WHEN "isActive" THEN 'active' ELSE 'disabled' END = $2)
ORDER BY
  CASE WHEN $3 = 'recent' THEN coalesce("lastOrder", "createdAt") END DESC NULLS LAST,
  CASE WHEN $3 = 'spent-desc' THEN "totalSpentCents" END DESC,
  CASE WHEN $3 = 'orders-desc' THEN "orderCount" END DESC,
  id
LIMIT $4 OFFSET $5`,
      [escapedSearch, status, sort, perPage, (page - 1) * perPage],
    );
    res.json({ items: rows, total: rows[0]?.totalCount || 0, page, perPage });
  },
);
router.get(
  "/customers/:id",
  requirePermission("customers.view"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT id::text, name, email, is_active AS "isActive", created_at AS "createdAt" FROM users WHERE id = $1 AND role = 'customer'`,
      [req.params.id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Customer not found." });
    const { rows: orders } = await query(
      `WITH customer_orders AS (
      SELECT id, status, payment_status, payment_method, total_cents, created_at, shipping_address
      FROM orders WHERE user_id = $1
    ), item_totals AS (
      SELECT i.order_id, sum(i.quantity)::int AS "itemCount"
      FROM order_items i JOIN customer_orders o ON o.id = i.order_id
      GROUP BY i.order_id
    )
    SELECT o.id::text, o.status, o.payment_status AS "paymentStatus", o.payment_method AS "paymentMethod", o.total_cents AS "totalCents", o.created_at AS "createdAt", o.shipping_address AS "shippingAddress",
      coalesce(item_totals."itemCount", 0) AS "itemCount"
    FROM customer_orders o LEFT JOIN item_totals ON item_totals.order_id = o.id
    ORDER BY o.created_at DESC`,
      [req.params.id],
    );
    const { rows: addresses } = await query(
      `SELECT id::text, label, name, phone, address1, city, country, postal_code AS "postalCode", is_default AS "isDefault" FROM addresses WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC`,
      [req.params.id],
    );
    res.json({ ...rows[0], orders, addresses });
  },
);
router.patch(
  "/customers/:id",
  requirePermission("customers.disable"),
  async (req, res) => {
    const isActive = z.boolean().parse(req.body?.isActive);
    const { rows } = await query(
      `UPDATE users SET is_active = $1, session_version = session_version + CASE WHEN is_active IS DISTINCT FROM $1 THEN 1 ELSE 0 END WHERE id = $2 AND role = 'customer' RETURNING id::text, is_active AS "isActive"`,
      [isActive, req.params.id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Customer not found." });
    await logAudit({
      req,
      action: isActive ? "customer.enabled" : "customer.disabled",
      targetType: "user",
      targetId: req.params.id,
    });
    res.json(rows[0]);
  },
);

// --- Discounts ---
const discountInput = z
  .object({
    code: z
      .string()
      .min(2)
      .max(40)
      .transform((v) => v.toUpperCase().trim())
      .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9_-]{1,39}$/)),
    type: z.enum(["percent", "fixed"]),
    value: z.coerce.number().int().positive(),
    minSubtotal: z.coerce.number().min(0).default(0),
    usageLimit: z.coerce.number().int().positive().optional(),
    expiresAt: z.string().datetime().optional().or(z.literal("")),
  })
  .superRefine((discount, context) => {
    if (discount.type === "percent" && discount.value > 100) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["value"],
        message: "Percentage discounts cannot be greater than 100.",
      });
    }
  });
router.get(
  "/discounts",
  requirePermission("discounts.manage"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT id::text, code, type, value, min_subtotal_cents AS "minSubtotalCents", usage_limit AS "usageLimit", used_count AS "usedCount", is_active AS "isActive", expires_at AS "expiresAt", created_at AS "createdAt" FROM discounts ORDER BY created_at DESC`,
    );
    res.json(rows);
  },
);
router.post(
  "/discounts",
  requirePermission("discounts.manage"),
  async (req, res) => {
    const d = discountInput.parse(req.body);
    try {
      const { rows } = await query(
        'INSERT INTO discounts (code, type, value, min_subtotal_cents, usage_limit, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id::text, code, type, value, min_subtotal_cents AS "minSubtotalCents", usage_limit AS "usageLimit", used_count AS "usedCount", is_active AS "isActive", expires_at AS "expiresAt"',
        [
          d.code,
          d.type,
          d.value,
          Math.round(d.minSubtotal * 100),
          d.usageLimit || null,
          d.expiresAt || null,
        ],
      );
      await logAudit({
        req,
        action: "discount.created",
        targetType: "discount",
        targetId: rows[0].id,
        metadata: { code: d.code },
      });
      res.status(201).json(rows[0]);
    } catch (error) {
      if (error.code === "23505")
        return res
          .status(409)
          .json({ error: "A discount code with that code already exists." });
      throw error;
    }
  },
);
router.patch(
  "/discounts/:id",
  requirePermission("discounts.manage"),
  async (req, res) => {
    const isActive = z.boolean().parse(req.body?.isActive);
    const { rows } = await query(
      'UPDATE discounts SET is_active = $1 WHERE id = $2 RETURNING id::text, is_active AS "isActive"',
      [isActive, req.params.id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Discount not found." });
    res.json(rows[0]);
  },
);
router.delete(
  "/discounts/:id",
  requirePermission("discounts.manage"),
  async (req, res) => {
    const result = await query("DELETE FROM discounts WHERE id = $1", [
      req.params.id,
    ]);
    if (!result.rowCount)
      return res.status(404).json({ error: "Discount not found." });
    await logAudit({
      req,
      action: "discount.deleted",
      targetType: "discount",
      targetId: req.params.id,
    });
    res.status(204).end();
  },
);

// --- Store settings ---
const settingsInput = z.object({
  storeName: z.string().min(1).max(100).optional(),
  supportEmail: z.string().email().max(254).optional(),
  logoUrl: z.string().trim().min(1).max(1000).refine((value) => /^https:\/\//i.test(value) || /^assets\/[a-z0-9_./% -]+$/i.test(value), { message: "Use an HTTPS image URL or a store asset path." }).optional(),
  sizeAdvisorFields: z.object({
    height: z.object({ enabled: z.boolean(), label: z.string().trim().min(1).max(60), placeholder: z.string().trim().max(80) }),
    weight: z.object({ enabled: z.boolean(), label: z.string().trim().min(1).max(60), placeholder: z.string().trim().max(80) }),
  }).optional(),
  currency: z.string().min(2).max(10).optional(),
  standardShipping: z.coerce.number().min(0).optional(),
  expressShipping: z.coerce.number().min(0).optional(),
  freeShippingThreshold: z.coerce.number().min(0).optional(),
  onlinePaymentEnabled: z.boolean().optional(),
  instapayEnabled: z.boolean().optional(),
  instapayRecipient: z.string().trim().max(200).optional(),
  instapayWhatsappPhone: z
    .string()
    .trim()
    .max(30)
    .refine((value) => {
      const compact = value.replace(/[\s().-]/g, "");
      return (
        compact === "" ||
        /^(?:\+?[1-9]\d{7,14}|00[1-9]\d{7,14}|01[0125]\d{8})$/.test(compact)
      );
    })
    .optional(),
  announcementEnabled: z.boolean().optional(),
  announcementText: z.string().trim().min(1).max(240).optional(),
  announcementBackgroundColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  announcementTextColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  announcementPattern: z
    .enum([
      "solid",
      "stripes",
      "dots",
      "checker",
      "waves",
      "diagonal",
      "grid",
      "bars",
      "confetti",
      "glow",
    ])
    .optional(),
  announcementTheme: z
    .enum([
      "midnight",
      "cream",
      "citrus",
      "rose",
      "ocean",
      "lavender",
      "forest",
      "mono",
      "custom",
    ])
    .optional(),
  announcementSpeedSeconds: z.coerce.number().int().min(6).max(60).optional(),
  signupOfferEnabled: z.boolean().optional(),
  signupOfferDelaySeconds: z.coerce.number().int().min(1).max(120).optional(),
  signupOfferTitle: z.string().trim().min(1).max(120).optional(),
  signupOfferText: z.string().trim().min(1).max(300).optional(),
  shippingLocations: z
    .array(
      z.object({
        id: z.string().min(1).max(60),
        name: z.string().trim().min(2).max(100),
        standard: z.coerce.number().min(0).max(21474836.47),
        express: z.coerce.number().min(0).max(21474836.47),
      }),
    )
    .max(100)
    .superRefine((locations, context) => {
      const ids = new Set();
      for (const [index, location] of locations.entries()) {
        if (ids.has(location.id))
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index, "id"],
            message: "Delivery location IDs must be unique.",
          });
        ids.add(location.id);
      }
    })
    .optional(),
});
router.get(
  "/settings",
  requirePermission("settings.view"),
  async (req, res) => {
    const { rows } = await query(
      `SELECT store_name AS "storeName", support_email AS "supportEmail", logo_url AS "logoUrl", size_advisor_fields AS "sizeAdvisorFields", currency, standard_shipping_cents AS "standardShippingCents", express_shipping_cents AS "expressShippingCents", free_shipping_threshold_cents AS "freeShippingThresholdCents", shipping_locations AS "shippingLocations", online_payment_enabled AS "onlinePaymentEnabled", instapay_enabled AS "instapayEnabled", instapay_recipient AS "instapayRecipient", instapay_whatsapp_phone AS "instapayWhatsappPhone", announcement_enabled AS "announcementEnabled", announcement_text AS "announcementText", announcement_background_color AS "announcementBackgroundColor", announcement_text_color AS "announcementTextColor", announcement_pattern AS "announcementPattern", announcement_theme AS "announcementTheme", announcement_speed_seconds AS "announcementSpeedSeconds", signup_offer_enabled AS "signupOfferEnabled", signup_offer_delay_seconds AS "signupOfferDelaySeconds", signup_offer_title AS "signupOfferTitle", signup_offer_text AS "signupOfferText" FROM store_settings WHERE id = 1`,
    );
    res
      .set("Cache-Control", "no-store")
      .json({ ...rows[0], onlinePaymentConfigured: paymobReady() });
  },
);
router.patch(
  "/settings",
  requirePermission("settings.edit"),
  async (req, res) => {
    const s = settingsInput.parse(req.body);
    if (s.onlinePaymentEnabled === true && !paymobReady()) {
      return res.status(409).json({
        error:
          "Online payments cannot be enabled until Paymob keys, payment method IDs, and webhook secret are configured.",
      });
    }
    if (s.instapayEnabled === true) {
      const { rows: saved } = await query(
        'SELECT instapay_recipient AS "recipient", instapay_whatsapp_phone AS "phone" FROM store_settings WHERE id = 1',
      );
      const recipient = s.instapayRecipient ?? saved[0]?.recipient;
      const phone = s.instapayWhatsappPhone ?? saved[0]?.phone;
      if (
        !recipient?.trim() ||
        !phone ||
        !/^(?:\+?[1-9]\d{7,14}|00[1-9]\d{7,14}|01[0125]\d{8})$/.test(
          phone.replace(/[\s().-]/g, ""),
        )
      ) {
        return res.status(409).json({
          error:
            "Add receiving InstaPay details and a valid WhatsApp number with country code before enabling transfers.",
        });
      }
    }
    const { rows } = await query(
      `UPDATE store_settings SET
      store_name = coalesce($1, store_name),
      support_email = coalesce($2, support_email),
      logo_url = coalesce($3, logo_url),
      currency = coalesce($4, currency),
      standard_shipping_cents = coalesce($5, standard_shipping_cents),
      express_shipping_cents = coalesce($6, express_shipping_cents),
      free_shipping_threshold_cents = coalesce($7, free_shipping_threshold_cents),
      online_payment_enabled = coalesce($8, online_payment_enabled),
      instapay_enabled = coalesce($9, instapay_enabled),
      instapay_recipient = coalesce($10, instapay_recipient),
      instapay_whatsapp_phone = coalesce($11, instapay_whatsapp_phone),
      shipping_locations = coalesce($12::jsonb, shipping_locations),
      announcement_enabled = coalesce($13, announcement_enabled),
      announcement_text = coalesce($14, announcement_text),
      announcement_background_color = coalesce($15, announcement_background_color),
      announcement_text_color = coalesce($16, announcement_text_color),
      announcement_pattern = coalesce($17, announcement_pattern),
      announcement_theme = coalesce($18, announcement_theme),
      announcement_speed_seconds = coalesce($19, announcement_speed_seconds),
      signup_offer_enabled = coalesce($20, signup_offer_enabled),
      signup_offer_delay_seconds = coalesce($21, signup_offer_delay_seconds),
      signup_offer_title = coalesce($22, signup_offer_title),
      signup_offer_text = coalesce($23, signup_offer_text),
      size_advisor_fields = coalesce($24::jsonb, size_advisor_fields),
      updated_at = NOW()
    WHERE id = 1
    RETURNING store_name AS "storeName", support_email AS "supportEmail", logo_url AS "logoUrl", size_advisor_fields AS "sizeAdvisorFields", currency, standard_shipping_cents AS "standardShippingCents", express_shipping_cents AS "expressShippingCents", free_shipping_threshold_cents AS "freeShippingThresholdCents", shipping_locations AS "shippingLocations", online_payment_enabled AS "onlinePaymentEnabled", instapay_enabled AS "instapayEnabled", instapay_recipient AS "instapayRecipient", instapay_whatsapp_phone AS "instapayWhatsappPhone", announcement_enabled AS "announcementEnabled", announcement_text AS "announcementText", announcement_background_color AS "announcementBackgroundColor", announcement_text_color AS "announcementTextColor", announcement_pattern AS "announcementPattern", announcement_theme AS "announcementTheme", announcement_speed_seconds AS "announcementSpeedSeconds", signup_offer_enabled AS "signupOfferEnabled", signup_offer_delay_seconds AS "signupOfferDelaySeconds", signup_offer_title AS "signupOfferTitle", signup_offer_text AS "signupOfferText"`,
      [
        s.storeName ?? null,
        s.supportEmail ?? null,
        s.logoUrl ?? null,
        s.currency ?? null,
        s.standardShipping != null
          ? Math.round(s.standardShipping * 100)
          : null,
        s.expressShipping != null ? Math.round(s.expressShipping * 100) : null,
        s.freeShippingThreshold != null
          ? Math.round(s.freeShippingThreshold * 100)
          : null,
        s.onlinePaymentEnabled ?? null,
        s.instapayEnabled ?? null,
        s.instapayRecipient ?? null,
        s.instapayWhatsappPhone ?? null,
        s.shippingLocations == null
          ? null
          : JSON.stringify(s.shippingLocations),
        s.announcementEnabled ?? null,
        s.announcementText ?? null,
        s.announcementBackgroundColor?.toLowerCase() ?? null,
        s.announcementTextColor?.toLowerCase() ?? null,
        s.announcementPattern ?? null,
        s.announcementTheme ?? null,
        s.announcementSpeedSeconds ?? null,
        s.signupOfferEnabled ?? null,
        s.signupOfferDelaySeconds ?? null,
        s.signupOfferTitle ?? null,
        s.signupOfferText ?? null,
        s.sizeAdvisorFields == null ? null : JSON.stringify(s.sizeAdvisorFields),
      ],
    );
    await logAudit({
      req,
      action:
        s.instapayEnabled != null ||
        s.instapayRecipient != null ||
        s.instapayWhatsappPhone != null
          ? "settings.instapay_updated"
          : s.onlinePaymentEnabled == null
            ? "settings.updated"
            : "settings.online_payment_toggled",
      targetType: "settings",
      targetId: "1",
    });
    res
      .set("Cache-Control", "no-store")
      .json({ ...rows[0], onlinePaymentConfigured: paymobReady() });
  },
);

export default router;
