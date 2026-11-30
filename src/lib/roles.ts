export const SUPER_ADMIN_EMAIL = "md.kamrujjaman092@gmail.com";

export function isSuperAdminEmail(email: unknown): boolean {
  return typeof email === "string" &&
    email.trim().toLowerCase() === SUPER_ADMIN_EMAIL;
}
