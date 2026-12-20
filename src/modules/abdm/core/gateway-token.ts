import axios from 'axios';
import { abdmConfig } from './config';
import { randomUUID } from 'crypto';
import { toAbdmError } from './errors';

let cached: { token: string; expiresAt: number } | null = null;

export const getToken = async (): Promise<string> => {
    if (cached && Date.now() < cached.expiresAt - 60_000) {
        return cached.token;
    }
    try {
        const res = await axios.post(`${abdmConfig.gatewayURl}/api/hiecm/gateway/v3/sessions`,
            {
                clientId: abdmConfig.clientId,
                clientSecret: abdmConfig.clientSecret,
                grantType: 'client_credentials'
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                    'REQUEST-ID': randomUUID(),
                    'TIMESTAMP': new Date().toISOString(),
                    'X-CM-ID': 'sbx',
                }
            }
        )
        const { accessToken, refreshToken, expiresIn } = res.data;
        cached = { token: accessToken, expiresAt: Date.now() + expiresIn * 1000 };
        return accessToken;
    } catch (error) {
        const e = toAbdmError(error);
        throw e;
    }
}





