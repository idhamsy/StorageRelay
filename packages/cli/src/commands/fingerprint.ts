import { fingerprintOf, keyId } from "@storagerelay/crypto";

/** The 16-hex fingerprint of a raw master key. */
export async function fingerprint(masterRaw: Uint8Array): Promise<string> {
  return fingerprintOf(await keyId(masterRaw));
}
