import { execFileSync } from "node:child_process";
import path from "node:path";

const CLI = path.join(__dirname, "bin", "fidelius-cli");

const KEY_TTL_MS = 24 * 60 * 60 * 1000;

export type RawKeyMaterial = {
    privateKey: string; // keep server-side, never send
    publicKey: string; // raw 65-byte point, base64
    x509PublicKey: string; // SPKI/X.509 base64 — this is what ABDM exchanges
    nonce: string; // 32-byte base64
};

export type DhKeyMaterial = {
    cryptoAlg: "ECDH";
    curve: "Curve25519";
    dhPublicKey: {
        expiry: string;
        parameters: string;
        keyValue: string; // our x509 public key
    };
    nonce: string;
};

export type EncryptedBundle = {
    encryptedData: string; // base64 ciphertext+tag
    keyMaterial: DhKeyMaterial; // our (HIP) public key + nonce, sent to the HIU
};

function runCli(args: string[]): any {
    const out = execFileSync("sh", [CLI, ...args], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024, // bundles can be large
    });
    return JSON.parse(out);
}

export function generateKeyMaterial(): RawKeyMaterial {
    return runCli(["gkm"]);
}

/**
 * Decrypt one pushed entry. We are the requester (HIU); the HIP is the sender.
 * CLI: d <encrypted-data> <requester-nonce> <sender-nonce> <requester-private-key> <sender-public-key>
 * @returns the decrypted FHIR bundle as a JSON string.
 */
export function decryptBundle(params: {
    encryptedData: string;
    requesterPrivateKey: string; // our (HIU) stored private key
    requesterNonce: string;      // our (HIU) stored nonce
    senderPublicKey: string;     // HIP's dhPublicKey.keyValue from the push keyMaterial
    senderNonce: string;         // HIP's nonce from the push keyMaterial
}): string {
    const out = runCli([
        "d",
        params.encryptedData,
        params.requesterNonce,
        params.senderNonce,
        params.requesterPrivateKey,
        params.senderPublicKey,
    ]);
    return out?.decryptedData ?? out?.data ?? out;
}

/**
 *
 * @param bundleJson     the FHIR DocumentBundle as a JSON string
 * @param hiuPublicKey   HIU's dhPublicKey.keyValue (x509 base64) from the request callback
 * @param hiuNonce       HIU's 32-byte nonce from the request callback
 * @returns              encryptedData + our keyMaterial to send alongside it
 */
export function encryptBundle(
    bundleJson: string,
    hip: RawKeyMaterial,
    hiuPublicKey: string,
    hiuNonce: string
): EncryptedBundle {
    const { encryptedData } = runCli([
        "e",
        bundleJson,
        hip.nonce,
        hiuNonce,
        hip.privateKey,
        hiuPublicKey,
    ]);

    return {
        encryptedData,
        keyMaterial: {
            cryptoAlg: "ECDH",
            curve: "Curve25519",
            dhPublicKey: {
                expiry: new Date(Date.now() + KEY_TTL_MS).toISOString(),
                parameters: "Curve25519/32byte random key",
                keyValue: hip.x509PublicKey,
            },
            nonce: hip.nonce,
        },
    };
}


