import { API_ORIGIN as API } from '../config.js';

async function request(path, options = {}) {
  const response = await fetch(`${API}/api/admin${path}`, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (response.status === 204) return true;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'Review request failed.');
  return body;
}

export const fetchAdminReviews = ({ visibility = 'all', limit = 50, offset = 0 } = {}) => {
  const params = new URLSearchParams({ visibility, limit: String(limit), offset: String(offset) });
  return request(`/reviews?${params}`);
};
export const saveReviewReply = (id, reply) => request(`/reviews/${encodeURIComponent(id)}/reply`, { method: 'POST', body: JSON.stringify({ reply }) });
export const setReviewHidden = (id, isHidden) => request(`/reviews/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ isHidden }) });
export const deleteReview = (id) => request(`/reviews/${encodeURIComponent(id)}`, { method: 'DELETE' });
