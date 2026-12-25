/** A CRM's token endpoint refused the sign-in itself (revoked, expired, the app removed, the user gone), so only a person can fix it. Canon's own app settings being wrong, or the CRM being busy or down, is not that. */
export const signInRefused = (status: number, body: string): boolean =>
  status >= 400 && status < 500 && /invalid_grant|BAD_REFRESH_TOKEN|inactive_user|inactive_org|invalid_app_access/.test(body) && !/rate.?limit|rate exceeded/i.test(body);

/** A CRM read refused for its token, as the connectors word it. */
export const UNAUTHORIZED = /API error 401\b/;
