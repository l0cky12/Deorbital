export type OwnerId = string & { readonly __brand: "OwnerId" };

/** The single owner of a single-user install. Seeded by 0001_users.sql. */
export const LOCAL_OWNER = "local" as OwnerId;
