import { generateKeyPairSync, randomBytes, KeyObject } from 'crypto';


export type GeneratedKeyMaterial = {
  privateKey: KeyObject; // keep server-side, never send
  nonce: string;
  keyMaterial: {
    cryptoAlg: 'ECDH';
    curve: 'curve25519';
    dhPublicKey: {
      expiry: string;
      parameters: 'Ephemeral public key';
      keyValue: string; // Base64, X.509 SubjectPublicKeyInfo (DER)
    };
    nonce: string;
  };
};

export const generateKeyMaterial = (ttlMs = 24 * 60 * 60 * 1000): GeneratedKeyMaterial => {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');

  const keyValue = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const nonce = randomBytes(32).toString('base64');

  return {
    privateKey,
    nonce,
    keyMaterial: {
      cryptoAlg: 'ECDH',
      curve: 'curve25519',
      dhPublicKey: {
        expiry: new Date(Date.now() + ttlMs).toISOString(),
        parameters: 'Ephemeral public key',
        keyValue,
      },
      nonce,
    },
  };
};
