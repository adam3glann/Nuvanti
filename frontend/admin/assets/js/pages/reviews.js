import { initAdminShell } from '../components/shell.js?v=admin-review-nav-1';
import { escapeHtml } from '../components/utils.js';
import { confirmDialog } from '../components/confirmDialog.js';
import { showAdminToast } from '../components/toast.js';
import { deleteReview, fetchAdminReviews, saveReviewReply, setReviewHidden } from '../services/reviewService.js';

const session = initAdminShell({ page: 'reviews', title: 'Product Reviews' });

let reviews = [];
let totalReviews = 0;
let currentPage = 1;
const pageSize = 50;

if (session) init();

async function init() {
  document.getElementById('reviewFilter').addEventListener('change', () => { currentPage = 1; load(); });
  await load();
}

async function load() {
  const root = document.getElementById('reviewsRoot');
  root.innerHTML = '<div class="card admin-empty">Loading reviews…</div>';
  try {
    const result = await fetchAdminReviews({ visibility: document.getElementById('reviewFilter').value, limit: pageSize, offset: (currentPage - 1) * pageSize });
    reviews = result.items;
    totalReviews = result.total;
    if (currentPage > 1 && (currentPage - 1) * pageSize >= totalReviews) {
      currentPage = Math.max(1, Math.ceil(totalReviews / pageSize));
      return load();
    }
    const first = totalReviews ? (currentPage - 1) * pageSize + 1 : 0;
    document.getElementById('reviewSummary').textContent = `${totalReviews} review${totalReviews === 1 ? '' : 's'} · Showing ${first}–${Math.min(currentPage * pageSize, totalReviews)}`;
    render();
  } catch (error) {
    root.innerHTML = `<div class="card admin-empty"><h3>Couldn’t load reviews</h3><p>${escapeHtml(error.message)}</p><button class="btn btn-outline" id="retryReviews">Try again</button></div>`;
    root.querySelector('#retryReviews').addEventListener('click', load);
  }
}

function render() {
  const filter = document.getElementById('reviewFilter').value;
  const visible = reviews.filter((review) => filter === 'all' || (filter === 'hidden' ? review.isHidden : !review.isHidden));
  const root = document.getElementById('reviewsRoot');
  if (!visible.length) {
    root.innerHTML = '<div class="card admin-empty"><h3>No reviews here</h3><p>Reviews will appear here after customers post them.</p></div>';
    renderPagination();
    return;
  }
  root.innerHTML = visible.map(renderReview).join('');
  renderPagination();
  root.querySelectorAll('[data-reply-form]').forEach((form) => form.addEventListener('submit', onSaveReply));
  root.querySelectorAll('[data-toggle-hidden]').forEach((button) => button.addEventListener('click', onToggleHidden));
  root.querySelectorAll('[data-delete-review]').forEach((button) => button.addEventListener('click', onDelete));
}

function renderPagination() {
  const mount = document.getElementById('reviewsPagination');
  const pages = Math.max(1, Math.ceil(totalReviews / pageSize));
  mount.innerHTML = totalReviews > pageSize ? `<div class="pagination"><button class="btn btn-outline btn-sm" id="reviewsPrev" ${currentPage <= 1 ? 'disabled' : ''}>Previous</button><span>Page ${currentPage} of ${pages}</span><button class="btn btn-outline btn-sm" id="reviewsNext" ${currentPage >= pages ? 'disabled' : ''}>Next</button></div>` : '';
  mount.querySelector('#reviewsPrev')?.addEventListener('click', () => { currentPage -= 1; load(); });
  mount.querySelector('#reviewsNext')?.addEventListener('click', () => { currentPage += 1; load(); });
}

function renderReview(review) {
  const photos = Array.isArray(review.photos) ? review.photos : [];
  const date = new Date(review.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return `<article class="card admin-review-card" data-id="${escapeHtml(review.id)}">
    <div class="admin-review-card__head"><div><strong>${escapeHtml(review.productName)}</strong><span> · ${escapeHtml(review.reviewerName)}</span><time>${escapeHtml(date)}</time></div><span class="admin-review-status ${review.isHidden ? 'is-hidden' : ''}">${review.isHidden ? 'Hidden' : 'Visible'}</span></div>
    <div class="admin-review-stars" aria-label="${review.rating} out of 5 stars">${'★'.repeat(review.rating)}${'☆'.repeat(5 - review.rating)}</div>
    <p class="admin-review-comment">${escapeHtml(review.comment).replace(/\n/g, '<br>')}</p>
    ${photos.length ? `<div class="admin-review-photos">${photos.map((url) => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener"><img src="${escapeHtml(url)}" alt="Photo included with this review" loading="lazy" /></a>`).join('')}</div>` : ''}
    <div class="admin-review-votes"><span>👍 ${review.likes}</span><span>👎 ${review.dislikes}</span></div>
    <form data-reply-form data-id="${escapeHtml(review.id)}"><label for="reply-${escapeHtml(review.id)}">Official reply · shown as Nuvanti Store</label><textarea id="reply-${escapeHtml(review.id)}" name="reply" rows="3" maxlength="3000" placeholder="Write an official response…">${escapeHtml(review.adminReply || '')}</textarea><div class="admin-review-actions"><button class="btn btn-primary btn-sm" type="submit">Save reply</button><button class="btn btn-outline btn-sm" type="button" data-toggle-hidden data-id="${escapeHtml(review.id)}" data-hidden="${review.isHidden}">${review.isHidden ? 'Show review' : 'Hide review'}</button><button class="btn btn-danger btn-sm" type="button" data-delete-review data-id="${escapeHtml(review.id)}">Delete</button></div></form>
  </article>`;
}

async function onSaveReply(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const id = form.dataset.id;
  const button = form.querySelector('[type="submit"]');
  button.disabled = true;
  try {
    await saveReviewReply(id, new FormData(form).get('reply'));
    showAdminToast('Official reply saved.', 'success');
    await load();
  } catch (error) {
    showAdminToast(error.message, 'error');
    button.disabled = false;
  }
}

async function onToggleHidden(event) {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await setReviewHidden(button.dataset.id, button.dataset.hidden !== 'true');
    showAdminToast(button.dataset.hidden === 'true' ? 'Review is visible in the store.' : 'Review hidden from the store.', 'success');
    await load();
  } catch (error) {
    showAdminToast(error.message, 'error');
    button.disabled = false;
  }
}

async function onDelete(event) {
  const button = event.currentTarget;
  const review = reviews.find((item) => item.id === button.dataset.id);
  if (!await confirmDialog({ title: 'Delete review?', body: `Delete this review for “${escapeHtml(review?.productName || 'this product')}”? This also removes its reply and votes.`, confirmLabel: 'Delete review', danger: true })) return;
  button.disabled = true;
  try {
    await deleteReview(button.dataset.id);
    showAdminToast('Review deleted.', 'success');
    await load();
  } catch (error) {
    showAdminToast(error.message, 'error');
    button.disabled = false;
  }
}
