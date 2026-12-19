import { handleAdminCheckIn } from './admin-check-in-http.js';
import { initializeCheckInRows, loadAdminCheckIn, mutateAdminCheckIn, publicCheckInState, reconcileCheckInIdentity, refreshCheckInDetails, saveAdminEmergencyContact } from './admin-check-in-store.js';

export default async function handler(req, res) {
  return handleAdminCheckIn(req, res, ['GET', 'PATCH'], async (options) => {
    if (req.method === 'GET') return publicCheckInState(await loadAdminCheckIn({ ...options, cacheRead: true }));
    if (options.input.action === 'initialize') return initializeCheckInRows(options);
    if (options.input.action === 'reconcile-identity') return reconcileCheckInIdentity(options);
    if (options.input.action === 'refresh-details') return publicCheckInState(await refreshCheckInDetails(options));
    if (options.input.action === 'save-emergency-contact') return publicCheckInState(await saveAdminEmergencyContact(options));
    return publicCheckInState(await mutateAdminCheckIn(options));
  });
}
