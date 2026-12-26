export const USER_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const group = `[${USER_CODE_ALPHABET}]{4}`;
const userCode = new RegExp(`^${group}-${group}$`);

export function isPairingCode(code: string) {
  return userCode.test(code);
}
