import { initShell } from "../main.js?v=permanent-dark-3";
import { icon } from "../components/icons.js";

import {
  productCardHTML,
  bindProductCardEvents,
  formatPrice,
  escapeHtml,
} from "../components/productCard.js?v=review-stars-1";

import { refreshCartDrawer, openCartDrawer } from "../components/cartDrawer.js?v=account-cart-sync-1";

import { createModal } from "../components/modal.js";
import { showToast } from "../components/toast.js";

import {
  fetchProductBySlug,
  fetchRelated,
} from "../services/productService.js";

import { colorHex, stockFor, isInStock } from "../data/products.js";

import { addToCart, addBundleToCart, variantStockRemaining } from "../services/cartService.js?v=account-cart-sync-1";

import { toggleWishlist, isWishlisted } from "../services/wishlistService.js";
import { startLiveRefresh } from "../services/liveRefresh.js";
import { DEFAULT_STORE_SETTINGS, loadStoreSettings } from "../services/storeSettingsService.js?v=size-advisor-admin-1";
import { getCurrentUser } from "../services/authService.js?v=account-cart-sync-1";
import { API_ORIGIN } from "../config.js";

/* =========================================================
   PAGE SETUP
   ========================================================= */

initShell({
  currentPage: "shop",
});

const RECENT_KEY = "nuvanti_recently_viewed_v1";

const params = new URLSearchParams(location.search);

const slug = params.get("slug");
const guestReviewOrderId = params.get("reviewOrder");
const guestReviewToken = params.get("reviewToken");
if (guestReviewOrderId && guestReviewToken) {
  history.replaceState(history.state, "", `${location.pathname}?slug=${encodeURIComponent(slug || "")}`);
}

let product = null;
let sizeAdvisorFields = DEFAULT_STORE_SETTINGS.sizeAdvisorFields;
let selectedColor = null;
let selectedSize = null;
let selectedQuantity = 1;

let galleryIndex = 0;
let galleryMode = "all";
let lightboxIndex = 0;

/* =========================================================
   INIT
   ========================================================= */

init();

async function init() {
  if (!slug) {
    renderNotFound();
    return;
  }

  try {
    const [loadedProduct, storeSettings] = await Promise.all([
      fetchProductBySlug(slug),
      loadStoreSettings().catch(() => DEFAULT_STORE_SETTINGS),
    ]);
    product = loadedProduct;
    sizeAdvisorFields = storeSettings.sizeAdvisorFields || DEFAULT_STORE_SETTINGS.sizeAdvisorFields;
  } catch {
    const root = document.getElementById("productRoot");
    root.innerHTML =
      '<div class="state-block"><h3>Product details are temporarily unavailable</h3><p>Please try again in a moment.</p><button class="btn btn-outline" id="retryProduct">Try Again</button></div>';
    root
      .querySelector("#retryProduct")
      ?.addEventListener("click", () => location.reload());
    return;
  }

  if (!product) {
    renderNotFound();
    return;
  }

  selectedColor = product.colors?.[0] || null;
  selectedSize = product.sizes?.length ? null : "One Size";
  selectedQuantity = 1;
  galleryIndex = 0;
  galleryMode = "all";

  document.title = `${product.name} — Nuvanti`;

  renderBreadcrumb();

  renderGallery();

  renderInfo();

  renderAccordion();
  loadProductReviews();

  saveRecentlyViewed();

  await loadRelated();

  await loadRecentlyViewed();
  startLiveRefresh(refreshProduct, 30000);
}

async function refreshProduct() {
  const latest = await fetchProductBySlug(slug);
  if (!latest || JSON.stringify(latest) === JSON.stringify(product)) return;
  product = latest;
  if (!product.colors?.includes(selectedColor))
    selectedColor = product.colors?.[0] || null;
  if (product.sizes?.length && !product.sizes.includes(selectedSize))
    selectedSize = null;
  renderGallery();
  renderInfo();
}

/* =========================================================
   NOT FOUND
   ========================================================= */

function renderNotFound() {
  const root = document.getElementById("productRoot");

  if (!root) return;

  root.innerHTML = `
    <div class="state-block">

      <h3>Product not found</h3>

      <p>
        The item you're looking for may have sold out or moved.
      </p>

      <a
        href="shop.html"
        class="btn btn-primary"
      >
        Back to Shop
      </a>

    </div>
  `;
}

/* =========================================================
   BREADCRUMB
   ========================================================= */

function renderBreadcrumb() {
  const breadcrumb = document.getElementById("breadcrumb");

  if (!breadcrumb) return;

  breadcrumb.innerHTML = `

    <a href="index.html">
      Home
    </a>

    <span class="breadcrumb-sep">
      ›
    </span>

    <a href="shop.html?category=${encodeURIComponent(product.category)}">
      ${escapeHtml(capitalize(product.category))}
    </a>

    <span class="breadcrumb-sep">
      ›
    </span>

    <span>
      ${escapeHtml(product.name)}
    </span>

  `;
}

/* =========================================================
   GALLERY
   ========================================================= */

function renderGallery() {
  const gallery = document.getElementById("gallery");

  if (!gallery) return;

  // Rebuilding the gallery after a thumbnail selection should not reset the
  // horizontal strip to the beginning after the customer has scrolled it.
  const thumbsScrollLeft =
    gallery.querySelector(".gallery__thumbs")?.scrollLeft ?? 0;

  const images = currentProductImages();
  const allImages = allProductImageEntries();
  const isSetCutout = Boolean(
    product?.bundle?.crewneck && product?.bundle?.sweatpants,
  );
  const cutoutClass = isSetCutout ? "--cutout" : "";

  /*
   * If product has no images, show a clean fallback.
   */
  if (images.length === 0) {
    gallery.innerHTML = `
      <div
        class="gallery__main${cutoutClass}"
        style="cursor:default"
      >
        <div
          style="
            width:100%;
            height:100%;
            display:flex;
            align-items:center;
            justify-content:center;
            color:var(--color-muted);
          "
        >
          No image available
        </div>
      </div>
    `;

    return;
  }

  galleryIndex = Math.min(galleryIndex, images.length - 1);

  gallery.innerHTML = `

    <div
      class="gallery__main${cutoutClass}"
      id="galleryMain"
      aria-label="Product image viewer"
    >

      <img
        src="${escapeAttribute(images[galleryIndex])}"
        alt="${escapeAttribute(product.name)}"
        id="galleryMainImg"
        draggable="false"
        decoding="async"
        fetchpriority="high"
      />

    </div>

    ${
      allImages.length > 1
        ? `
          <div
          class="gallery__thumbs${cutoutClass}"
            role="tablist"
            aria-label="Product images"
          >

            ${allImages
              .map(
                (entry, index) => `

              <button
                type="button"
                class="gallery__thumb"
                role="tab"
                aria-selected="${entry.src === images[galleryIndex]}"
                data-index="${index}"
                data-src="${escapeAttribute(entry.src)}"
                data-colors="${escapeAttribute(JSON.stringify(entry.colors))}"
                data-active="${entry.src === images[galleryIndex]}"
                aria-label="View image ${index + 1}"
              >

                <img
                  src="${escapeAttribute(entry.src)}"
                  alt=""
                  loading="${index === 0 ? "eager" : "lazy"}"
                  decoding="async"
                  draggable="false"
                />

              </button>

            `,
              )
              .join("")}

          </div>
        `
        : ""
    }

  `;

  const thumbs = gallery.querySelector(".gallery__thumbs");
  if (thumbs) thumbs.scrollLeft = thumbsScrollLeft;

  /* ---------------------------------------------------------
     PRELOAD REMAINING IMAGES
     --------------------------------------------------------- */

  preloadImages(allImages.map((entry) => entry.src));

  /* ---------------------------------------------------------
     THUMBNAIL EVENTS
     --------------------------------------------------------- */

  gallery.querySelectorAll(".gallery__thumb").forEach((button) => {
    button.addEventListener("click", () => {
      const src = button.dataset.src;
      let colors = [];
      try {
        colors = JSON.parse(button.dataset.colors || "[]").filter(
          (color) => typeof color === "string",
        );
      } catch {}
      if (colors.length) {
        selectedColor = colors.includes(selectedColor)
          ? selectedColor
          : colors[0];
        galleryMode = "color";
        renderInfo();
        const colorImages = currentProductImages();
        galleryIndex = Math.max(0, colorImages.indexOf(src));
      } else {
        galleryMode = "all";
        const globalImages = currentProductImages();
        galleryIndex = Math.max(0, globalImages.indexOf(src));
      }
      renderGallery();
      reattachAccordionOpen();
    });
  });

  /* ---------------------------------------------------------
     MAIN IMAGE
     --------------------------------------------------------- */

  const main = document.getElementById("galleryMain");

  if (!main) return;

  let touchStart = null;
  let suppressGalleryClick = false;
  if (images.length > 1) {
    main.addEventListener(
      "touchstart",
      (event) => {
        const touch = event.changedTouches[0];
        touchStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
      },
      { passive: true },
    );
    main.addEventListener(
      "touchend",
      (event) => {
        if (!touchStart) return;
        const touch = event.changedTouches[0];
        const dx = touch.clientX - touchStart.x;
        const dy = touch.clientY - touchStart.y;
        touchStart = null;
        if (Math.abs(dx) < 45 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
        event.preventDefault();
        suppressGalleryClick = true;
        setGalleryImage(galleryIndex + (dx < 0 ? 1 : -1));
        window.setTimeout(() => {
          suppressGalleryClick = false;
        }, 700);
      },
      { passive: false },
    );
    main.addEventListener(
      "touchcancel",
      () => {
        touchStart = null;
      },
      { passive: true },
    );
  }
  main.tabIndex = 0;
  main.setAttribute("role", "button");
  main.setAttribute(
    "aria-label",
    `Open ${product.name} image ${galleryIndex + 1}`,
  );
  main.addEventListener("click", () => {
    if (suppressGalleryClick) {
      suppressGalleryClick = false;
      return;
    }
    openLightbox(galleryIndex);
  });
  main.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openLightbox(galleryIndex);
    }
  });

  /* ---------------------------------------------------------
     MAIN IMAGE LOAD TRANSITION
     --------------------------------------------------------- */

  const mainImg = document.getElementById("galleryMainImg");

  if (mainImg) {
    mainImg.addEventListener("load", () => {
      mainImg.style.opacity = "1";
    });

    mainImg.addEventListener("error", () => {
      mainImg.style.opacity = "0.35";
    });
  }
}

