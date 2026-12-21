import { abdmRequest } from './abdm-client';
import { toAbdmError } from './errors';

let cached: { publicKey: string; algorithm: string; expiresAt: number } | null = null;

export const getCertificate = async () => {
    if (cached && Date.now() < cached.expiresAt) {
        return cached;
    }
    try {
        const data = await abdmRequest({
            method: 'GET',
            url: '/abha/api/v3/profile/public/certificate',
        });

        cached = {
            publicKey: data.publicKey,
            algorithm: data.encryptionAlgorithm, // read it — never hardcode padding
            expiresAt: Date.now() + 60 * 60 * 1000, // e.g. 1 hour
        };
        return cached;
    } catch (error) {
        const e = toAbdmError(error)
        throw e;
    }

};