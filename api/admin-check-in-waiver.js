import { handleAdminCheckIn } from './admin-check-in-http.js';
import { importCheckInWaivers, mutateAdminCheckInWaiver, publicCheckInState } from './admin-check-in-store.js';

export default async function handler(req, res) {
  return handleAdminCheckIn(req, res, ['PATCH'], async (options) => options.input.action === 'import'
    ? importCheckInWaivers(options)
    : publicCheckInState(await mutateAdminCheckInWaiver(options)));
}
