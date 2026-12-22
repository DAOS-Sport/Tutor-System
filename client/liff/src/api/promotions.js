import { callApi } from './client';
import { mockDb } from './mock';

export const promotionsApi = {
  list: (venueId) => callApi('/promotions', { method: 'get', params: venueId ? { venue: venueId } : undefined, skipAuthRedirect: true }, () => mockDb.promotions()),
  preview: (payload) =>
    callApi('/promotions/preview', { method: 'post', data: payload, skipAuthRedirect: true }, () => mockDb.previewPromotion(payload)),
};