function currentProductImages() {
  if (galleryMode === "color" && selectedColor) {
    const selectedImages = product?.colorImages?.[selectedColor];
    if (Array.isArray(selectedImages) && selectedImages.some(Boolean))
      return [...new Set(selectedImages.filter(Boolean))];
  }
  return allProductImageEntries().map((entry) => entry.src);
}

function allProductImageEntries() {
  const entries = new Map();
  for (const src of Array.isArray(product?.images) ? product.images : []) {
    if (src && !entries.has(src)) entries.set(src, { src, colors: [] });
  }
  for (const [color, images] of Object.entries(product?.colorImages || {})) {
    if (!Array.isArray(images)) continue;
    for (const src of images) {
      if (!src) continue;
      const entry = entries.get(src) || { src, colors: [] };
      if (!entry.colors.includes(color)) entry.colors.push(color);
      entries.set(src, entry);
    }
  }
  return [...entries.values()];
}

/* =========================================================
   SET GALLERY IMAGE
   ========================================================= */

function setGalleryImage(index) {
  const images = currentProductImages();

  if (!images.length) return;

  galleryIndex = (index + images.length) % images.length;

  const main = document.getElementById("galleryMain");

  const mainImg = document.getElementById("galleryMainImg");

  if (!main || !mainImg) return;

  /*
   * Remove zoom whenever changing image.
   * Prevents the next image from appearing zoomed.
   */

  main.classList.remove("is-zoomed");

  /*
   * Small fade during image switch.
   */

  mainImg.style.opacity = "0";

  setTimeout(() => {
    mainImg.src = images[galleryIndex];

    mainImg.alt = product.name;
  }, 80);

  /*
   * Update thumbnails.
   */

  document.querySelectorAll(".gallery__thumb").forEach((button) => {
    const active = button.dataset.src === images[galleryIndex];

    button.dataset.active = String(active);

    button.setAttribute("aria-selected", String(active));
  });
}

/* =========================================================
   PRELOAD IMAGES
   ========================================================= */

function preloadImages(images) {
  // Warm only the next few images. Preloading every color's full-resolution
  // gallery at once wastes bandwidth, especially on mobile connections.
  images.slice(1, 4).forEach((src) => {
    const img = new Image();

    img.decoding = "async";

    img.src = src;
  });
}

/* =========================================================
   LIGHTBOX
   ========================================================= */

function openLightbox(startIndex = 0) {
  const images = currentProductImages();

  if (!images.length) return;

  lightboxIndex = Math.max(0, Math.min(startIndex, images.length - 1));

  let box = document.getElementById("productLightbox");

  /* ---------------------------------------------------------
     CREATE LIGHTBOX ONCE
     --------------------------------------------------------- */

  if (!box) {
    box = document.createElement("div");

    box.className = "lightbox";

    box.id = "productLightbox";

    box.setAttribute("aria-label", "Product image gallery");

    box.innerHTML = `

      <button
        type="button"
        class="lightbox__close"
        aria-label="Close image viewer"
      >
        ${icon("close")}
      </button>

      <button
        type="button"
        class="lightbox__arrow lightbox__arrow--prev"
        aria-label="Previous image"
      >
        ${icon("chevronLeft")}
      </button>

      <img
        id="lightboxImg"
        alt=""
        draggable="false"
        decoding="async"
      />

      <button
        type="button"
        class="lightbox__arrow lightbox__arrow--next"
        aria-label="Next image"
      >
        ${icon("chevronRight")}
      </button>

    `;

    document.body.appendChild(box);

    box.querySelector("#lightboxImg").addEventListener("click", (event) => {
      event.stopPropagation();
      if (box.dataset.dragged === "true") {
        box.dataset.dragged = "false";
        return;
      }
      event.currentTarget.classList.toggle("is-zoomed");
    });

    /* -------------------------------------------------------
       CLOSE
       ------------------------------------------------------- */

    box
      .querySelector(".lightbox__close")
      .addEventListener("click", closeLightbox);

    box.addEventListener("click", (event) => {
      if (event.target === box) {
        closeLightbox();
      }
    });

    /* -------------------------------------------------------
       PREVIOUS / NEXT
       ------------------------------------------------------- */

    box
      .querySelector(".lightbox__arrow--prev")
      .addEventListener("click", (event) => {
        event.stopPropagation();

        navigateLightbox(-1);
      });

    box
      .querySelector(".lightbox__arrow--next")
      .addEventListener("click", (event) => {
        event.stopPropagation();

        navigateLightbox(1);
      });

    /* -------------------------------------------------------
       KEYBOARD
       ------------------------------------------------------- */

    document.addEventListener("keydown", (event) => {
      if (!box || box.dataset.open !== "true") {
        return;
      }

      if (event.key === "Escape") {
        closeLightbox();
      }

      if (event.key === "ArrowLeft") {
        navigateLightbox(-1);
      }

      if (event.key === "ArrowRight") {
        navigateLightbox(1);
      }
    });

    /* -------------------------------------------------------
       TOUCH SWIPE
       ------------------------------------------------------- */

    let touchStartX = 0;
    let touchStartedOnImage = false;

    box.addEventListener(
      "touchstart",
      (event) => {
        touchStartedOnImage =
          event.target.id === "lightboxImg" &&
          !event.target.classList.contains("is-zoomed");
        touchStartX = event.changedTouches[0].screenX;
      },
      { passive: true },
    );

    box.addEventListener(
      "touchend",
      (event) => {
        if (!touchStartedOnImage) return;
        touchStartedOnImage = false;
        const difference = event.changedTouches[0].screenX - touchStartX;

        if (Math.abs(difference) < 50) {
          return;
        }

        box.dataset.dragged = "true";
        window.setTimeout(() => {
          box.dataset.dragged = "false";
        }, 700);
        if (difference < 0) {
          navigateLightbox(1);
        } else {
          navigateLightbox(-1);
        }
      },
      { passive: true },
    );

    let pointerStartX = null;
    box.addEventListener("pointerdown", (event) => {
      if (
        event.pointerType !== "mouse" ||
        event.target.id !== "lightboxImg" ||
        event.target.classList.contains("is-zoomed")
      )
        return;
      pointerStartX = event.clientX;
    });
    box.addEventListener("pointerup", (event) => {
      if (pointerStartX === null) return;
      const difference = event.clientX - pointerStartX;
      pointerStartX = null;
      if (Math.abs(difference) < 55) return;
      box.dataset.dragged = "true";
      window.setTimeout(() => {
        box.dataset.dragged = "false";
      }, 700);
      navigateLightbox(difference < 0 ? 1 : -1);
    });
  }

  renderLightbox();

  box.dataset.open = "true";

  document.body.style.overflow = "hidden";
}

function renderLightbox() {
  const box = document.getElementById("productLightbox");
  const images = currentProductImages();
  const image = box?.querySelector("#lightboxImg");
  if (!box || !image || !images.length) return;

  lightboxIndex = Math.max(0, Math.min(lightboxIndex, images.length - 1));
  image.classList.remove("is-zoomed");
  const src = images[lightboxIndex];
  image.style.opacity = "0";
  image.onload = () => {
    if (image.getAttribute("src") === src) image.style.opacity = "1";
  };
  image.src = src;
  image.alt = `${product.name} — Image ${lightboxIndex + 1}`;
  const previous = box.querySelector(".lightbox__arrow--prev");
  const next = box.querySelector(".lightbox__arrow--next");
  previous.disabled = lightboxIndex === 0;
  next.disabled = lightboxIndex === images.length - 1;
  previous.hidden = images.length < 2;
  next.hidden = images.length < 2;
}

function navigateLightbox(direction) {
  const images = currentProductImages();
  if (!images.length) return;
  lightboxIndex = Math.max(
    0,
    Math.min(lightboxIndex + direction, images.length - 1),
  );
  renderLightbox();
}

function closeLightbox() {
  const box = document.getElementById("productLightbox");
  if (!box) return;
  box.dataset.open = "false";
  document.body.style.overflow = "";
  setGalleryImage(lightboxIndex);
}

