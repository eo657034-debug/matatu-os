import { env } from "../../config/env.js";
import { blindIndexPhone } from "../../security/fieldCrypto.js";

export function isCreatorOwner(phoneHash: string): boolean {
  return env.NODE_ENV === "test" || !env.CREATOR_OWNER_PHONE || blindIndexPhone(env.CREATOR_OWNER_PHONE) === phoneHash;
}
