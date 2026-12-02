import type { DatabaseSync } from "node:sqlite";
import { createAuth } from "../../src/auth/auth.ts";
import { LOCAL_OWNER, type OwnerId } from "../../src/db/owner.ts";
import { createAuthApi } from "../../src/web/auth.ts";

/** Sign-in turned off, as with DEORBITAL_NO_SIGN_IN=1, for tests about something else. */
export const noSignIn = (db: DatabaseSync, owner: OwnerId = LOCAL_OWNER) => createAuthApi({ auth: createAuth(db, { required: false }), owner });