/* =========================================================
   PRODUCT INFORMATION
   ========================================================= */

function renderInfo() {
  const container = document.getElementById("productInfo");

  if (!container) return;
  if (product.bundle?.crewneck && product.bundle?.sweatpants) {
    renderBundleInfo(container);
    return;
  }

  const wished = isWishlisted(product.id);
  const sizeGuideData = product?.sizeGuideMeasurements || {};
  const sizeGuideColumns = Array.isArray(sizeGuideData.columns)
    ? sizeGuideData.columns
    : [];
  const sizeGuideRows = Array.isArray(sizeGuideData.rows)
    ? sizeGuideData.rows
    : [];
  const sizeAdvisor = buildSizeAdvisorMarkup(sizeGuideColumns, sizeGuideRows);

  const productInStock = isInStock(product);

  container.innerHTML = `

    <p class="label product-info__eyebrow">

      ${escapeHtml(capitalize(product.category))}

      ${product.badges?.length ? " · " + product.badges.map(escapeHtml).join(", ") : ""}

    </p>


    <h1 class="product-info__name">
      ${escapeHtml(product.name)}
    </h1>


    <div class="product-info__price">

      <span>
        ${formatPrice(product.price)}
      </span>

      ${
        product.compareAtPrice
          ? `
            <span class="product-info__compare">
              ${formatPrice(product.compareAtPrice)}
            </span>
          `
          : ""
      }

    </div>


    <p class="product-info__desc">
      ${escapeHtml(product.description)}
    </p>


    <!-- COLOR -->

    <div class="option-group">

      <div class="option-group__head">

        <span class="label">
          Color — ${escapeHtml(selectedColor || "Select")}
        </span>

      </div>


      <div
        class="color-options"
        id="colorOptions"
      >

        ${(product.colors || [])
          .map(
            (color) => `

            <button
              type="button"
              class="color-option"
              data-color="${escapeAttribute(color)}"
              data-active="${color === selectedColor}"
              style="background:${colorHex(color, product.colorSwatches)}"
              aria-label="${escapeAttribute(color)}"
              title="${escapeAttribute(color)}"
            ></button>

          `,
          )
          .join("")}

      </div>

    </div>


    <!-- SIZE -->

    <div class="option-group">

      <div class="option-group__head">

        <span class="label">
          Size
        </span>

        <button
          type="button"
          class="btn-text"
          id="openSizeGuide"
          style="font-size:.8rem"
        >
          Size Guide
        </button>

      </div>


      <div
        class="size-options"
        id="sizeOptions"
      >

        ${(product.sizes || [])
          .map((size) => {
            const stock = stockFor(product, size, selectedColor);

            return `

              <button
                type="button"
                class="size-option"
                data-size="${escapeAttribute(size)}"
                data-active="${size === selectedSize}"
                ${stock === 0 ? "disabled" : ""}
              >
                ${escapeHtml(size)}
              </button>

            `;
          })
          .join("")}

      </div>

    </div>

    ${sizeAdvisor}


    <!-- QUANTITY -->

    <div class="option-group">

      <div class="option-group__head">

        <span class="label">
          Quantity
        </span>

      </div>


      <div
        class="qty-stepper"
        id="qtyStepper"
        style="width:fit-content"
      >

        <button
          type="button"
          id="qtyDec"
          aria-label="Decrease quantity"
        >
          ${icon("minus")}
        </button>

        <span id="qtyValue">
          ${selectedQuantity}
        </span>

        <button
          type="button"
          id="qtyInc"
          aria-label="Increase quantity"
        >
          ${icon("plus")}
        </button>

      </div>

    </div>


    <!-- STOCK -->

    <p
      class="stock-line"
      id="stockLine"
    >

      ${
        productInStock
          ? `
            <span class="stock-dot"></span>
            Select a size to check availability
          `
          : `
            <span class="stock-dot stock-dot--out"></span>
            Currently sold out — check back soon
          `
      }

    </p>


    <!-- PURCHASE -->

    <div class="purchase-row">

      <button
        class="btn btn-primary"
        id="addToCartBtn"
        ${productInStock ? "" : "disabled"}
      >
        ${productInStock ? "Add to Cart" : "Sold Out"}
      </button>


      <button
        class="btn btn-outline"
        id="buyNowBtn"
        ${productInStock ? "" : "disabled"}
      >
        Buy Now
      </button>


      <button
        type="button"
        class="icon-btn"
        style="border:1px solid var(--color-border)"
        id="wishlistBtn"
        data-active="${wished}"
        aria-pressed="${wished}"
        aria-label="Toggle wishlist"
      >
        ${icon("heart")}
      </button>

    </div>


    <!-- PRODUCT META -->

    <div
      style="
        font-size:var(--fs-small);
        color:var(--color-muted);
        display:flex;
        flex-direction:column;
        gap:.5rem
      "
    >

      <span>
        Ships inside Egypt only — Cairo &amp; Giza in 2–6 business days.
      </span>

      <span>
        Exchange within 14 days of delivery. Refunds are not available.
      </span>

      <span>
        Material: ${escapeHtml(product.material || "Cotton blend")}
      </span>

    </div>

  `;

  bindInfoEvents();
  bindSizeAdvisor("productInfo", sizeGuideColumns, sizeGuideRows);
  updateStockLine();
}

