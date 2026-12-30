import { publicEncrypt, constants } from 'crypto';
import { getCertificate } from './certificate';

// add PEM armour if the key comes as bare base64 DER
const toPem = (keyOrDer: string) =>
  keyOrDer.includes('BEGIN')
    ? keyOrDer
    : `-----BEGIN PUBLIC KEY-----\n${keyOrDer.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----`;

// read the certificate's algorithm string → the exact RSA options
const pickEncryptOptions = (algorithm: string) => {
  const a = (algorithm || '').toUpperCase();

  if (a.includes('OAEP')) {
    const hash = a.includes('SHA-256') ? 'sha256' : 'sha1'; // M1 names SHA-1
    return {
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: hash,   // the digest
      mgf1Hash: hash,   // the mask generation function (MGF1)
    };
  }
  // M4 registries: "RSA/ECB/PKCS1Padding"
  return { padding: constants.RSA_PKCS1_PADDING };
};

export const encrypt = async (value: string): Promise<string> => {
  const { publicKey, algorithm } = await getCertificate();

  const encrypted = publicEncrypt(
    { key: toPem(publicKey), ...pickEncryptOptions(algorithm) },
    Buffer.from(value, 'utf8'),
  );

  return encrypted.toString('base64');
};


encrypt("uppalmayank070202@sbx");