function renderBundleInfo(container) {
  const bundle = product.bundle;
  const crewneckColors = bundle.crewneck.colors?.length ? bundle.crewneck.colors : ["Default"];
  const sweatpantsColors = bundle.sweatpants.colors?.length ? bundle.sweatpants.colors : ["Default"];
  const sharedColors = crewneckColors.flatMap((crewneckColor) => {
    const sweatpantsColor = sweatpantsColors.find((color) => color.trim().toLowerCase() === crewneckColor.trim().toLowerCase());
    return sweatpantsColor ? [{ crewneck: crewneckColor, sweatpants: sweatpantsColor }] : [];
  });
  const availableColors = sharedColors.filter(({ crewneck: crewneckColor, sweatpants: sweatpantsColor }) =>
    [bundle.crewneck, bundle.sweatpants].every((part, index) => {
      const color = index === 0 ? crewneckColor : sweatpantsColor;
      return (part.sizes?.length ? part.sizes : ["One Size"]).some((size) => variantStockRemaining(part, size, color) > 0);
    }),
  );
  const initialColor = availableColors[0] || sharedColors[0] || null;
  const commonColorOptions = sharedColors.map(({ crewneck: crewneckColor, sweatpants: sweatpantsColor }) =>
    `<button type="button" class="set-color-chip" data-set-shared-color data-crewneck-color="${escapeAttribute(crewneckColor)}" data-sweatpants-color="${escapeAttribute(sweatpantsColor)}" data-selected="${initialColor?.crewneck === crewneckColor}" aria-pressed="${initialColor?.crewneck === crewneckColor}"><span class="set-color-chip__swatch" style="--set-swatch:${colorHex(crewneckColor, bundle.crewneck.colorSwatches)}"></span><span>${escapeHtml(crewneckColor)}</span></button>`,
  ).join("");
  let selectedSharedColor = initialColor?.crewneck || "";
  const component = (kind, title, item) => {
    const guide = item.sizeGuideMeasurements || {};
    const columns = Array.isArray(guide.columns) ? guide.columns : [];
    const rows = Array.isArray(guide.rows) ? guide.rows : [];
    const advisorId = `${kind}SizeAdvisor`;
    return `<div class="option-group"><div class="option-group__head"><span class="label">${title} — ${escapeHtml(item.name)}</span><button type="button" class="btn btn-outline btn-sm" data-set-size-guide="${kind}">View size chart</button></div><div class="set-choice-grid"><label>Size<select data-set-size="${kind}">${(item.sizes?.length ? item.sizes : ["One Size"]).map(s => `<option value="${escapeAttribute(s)}">${escapeHtml(s)}</option>`).join("")}</select></label></div><div id="${advisorId}">${buildSizeAdvisorMarkup(columns, rows, title)}</div></div>`;
  };
  const inStock = availableColors.length > 0;
  container.innerHTML = `<p class="label product-info__eyebrow">WINTER SET · TWO PIECES</p><h1 class="product-info__name">${escapeHtml(product.name)}</h1><div class="product-info__price"><span>${formatPrice(product.price)}</span></div><p class="product-info__desc">${escapeHtml(product.description || "A crewneck and matching sweatpants, sold together as one set.")}</p><fieldset class="set-color-picker"><legend>Choose set color <span>Same color for both pieces</span></legend><div class="set-color-options" role="group" aria-label="Set color">${commonColorOptions || '<p class="text-muted">No matching colors are available for both pieces.</p>'}</div></fieldset>${component("crewneck", "Crewneck", bundle.crewneck)}${component("sweatpants", "Sweatpants", bundle.sweatpants)}<div class="option-group"><span class="label">Quantity</span><div class="qty-stepper" style="width:fit-content"><button type="button" id="qtyDec" aria-label="Decrease quantity">${icon("minus")}</button><span id="qtyValue">${selectedQuantity}</span><button type="button" id="qtyInc" aria-label="Increase quantity">${icon("plus")}</button></div></div><p class="stock-line" id="stockLine"><span class="stock-dot"></span>Choose a size for each piece</p><div class="purchase-row"><button class="btn btn-primary" id="addToCartBtn" ${inStock ? "" : "disabled"}>${inStock ? "Add Set to Cart" : "Sold Out"}</button><button class="btn btn-outline" id="buyNowBtn" ${inStock ? "" : "disabled"}>Buy Set Now</button><button type="button" class="icon-btn" id="wishlistBtn" data-active="${isWishlisted(product.id)}" aria-label="Toggle wishlist">${icon("heart")}</button></div><p class="text-muted">Both pieces are reserved together. Cancelling an order restores stock for each piece.</p>`;
  const selection = () => {
    const colorOption = sharedColors.find(({ crewneck }) => crewneck === selectedSharedColor) || sharedColors[0];
    return { crewneck: { color: colorOption?.crewneck || "Default", size: container.querySelector('[data-set-size="crewneck"]').value }, sweatpants: { color: colorOption?.sweatpants || "Default", size: container.querySelector('[data-set-size="sweatpants"]').value } };
  };
  container.querySelectorAll("[data-set-shared-color]").forEach((button) => button.addEventListener("click", () => {
    selectedSharedColor = button.dataset.crewneckColor;
    container.querySelectorAll("[data-set-shared-color]").forEach((option) => {
      const selected = option === button;
      option.dataset.selected = String(selected);
      option.setAttribute("aria-pressed", String(selected));
    });
    container.querySelector('[data-set-size="crewneck"]')?.dispatchEvent(new Event("change", { bubbles: true }));
  }));
  for (const [kind, title, item] of [["crewneck", "Crewneck", bundle.crewneck], ["sweatpants", "Sweatpants", bundle.sweatpants]]) {
    const guide = item.sizeGuideMeasurements || {};
    const columns = Array.isArray(guide.columns) ? guide.columns : [];
    const rows = Array.isArray(guide.rows) ? guide.rows : [];
    container.querySelector(`[data-set-size-guide="${kind}"]`).addEventListener("click", () => openComponentSizeGuide(item, title));
    bindSizeAdvisor(`${kind}SizeAdvisor`, columns, rows, item, () => selection()[kind].color, (size) => {
      const select = container.querySelector(`[data-set-size="${kind}"]`);
      if (select && [...select.options].some((option) => option.value === size)) {
        select.value = size;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }, title);
  }
  const add = () => addBundleToCart({ product, ...selection(), quantity: selectedQuantity });
  container.querySelectorAll("select").forEach(select => select.addEventListener("change", () => { const { crewneck, sweatpants } = selection(); const a = variantStockRemaining(bundle.crewneck, crewneck.size, crewneck.color); const b = variantStockRemaining(bundle.sweatpants, sweatpants.size, sweatpants.color); container.querySelector("#stockLine").innerHTML = a && b ? `<span class="stock-dot"></span>Matching ${escapeHtml(crewneck.color)} set available — ${Math.min(a,b)} set(s)` : '<span class="stock-dot stock-dot--out"></span>This color and size combination is unavailable'; ["addToCartBtn", "buyNowBtn"].forEach(id => { container.querySelector(`#${id}`).disabled = !(a && b); }); }));
  container.querySelector("select")?.dispatchEvent(new Event("change"));
  container.querySelector("#qtyDec").onclick = () => { selectedQuantity = Math.max(1, selectedQuantity - 1); container.querySelector("#qtyValue").textContent = selectedQuantity; };
  container.querySelector("#qtyInc").onclick = () => { selectedQuantity = Math.min(10, selectedQuantity + 1); container.querySelector("#qtyValue").textContent = selectedQuantity; };
  container.querySelector("#addToCartBtn").onclick = () => { add(); refreshCartDrawer(); openCartDrawer(); };
  container.querySelector("#buyNowBtn").onclick = () => { add(); location.href = "checkout.html"; };
  container.querySelector("#wishlistBtn").onclick = () => toggleWishlist(product.id);
}

/* =========================================================
   PRODUCT INFO EVENTS
   ========================================================= */

function bindInfoEvents() {
  /* ---------------------------------------------------------
     COLORS
     --------------------------------------------------------- */

  const colors = document.getElementById("colorOptions");

  if (colors) {
    colors.addEventListener("click", (event) => {
      const button = event.target.closest("[data-color]");

      if (!button) return;

      selectedColor = button.dataset.color;

      galleryIndex = 0;
      galleryMode = "color";

      renderGallery();

      renderInfo();

      reattachAccordionOpen();
    });
  }

  /* ---------------------------------------------------------
     SIZES
     --------------------------------------------------------- */

  const sizes = document.getElementById("sizeOptions");

  if (sizes) {
    sizes.addEventListener("click", (event) => {
      const button = event.target.closest("[data-size]");

      if (!button || button.disabled) {
        return;
      }

      document.querySelectorAll("#sizeOptions [data-size]").forEach((item) => {
        item.dataset.active = "false";
      });

      button.dataset.active = "true";

      selectedSize = button.dataset.size;

      updateStockLine();
    });
  }

  /* ---------------------------------------------------------
     QUANTITY
     --------------------------------------------------------- */

  const quantityValue = document.getElementById("qtyValue");

  const quantityDec = document.getElementById("qtyDec");

  const quantityInc = document.getElementById("qtyInc");

  if (quantityValue && quantityDec && quantityInc) {
    quantityDec.addEventListener("click", () => {
      selectedQuantity = Math.max(1, selectedQuantity - 1);

      quantityValue.textContent = selectedQuantity;
      updateStockLine();
    });

    quantityInc.addEventListener("click", () => {
      const maxQuantity = selectedSize
        ? Math.min(
            10,
            variantStockRemaining(product, selectedSize, selectedColor),
          )
        : 10;
      selectedQuantity = Math.min(maxQuantity, selectedQuantity + 1);

      quantityValue.textContent = selectedQuantity;
      updateStockLine();
    });
  }

  /* ---------------------------------------------------------
     ADD TO CART
     --------------------------------------------------------- */

  const addButton = document.getElementById("addToCartBtn");

  if (addButton) {
    addButton.addEventListener("click", () => {
      if (!selectedSize) {
        showSizeError();

        return;
      }

      const originalLabel = "Add to Cart";

      addButton.disabled = true;

      addButton.textContent = "Adding…";

      setTimeout(() => {
        addToCart({
          product,

          size: selectedSize,

          color: selectedColor,

          quantity: selectedQuantity,
        });

        updateStockLine();

        addButton.textContent = "Added ✓";

        addButton.classList.add("btn-success");

        refreshCartDrawer();

        setTimeout(() => {
          addButton.textContent = originalLabel;

          addButton.classList.remove("btn-success");

          addButton.disabled = false;

          updateStockLine();

          openCartDrawer();
        }, 700);
      }, 300);
    });
  }

  /* ---------------------------------------------------------
     BUY NOW
     --------------------------------------------------------- */

  const buyNow = document.getElementById("buyNowBtn");

  if (buyNow) {
    buyNow.addEventListener("click", () => {
      if (!selectedSize) {
        showSizeError();

        return;
      }

      addToCart({
        product,

        size: selectedSize,

        color: selectedColor,

        quantity: selectedQuantity,
      });

      location.href = "checkout.html";
    });
  }

  /* ---------------------------------------------------------
     WISHLIST
     --------------------------------------------------------- */

  const wishlist = document.getElementById("wishlistBtn");

  if (wishlist) {
    wishlist.addEventListener("click", (event) => {
      const active = toggleWishlist(product.id);

      const now = active.includes(product.id);

      event.currentTarget.dataset.active = String(now);

      event.currentTarget.setAttribute("aria-pressed", String(now));

      showToast(now ? "Added to wishlist" : "Removed from wishlist", {
        icon: "heart",
      });
    });
  }

  /* ---------------------------------------------------------
     SIZE GUIDE
     --------------------------------------------------------- */

  const sizeGuide = document.getElementById("openSizeGuide");

  if (sizeGuide) {
    sizeGuide.addEventListener("click", openSizeGuide);
  }
}

/* =========================================================
   SIZE ERROR
   ========================================================= */

function showSizeError() {
  showToast("Please select a size", {
    icon: "alertTriangle",
  });

  const sizeGroup = document.getElementById("sizeOptions");

  if (!sizeGroup) return;

  sizeGroup.classList.add("shake");

  setTimeout(() => {
    sizeGroup.classList.remove("shake");
  }, 400);
}

/* =========================================================
   SIZE GUIDE
   ========================================================= */

function openComponentSizeGuide(component, title) {
  const guide = component?.sizeGuideMeasurements || {};
  const columns = Array.isArray(guide.columns) ? guide.columns : [];
  const rows = Array.isArray(guide.rows) ? guide.rows : [];
  const renderedTable = renderSizeGuideTable(columns, rows);
  const table = renderedTable
    ? `<div class="size-guide-table-scroll">${renderedTable}</div>`
    : "<p class=\"text-muted\">The size chart has not been added yet. Please contact us for help choosing.</p>";
  const image = component?.sizeGuideImage
    ? `<img src="${escapeAttribute(component.sizeGuideImage)}" alt="${escapeAttribute(`${title} size chart`)}" style="display:block;width:100%;height:auto;margin:0 0 1rem;border-radius:8px" />`
    : "";
  const notes = component?.sizeGuide
    ? `<p class="text-muted" style="font-size:.85rem">${escapeHtml(component.sizeGuide).replace(/\n/g, "<br>")}</p>`
    : "";
  createModal({ title: `${title} Size Chart`, bodyHTML: `${image}${table}${notes}` }).open();
}

function renderSizeGuideTable(columns, rows) {
  if (!columns.length || !rows.length) return "";
  return `<table class="size-table"><thead><tr><th>Size</th>${columns.map((column) => `<th>${escapeHtml(column)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr><td>${escapeHtml(row.size)}</td>${columns.map((_, index) => `<td>${escapeHtml(row.values?.[index] || "—")}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

function openSizeGuide() {
  const guide = product?.sizeGuideMeasurements || {};
  const columns = Array.isArray(guide.columns) ? guide.columns : [];
  const rows = Array.isArray(guide.rows) ? guide.rows : [];
  if (
    product?.sizeGuide ||
    product?.sizeGuideImage ||
    columns.length ||
    rows.length
  ) {
    const table = renderSizeGuideTable(columns, rows);
    const image = product.sizeGuideImage
      ? `<img src="${escapeHtml(product.sizeGuideImage)}" alt="${escapeHtml(product.name)} size guide" style="display:block;width:100%;height:auto;margin:0 0 1rem;border-radius:8px" />`
      : "";
    const modal = createModal({
      title: "Size Guide",
      bodyHTML: `${image}${table}${product.sizeGuide ? `<p class="text-muted" style="font-size:.85rem">${escapeHtml(product.sizeGuide).replace(/\n/g, "<br>")}</p>` : ""}`,
    });
    modal.open();
    return;
  }
  const modal = createModal({
    title: "Size Guide",

    bodyHTML: `

        <table class="size-table">

          <thead>

            <tr>
              <th>Size</th>
              <th>Chest (cm)</th>
              <th>Length (cm)</th>
              <th>Sleeve (cm)</th>
            </tr>

          </thead>


          <tbody>

            <tr>
              <td>XS</td>
              <td>92</td>
              <td>66</td>
              <td>58</td>
            </tr>

            <tr>
              <td>S</td>
              <td>98</td>
              <td>68</td>
              <td>60</td>
            </tr>

            <tr>
              <td>M</td>
              <td>104</td>
              <td>70</td>
              <td>62</td>
            </tr>

            <tr>
              <td>L</td>
              <td>110</td>
              <td>72</td>
              <td>64</td>
            </tr>

            <tr>
              <td>XL</td>
              <td>116</td>
              <td>74</td>
              <td>66</td>
            </tr>

            <tr>
              <td>XXL</td>
              <td>122</td>
              <td>76</td>
              <td>68</td>
            </tr>

          </tbody>

        </table>


        <p
          class="text-muted"
          style="font-size:.85rem"
        >

          Measurements are of the garment,
          laid flat.

          <a
            href="size-guide.html"
            class="btn-text"
          >
            Full size guide →
          </a>

        </p>

      `,
  });

  modal.open();
}

const SIZE_MEASUREMENTS = [
  {
    key: "chest",
    label: "Chest / bust",
    aliases: ["chest", "bust", "pit to pit", "underarm"],
  },
  { key: "waist", label: "Waist", aliases: ["waist"] },
  { key: "hips", label: "Hips", aliases: ["hip", "hips", "seat"] },
];

function sizeGuideDimensions(columns) {
  return SIZE_MEASUREMENTS.map((measurement) => ({
    ...measurement,
    columnIndex: columns.findIndex((column) => {
      const name = String(column || "").toLowerCase();
      return measurement.aliases.some((alias) => name.includes(alias));
    }),
  })).filter((measurement) => measurement.columnIndex >= 0);
}

function normalizeAdvisorDimension(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\b(?:cm|kg|mm|inches?|range|ranges)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function sizeGuideColumnIndex(columns, label) {
  const normalizedLabel = normalizeAdvisorDimension(label);
  if (!normalizedLabel) return -1;
  return columns.findIndex((column) => {
    const normalizedColumn = normalizeAdvisorDimension(column);
    return normalizedColumn && (
      normalizedColumn === normalizedLabel ||
      normalizedColumn.includes(normalizedLabel) ||
      normalizedLabel.includes(normalizedColumn)
    );
  });
}

function sizeGuideProfileDimensions(columns, excludedColumnIndexes = []) {
  return Object.entries(sizeAdvisorFields)
    .filter(([, field]) => field?.enabled !== false)
    .map(([key, field]) => {
      const label = String(field?.label || key);
      return {
        key,
        label,
        columnIndex: sizeGuideColumnIndex(columns, label),
      };
    })
    .filter((measurement) => measurement.columnIndex >= 0 && !excludedColumnIndexes.includes(measurement.columnIndex));
}

function sizeGuideCustomDimensions(columns, bodyDimensions, profileDimensions) {
  const configuredColumnIndexes = Object.values(sizeAdvisorFields)
    .map((field) => sizeGuideColumnIndex(columns, field?.label))
    .filter((columnIndex) => columnIndex >= 0);
  const usedColumnIndexes = new Set([
    ...bodyDimensions.map(({ columnIndex }) => columnIndex),
    ...profileDimensions.map(({ columnIndex }) => columnIndex),
    ...configuredColumnIndexes,
  ]);
  return columns
    .map((label, columnIndex) => ({ key: `chart_${columnIndex}`, label: String(label || "").trim(), columnIndex }))
    .filter((dimension) => dimension.label && !usedColumnIndexes.has(dimension.columnIndex));
}

function garmentCircumferenceCm(column, rawValue, key) {
  const values = [...String(rawValue || "").replace(/,/g, ".").matchAll(/\d+(?:\.\d+)?/g)]
    .map((match) => Number(match[0]))
    .filter((value) => Number.isFinite(value) && value > 0);
  if (!values.length) return null;

  // Use the smaller end of a chart range so the recommendation remains safe.
  let garment = Math.min(...values);
  const name = String(column || "").toLowerCase();
  if (/\b(in|inch|inches)\b/.test(name)) garment *= 2.54;

  const isLaidFlat = /laid\s*flat|pit\s*to\s*pit|\bwidth\b|\bacross\b/.test(name);
  const isCircumference = /circumference|around/.test(name);
  const typicalFullCircumference =
    (key === "chest" && garment >= 80) ||
    (key === "waist" && garment >= 70) ||
    (key === "hips" && garment >= 85);
  if (isLaidFlat || (!isCircumference && !typicalFullCircumference)) garment *= 2;
  return garment;
}

function buildSizeAdvisorMarkup(columns, rows, title = "") {
  const bodyDimensions = sizeGuideDimensions(columns);
  const bodyColumnIndexes = bodyDimensions.map(({ columnIndex }) => columnIndex);
  const profileDimensions = sizeGuideProfileDimensions(columns, bodyColumnIndexes);
  const customDimensions = sizeGuideCustomDimensions(columns, bodyDimensions, profileDimensions);
  const chartInputDimensions = [...profileDimensions, ...customDimensions];
  const hasProfileChart = profileDimensions.length > 0;
  const requiredProfileKeys = new Set(profileDimensions.map(({ key }) => key));
  const chartReady =
    rows.length > 0 &&
    rows.some((row) => row?.size) &&
    (bodyDimensions.length > 0 || chartInputDimensions.length > 0);
  const headingId = `sizeAdvisorTitle-${(title || "product").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  const heading = title ? `Find my ${escapeHtml(title.toLowerCase())} size` : "Find my size";
  const context = title ? `this ${escapeHtml(title.toLowerCase())}` : "this product";
  const profileFields = profileDimensions.map(({ key, label }) => {
    const field = sizeAdvisorFields[key];
    const normalizedLabel = normalizeAdvisorDimension(label);
    const bounds = normalizedLabel === "height"
      ? { min: 100, max: 230, step: 1 }
      : normalizedLabel === "weight"
        ? { min: 25, max: 250, step: 0.1 }
        : { min: 1, max: 300, step: 0.1 };
    return `<label>${escapeHtml(label)}<input name="${key}" type="number" min="${bounds.min}" max="${bounds.max}" step="${bounds.step}" ${requiredProfileKeys.has(key) ? "required" : ""} inputmode="decimal" placeholder="${escapeHtml(field.placeholder || "Enter a value")}" /></label>`;
  }).join("");
  const customFields = customDimensions.map(({ key, label, columnIndex }) => {
    const example = rows.find((row) => row?.values?.[columnIndex])?.values?.[columnIndex];
    return `<label>${escapeHtml(label)}<input name="${key}" type="number" min="1" max="300" step="0.1" inputmode="decimal" placeholder="e.g. ${escapeHtml(example || "Enter a value")}" /></label>`;
  }).join("");
  const profileFieldNames = chartInputDimensions.map(({ label }) => label).join(" and ");
  const bodyMeasurementNote = profileFieldNames
    ? `${profileFieldNames} alone can’t reliably predict fit. Add a body measurement to compare with ${context}’s chart.`
    : `Add a body measurement to compare with ${context}’s chart.`;
  return `<section class="size-advisor" aria-labelledby="${headingId}">
    <h4 id="${headingId}">${heading}</h4>
    <p class="text-muted">${!chartReady ? `${context[0].toUpperCase()}${context.slice(1)}’s size chart needs measurements before it can recommend a size. Please contact us for help choosing.` : customDimensions.length ? `Compare your measurements with ${context}’s size chart. For garment measurements, use a similar item laid flat.` : hasProfileChart ? `Enter your details to compare with ${context}’s size ranges.` : bodyMeasurementNote}</p>
    <form data-size-advisor novalidate>
      ${profileFields ? `<div class="size-advisor__context">${profileFields}</div>` : ""}
      ${customFields ? `<fieldset><legend>Other size chart measurements</legend><div class="size-advisor__measurements">${customFields}</div><small>Measure a similar garment the same way as the measurements in the chart.</small></fieldset>` : ""}
      ${
        bodyDimensions.length
          ? `<label>How do you like your clothes to fit?
        <select name="fit"><option value="regular">Regular</option><option value="snug">Closer fit</option><option value="relaxed">Relaxed fit</option></select>
      </label><fieldset><legend>Your body measurements (cm)</legend><div class="size-advisor__measurements">${bodyDimensions.map((dimension) => `<label>${dimension.label}<input name="${dimension.key}" type="number" min="40" max="180" step="0.5" inputmode="decimal" placeholder="${hasProfileChart ? "Optional" : "Needed for recommendation"}" /></label>`).join("")}</div><small>Measure around your body with a soft tape. Flat garment widths are converted to circumference. The calculator leaves a small fit margin so borderline measurements move up a size.</small></fieldset>`
          : ""
      }
      <button class="btn btn-primary" type="button" data-size-advisor-submit>Recommend my size</button>
      <p class="size-advisor__result" data-size-result role="status" aria-live="polite" hidden></p>
    </form>
  </section>`;
}

function bindSizeAdvisor(containerId, columns, rows, advisorProduct = product, advisorColor = selectedColor, onRecommendation = null, title = "product") {
  const container = document.getElementById(containerId);
  const form = container?.querySelector("[data-size-advisor]");
  if (!form) return;
  const result = form.querySelector("[data-size-result]");
  form.addEventListener("input", () => {
    form
      .querySelectorAll('[aria-invalid="true"]')
      .forEach((field) => field.removeAttribute("aria-invalid"));
    result.hidden = true;
    result.textContent = "";
    result.className = "size-advisor__result";
  });
  const calculateRecommendation = (event) => {
    event.preventDefault();
    result.hidden = true;
    result.textContent = "";
    result.hidden = false;
    result.className = "size-advisor__result size-advisor__result--error";
    const invalidField = form.querySelector(":invalid");
    if (invalidField) {
      const label = sizeAdvisorFields[invalidField.name]?.label ||
        {
          chest: "Chest",
          waist: "Waist",
          hips: "Hips",
        }[invalidField.name] || "Measurement";
      result.textContent = invalidField.validationMessage
        ? `${label}: ${invalidField.validationMessage}`
        : `Please enter a valid ${label.toLowerCase()} before requesting a recommendation.`;
      invalidField.setAttribute("aria-invalid", "true");
      invalidField.focus();
      return;
    }
    const data = new FormData(form);
    const bodyDimensions = sizeGuideDimensions(columns);
    const profileDimensions = sizeGuideProfileDimensions(
      columns,
      bodyDimensions.map(({ columnIndex }) => columnIndex),
    );
    const customDimensions = sizeGuideCustomDimensions(columns, bodyDimensions, profileDimensions);
    const profile = [...profileDimensions, ...customDimensions]
      .map(({ key, label, columnIndex }) => ({
        key,
        label,
        value: Number(data.get(key)),
        columnIndex,
      }))
      .filter((item) => Number.isFinite(item.value) && item.value > 0);
    const measurements = sizeGuideDimensions(columns)
      .map(({ key, label, columnIndex }) => ({
        key,
        label,
        value: Number(data.get(key)),
        columnIndex,
      }))
      .filter(
        (measurement) =>
          Number.isFinite(measurement.value) && measurement.value > 0,
      );
    if (!measurements.length && !profile.length) {
      const availableMeasurements = [...profileDimensions, ...customDimensions, ...bodyDimensions]
        .map(({ label }) => label)
        .filter((label, index, labels) => label && labels.indexOf(label) === index);
      result.textContent = availableMeasurements.length
        ? `Enter at least one measurement (${availableMeasurements.join(", ")}) above to compare with this size chart.`
        : `This ${title} chart has no size measurements yet. Please use the size guide or contact the shop.`;
      return;
    }
    const fit = String(data.get("fit") || "regular");
    const targetEase = { snug: 5, regular: 9, relaxed: 15 }[fit] || 9;
    const boundaryMargin = 1;
    const ranked = rows
      .map((row, rowIndex) => {
        if (
          advisorProduct?.sizes?.length &&
          (!advisorProduct.sizes.includes(String(row.size)) ||
            stockFor(advisorProduct, String(row.size), typeof advisorColor === "function" ? advisorColor() : advisorColor) <= 0)
        )
          return null;
        let profileScore = 0;
        let profileUsed = 0;
        const fitWarnings = [];
        for (const item of profile) {
          const raw = String(row.values?.[item.columnIndex] || "").replace(
            ",",
            ".",
          );
          const values = [...raw.matchAll(/\d+(?:\.\d+)?/g)].map((match) =>
            Number(match[0]),
          );
          if (!values.length) continue;
          const low = Math.min(...values);
          const high = values.length > 1 ? Math.max(...values) : low;
          const midpoint = (low + high) / 2;
          const outside =
            item.value < low
              ? low - item.value
              : item.value > high
                ? item.value - high
                : 0;
          profileScore += outside * 2 + Math.abs(item.value - midpoint) * 0.05;
          profileUsed += 1;
        }
        let bodyScore = 0;
        let bodyUsed = 0;
        let hasMissingBodyChartValue = false;
        for (const measurement of measurements) {
          const garment = garmentCircumferenceCm(
            columns[measurement.columnIndex],
            row.values?.[measurement.columnIndex],
            measurement.key,
          );
          if (!Number.isFinite(garment)) {
            hasMissingBodyChartValue = true;
            continue;
          }
          const ease = garment - measurement.value;
          const requiredEase = targetEase + boundaryMargin;
          if (ease < requiredEase) fitWarnings.push({ label: measurement.label, ease, targetEase: requiredEase });
          const deficit = Math.max(0, requiredEase - ease);
          const extraRoom = Math.max(0, ease - requiredEase);
          // Undersizing is a hard penalty; a modest amount of extra room is safer.
          bodyScore += deficit * 6 + extraRoom * 0.12;
          bodyUsed += 1;
        }
        if (measurements.length && hasMissingBodyChartValue) return null;
        const used = bodyUsed + profileUsed;
        return used
          ? {
              size: String(row.size),
              bodyScore: bodyUsed ? bodyScore / bodyUsed : 0,
              profileScore: profileUsed ? profileScore / profileUsed : 0,
              hasProfileScore: profileUsed > 0,
              fitWarnings,
              fitsBody: bodyUsed > 0 && fitWarnings.length === 0,
              rowIndex,
            }
          : null;
      })
      .filter(Boolean);
    const bodyFits = measurements.length
      ? ranked.filter((candidate) => candidate.fitsBody)
      : [];
    const candidates = bodyFits.length ? bodyFits : ranked;
    candidates.sort(
      (a, b) =>
        a.bodyScore - b.bodyScore ||
        a.profileScore - b.profileScore ||
        a.rowIndex - b.rowIndex,
    );
    if (!ranked.length) {
      result.textContent =
        "No in-stock size has matching measurements in this chart. Please use the chart or contact us for help.";
      return;
    }
    const best = candidates[0];
    const profileBest = ranked
      .filter((candidate) => candidate.hasProfileScore)
      .sort(
        (a, b) =>
          a.profileScore - b.profileScore || a.rowIndex - b.rowIndex,
      )[0];
    const profileConflict = Boolean(
      measurements.length &&
        profileBest &&
        Math.abs(profileBest.rowIndex - best.rowIndex) > 1,
    );
    const alternativeScore = (candidate) => candidate.bodyScore + candidate.profileScore * 0.08;
    if (!best.fitWarnings.length && !profileConflict) onRecommendation?.(best.size);
    const alternative =
      !profileConflict &&
      !best.fitWarnings.length &&
      candidates[1] &&
      alternativeScore(candidates[1]) - alternativeScore(best) <= 2.5
        ? candidates[1]
        : null;
    const cautions = [];
    if (profileConflict) {
      cautions.push(
        `Your body measurements point to ${best.size}, but this chart’s ${profile.map(({ label }) => label).join(" and ")} ranges point to ${profileBest.size}. The chart gives conflicting guidance; confirm the product measurements before ordering.`,
      );
    }
    if (best.fitWarnings.length) {
      const warning = best.fitWarnings[0];
      const easeText = warning.ease < 0
        ? `${Math.abs(warning.ease).toFixed(1)} cm smaller than your ${warning.label.toLowerCase()} measurement`
        : `${warning.ease.toFixed(1)} cm of ease, below your selected ${fit} fit target of ${warning.targetEase} cm`;
      cautions.push(
        `${warning.label} has ${easeText}. No listed size meets your selected fit; check the chart before ordering.`,
      );
    }
    if (!cautions.length && best.bodyScore > 18) {
      cautions.push("The closest chart match is uncertain; double-check the measurements before ordering.");
    }
    if (!cautions.length) {
      cautions.push("This recommendation is calculated from the measurements and size ranges in this product’s chart.");
    }
    const caution = ` ${cautions.join(" ")}`;
    const alternativeNote = alternative
      ? ` ${alternative.size} is the next closest match; compare its chart measurements if you want another option.`
      : "";
    const recommendation = document.createElement("strong");
    recommendation.textContent = `${best.fitWarnings.length || profileConflict ? "Closest size" : "Recommended size"}: ${best.size}`;
    result.replaceChildren(
      recommendation,
      document.createTextNode(
        `${alternativeNote || "."}${caution}`,
      ),
    );
    result.className =
      "size-advisor__result size-advisor__result--recommendation";
  };
  form.addEventListener("submit", calculateRecommendation);
  form
    .querySelector("[data-size-advisor-submit]")
    ?.addEventListener("click", calculateRecommendation);
  form.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !event.target.matches("input")) return;
    event.preventDefault();
    calculateRecommendation(event);
  });
}

/* =========================================================
   STOCK
   ========================================================= */

function updateStockLine() {
  const stock = stockFor(product, selectedSize, selectedColor);

  const element = document.getElementById("stockLine");

  if (!element) return;

  const remaining = selectedSize
    ? variantStockRemaining(product, selectedSize, selectedColor)
    : null;
  const maxQuantity = selectedSize ? Math.min(10, remaining) : 10;
  selectedQuantity = Math.max(1, Math.min(selectedQuantity, maxQuantity || 1));
  const quantityValue = document.getElementById("qtyValue");
  const quantityInc = document.getElementById("qtyInc");
  const quantityDec = document.getElementById("qtyDec");
  const addButton = document.getElementById("addToCartBtn");
  const buyNowButton = document.getElementById("buyNowBtn");
  if (quantityValue) quantityValue.textContent = selectedQuantity;
  if (quantityInc)
    quantityInc.disabled = !selectedSize || selectedQuantity >= maxQuantity;
  if (quantityDec) quantityDec.disabled = selectedQuantity <= 1;
  if (selectedSize && remaining === 0) {
    if (addButton) addButton.disabled = true;
    if (buyNowButton) buyNowButton.disabled = true;
  } else {
    if (addButton) addButton.disabled = false;
    if (buyNowButton) buyNowButton.disabled = !isInStock(product);
  }

  if (!selectedSize && product.sizes?.length) {
    element.innerHTML =
      '<span class="stock-dot"></span>Choose a size to see how many are available';
    return;
  }
  if (stock === 0) {
    element.innerHTML = `

      <span class="stock-dot stock-dot--out"></span>
      Out of stock in this size

    `;
  } else if (remaining === 0) {
    element.innerHTML =
      '<span class="stock-dot stock-dot--out"></span>Maximum quantity for this size is already in your bag';
  } else {
    element.innerHTML = `

      <span class="stock-dot"></span>
      In stock in size ${escapeHtml(selectedSize)} — ships within 2 business days

    `;
  }
}

/* =========================================================
   ACCORDION
   ========================================================= */

function renderAccordion() {
  const accordion = document.getElementById("infoAccordion");

  if (!accordion) return;

  const defaults = [
    {
      title: "Shipping",

      body: "We ship inside Egypt only. Orders are processed within 1–3 business days, with delivery to Cairo &amp; Giza in 2–6 business days. Shipping fees are calculated based on your location and shown at checkout.",
    },

    {
      title: "Returns",

      body: 'We offer exchange only, within 14 days of delivery, for unused items in original condition with the invoice. Refunds are not available except in the case of a reported manufacturing defect. See our full <a href="refund-policy.html">Exchange &amp; Refund Policy</a>.',
    },

    {
      title: "Product Details",

      body: `${product.material || "Cotton blend"}. Designed in-house. Model is 183cm and wears size M.`,
    },
  ];
  const items = Array.isArray(product.infoSections)
    ? product.infoSections.filter((item) => item?.title && item?.body)
    : defaults;
  accordion.hidden = items.length === 0;

  accordion.innerHTML = items
    .map(
      (item, index) => `

      <div class="accordion-item">

        <button
          type="button"
          class="accordion-trigger"
          aria-expanded="false"
          aria-controls="acc-${index}"
          id="acc-trigger-${index}"
        >

          ${escapeHtml(item.title)}

          <span class="plus">
            ${icon("plus")}
          </span>

        </button>


        <div
          class="accordion-panel"
          id="acc-${index}"
          role="region"
          aria-labelledby="acc-trigger-${index}"
        >

          <div class="accordion-panel__inner">
            ${escapeHtml(item.body)
              .replace(/Exchange &amp; Refund Policy/g, '<a href="refund-policy.html">Exchange &amp; Refund Policy</a>')
              .replace(/\n/g, "<br>")}
          </div>

        </div>

      </div>

    `,
    )
    .join("");

  reattachAccordionOpen();
}

/* =========================================================
   ACCORDION EVENTS
   ========================================================= */

function reattachAccordionOpen() {
  document.querySelectorAll(".accordion-trigger").forEach((trigger) => {
    /*
     * Prevent duplicate listeners.
     */

    if (trigger.dataset.bound === "true") {
      return;
    }

    trigger.dataset.bound = "true";

    trigger.addEventListener("click", () => {
      const panel = document.getElementById(
        trigger.getAttribute("aria-controls"),
      );

      if (!panel) return;

      const isOpen = trigger.getAttribute("aria-expanded") === "true";

      trigger.setAttribute("aria-expanded", String(!isOpen));

      panel.style.maxHeight = isOpen ? "0px" : `${panel.scrollHeight}px`;
    });
  });
}

async function loadProductReviews() {
  const summary = document.getElementById('reviewsSummary');
  const list = document.getElementById('reviewsList');
  const formRoot = document.getElementById('reviewFormRoot');
  if (!summary || !list || !formRoot) return;
  try {
    const response = await fetch(`${API_ORIGIN}/api/products/${encodeURIComponent(slug)}/reviews`, { credentials: 'include', cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load reviews.');
    const data = await response.json();
    summary.innerHTML = `<div class="reviews-rating-summary"><strong>${data.average.toFixed(1)}</strong> <span class="review-stars" role="img" aria-label="${data.average.toFixed(1)} out of 5 stars">${renderStars(Math.round(data.average))}</span> <span>${data.count} ${data.count === 1 ? 'review' : 'reviews'}</span></div>`;
    list.innerHTML = data.reviews.length ? data.reviews.map(renderReviewCard).join('') : '<p class="text-muted">No reviews yet. Be the first to share your experience.</p>';
    bindReviewVotes(list);

    if (guestReviewOrderId && guestReviewToken) {
      const mineResponse = await fetch(`${API_ORIGIN}/api/products/${encodeURIComponent(slug)}/reviews/guest/mine`, {
        headers: { 'X-Review-Order': guestReviewOrderId, 'X-Review-Token': guestReviewToken },
        cache: 'no-store',
      });
      if (!mineResponse.ok) throw new Error('Could not check the guest order link.');
      const mine = await mineResponse.json();
      if (!mine.isVerifiedBuyer) {
        formRoot.innerHTML = '<p class="review-note">Anonymous reviews are available through the secure tracking link after a guest order is fulfilled.</p>';
        return;
      }
      renderReviewForm(mine, { anonymous: true });
      return;
    }

    let user;
    try {
      user = await getCurrentUser();
    } catch {
      formRoot.innerHTML = '<p class="review-note">Sign-in status is temporarily unavailable. Reviews are still shown above; refresh to check whether you can write one.</p>';
      return;
    }
    if (!user) {
      formRoot.innerHTML = '<p class="review-note">Have an account? <a href="account.html">Sign in</a> to review after your order is fulfilled; your account name will appear with your review. Checked out as a guest? <a href="track.html">Track your guest order</a> to leave an anonymous review after delivery.</p>';
      return;
    }
    if (user.role !== 'customer') {
      formRoot.innerHTML = '<p class="review-note">Sign in with a customer account to write a review.</p>';
      return;
    }
    const mineResponse = await fetch(`${API_ORIGIN}/api/products/${encodeURIComponent(slug)}/reviews/mine`, { credentials: 'include', cache: 'no-store' });
    if (!mineResponse.ok) throw new Error('Could not check review access.');
    const mine = await mineResponse.json();
    if (!mine.isVerifiedBuyer) {
      formRoot.innerHTML = '<p class="review-note">Reviews are available to customers with a fulfilled order for this product.</p>';
      return;
    }
    renderReviewForm(mine.review || mine);
  } catch (error) {
    summary.innerHTML = '<p class="text-muted">Reviews are temporarily unavailable.</p>';
    formRoot.innerHTML = '';
  }
}

function renderStars(rating) {
  return Array.from({ length: 5 }, (_, index) => `<span class="${index < rating ? 'is-filled' : ''}">★</span>`).join('');
}

function renderReviewCard(review) {
  const date = new Date(review.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  const photos = Array.isArray(review.photos) ? review.photos : [];
  const storeReply = review.storeReply
    ? `<section class="store-review-reply"><strong>Nuvanti Store replied</strong><p>${escapeHtml(review.storeReply).replace(/\n/g, '<br>')}</p>${review.storeReplyAt ? `<time>${escapeHtml(new Date(review.storeReplyAt).toLocaleDateString())}</time>` : ''}</section>`
    : '';
  return `<article class="customer-review" data-review-id="${escapeHtml(review.id)}"><div class="customer-review__head"><strong>${escapeHtml(review.reviewerName)}</strong><time>${escapeHtml(date)}</time></div><div class="review-stars" role="img" aria-label="${review.rating} out of 5 stars">${renderStars(review.rating)}</div>${review.comment ? `<p>${escapeHtml(review.comment).replace(/\n/g, '<br>')}</p>` : ''}${photos.length ? `<div class="review-photos">${photos.map((url) => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener"><img src="${escapeHtml(url)}" alt="Photo shared by ${escapeHtml(review.reviewerName)} with their review" loading="lazy" /></a>`).join('')}</div>` : ''}<div class="review-votes"><button type="button" data-review-vote="1" aria-pressed="${review.myVote === 1}">👍 Like <span data-vote-count="likes">${review.likes}</span></button><button type="button" data-review-vote="-1" aria-pressed="${review.myVote === -1}">👎 Dislike <span data-vote-count="dislikes">${review.dislikes}</span></button></div><small class="review-verified">Verified purchase</small>${storeReply}</article>`;
}

function bindReviewVotes(root) {
  root.querySelectorAll('[data-review-vote]').forEach((button) => {
    button.addEventListener('click', async () => {
      const card = button.closest('[data-review-id]');
      if (!card) return;
      const selected = Number(button.dataset.reviewVote);
      const currentlySelected = button.getAttribute('aria-pressed') === 'true';
      const vote = currentlySelected ? 0 : selected;
      card.querySelectorAll('[data-review-vote]').forEach((item) => { item.disabled = true; });
      try {
        const response = await fetch(`${API_ORIGIN}/api/products/${encodeURIComponent(slug)}/reviews/${encodeURIComponent(card.dataset.reviewId)}/vote`, {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vote }),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || 'Could not save your vote.');
        card.querySelector('[data-vote-count="likes"]').textContent = result.likes;
        card.querySelector('[data-vote-count="dislikes"]').textContent = result.dislikes;
        card.querySelectorAll('[data-review-vote]').forEach((item) => {
          item.setAttribute('aria-pressed', String(Number(item.dataset.reviewVote) === result.myVote));
        });
      } catch (error) {
        showToast(error.message, { icon: 'alertTriangle' });
      } finally {
        card.querySelectorAll('[data-review-vote]').forEach((item) => { item.disabled = false; });
      }
    });
  });
}

function renderReviewForm(existing = {}, { anonymous = false } = {}) {
  const root = document.getElementById('reviewFormRoot');
  let rating = Number(existing.rating) || 5;
  let photos = Array.isArray(existing.photos) ? [...existing.photos] : [];
  root.innerHTML = `<form id="customerReviewForm" class="customer-review-form"><h3>${existing.id ? 'Edit your review' : anonymous ? 'Write an anonymous review' : 'Write a review'}</h3><p class="review-note">${anonymous ? 'Your name will not be shown. Your review and selected photos will appear as Anonymous and stay linked to this guest order.' : 'Your name, rating, comment, and selected photos will be visible to other shoppers.'}</p><label>Rating</label><div class="review-star-picker" role="radiogroup" aria-label="Choose a rating">${[1,2,3,4,5].map((n) => `<button type="button" data-rating="${n}" role="radio" aria-checked="${n === rating}" aria-label="${n} star${n === 1 ? '' : 's'}">★</button>`).join('')}</div><label for="reviewComment">Your comment (optional)</label><textarea id="reviewComment" maxlength="3000" rows="4" placeholder="Share what you think about this product…">${escapeHtml(existing.comment || '')}</textarea><label for="reviewPhotos">Photos (optional, up to 4)</label><input type="file" id="reviewPhotos" accept="image/jpeg,image/png,image/webp" multiple /><div id="reviewPhotoPreviews" class="review-photo-previews"></div><p class="review-form-message" role="status"></p><button type="submit" class="btn btn-primary">${existing.id ? 'Update review' : 'Post review'}</button></form>`;
  const form = root.querySelector('#customerReviewForm');
  const message = form.querySelector('.review-form-message');
  const preview = form.querySelector('#reviewPhotoPreviews');
  const drawPhotos = () => { preview.innerHTML = photos.map((url, index) => `<span><img src="${escapeHtml(url)}" alt="Review photo ${index + 1}" /><button type="button" data-remove-photo="${index}" aria-label="Remove photo">×</button></span>`).join(''); preview.querySelectorAll('[data-remove-photo]').forEach((button) => button.addEventListener('click', () => { photos.splice(Number(button.dataset.removePhoto), 1); drawPhotos(); })); };
  drawPhotos();
  form.querySelectorAll('[data-rating]').forEach((button) => button.addEventListener('click', () => { rating = Number(button.dataset.rating); form.querySelectorAll('[data-rating]').forEach((star) => { star.setAttribute('aria-checked', String(Number(star.dataset.rating) === rating)); star.classList.toggle('is-filled', Number(star.dataset.rating) <= rating); }); }));
  form.querySelectorAll('[data-rating]').forEach((button) => button.classList.toggle('is-filled', Number(button.dataset.rating) <= rating));
  form.querySelector('#reviewPhotos').addEventListener('change', async (event) => {
    const files = [...event.target.files || []];
    event.target.value = '';
    if (photos.length + files.length > 4) { message.textContent = 'You can add up to 4 photos.'; return; }
    for (const file of files) {
      const payload = new FormData(); payload.append('image', file);
      try {
        const headers = anonymous ? { 'X-Review-Order': guestReviewOrderId, 'X-Review-Token': guestReviewToken } : undefined;
        const photoEndpoint = anonymous ? 'reviews/guest/photos' : 'reviews/photos';
        const response = await fetch(`${API_ORIGIN}/api/products/${encodeURIComponent(slug)}/${photoEndpoint}`, { method: 'POST', credentials: 'include', headers, body: payload });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || 'Photo upload failed.');
        photos.push(result.url); drawPhotos();
      } catch (error) { message.textContent = error.message; }
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('[type="submit"]'); button.disabled = true; message.textContent = 'Saving your review…';
    try {
      const endpoint = anonymous ? 'reviews/guest' : 'reviews';
      const body = { rating, comment: form.querySelector('#reviewComment').value, photos };
      if (anonymous) Object.assign(body, { orderId: guestReviewOrderId, token: guestReviewToken });
      const response = await fetch(`${API_ORIGIN}/api/products/${encodeURIComponent(slug)}/${endpoint}`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Could not save your review.');
      await loadProductReviews();
    } catch (error) { message.textContent = error.message; button.disabled = false; }
  });
}

/* =========================================================
   RELATED PRODUCTS
   ========================================================= */

async function loadRelated() {
  const element = document.getElementById("relatedGrid");
  const section = document.getElementById("relatedSection");
  if (!element || !section) return;
  let list;
  try {
    list = await fetchRelated(product, 4);
  } catch {
    section.hidden = true;
    return;
  }

  if (!list.length) {
    section.hidden = true;

    return;
  }

  element.innerHTML = list.map(productCardHTML).join("");

  bindProductCardEvents(element, {
    products: list,
    onCartChange: refreshCartDrawer,
  });
}

/* =========================================================
   RECENTLY VIEWED
   ========================================================= */

function saveRecentlyViewed() {
  let recent = getRecent().filter((item) => item !== product.slug);

  recent.unshift(product.slug);

  recent = recent.slice(0, 8);

  localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
}

function getRecent() {
  try {
    const stored = localStorage.getItem(RECENT_KEY);

    return stored ? JSON.parse(stored) : [];
  } catch {
    return [];
  }
}

async function loadRecentlyViewed() {
  const recent = getRecent().filter((item) => item !== product.slug);

  const section = document.getElementById("recentlyViewedSection");

  const grid = document.getElementById("recentlyViewedGrid");

  if (!section || !grid) return;

  if (!recent.length) {
    section.hidden = true;

    return;
  }

  const list = (
    await Promise.all(
      recent
        .slice(0, 4)
        .map((slug) => fetchProductBySlug(slug).catch(() => null)),
    )
  ).filter(Boolean);

  if (!list.length) {
    section.hidden = true;

    return;
  }

  grid.innerHTML = list.map(productCardHTML).join("");

  bindProductCardEvents(grid, {
    products: list,
    onCartChange: refreshCartDrawer,
  });
}

/* =========================================================
   HELPERS
   ========================================================= */

function capitalize(value) {
  if (!value) return "";

  return value.charAt(0).toUpperCase() + value.slice(1);
}

/*
 * Prevent product data from accidentally breaking
 * the gallery HTML if an image URL contains quotes.
 */

function escapeAttribute(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
