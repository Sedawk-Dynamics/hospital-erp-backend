import axios, { AxiosRequestConfig } from 'axios';
import { randomUUID } from 'crypto';
import { abdmConfig } from './config';
import { getToken } from './gateway-token';
import { toAbdmError } from './errors';


const client = axios.create({
    baseURL: abdmConfig.abhaUrl,            // https://abhasbx.abdm.gov.in
    headers: { 'Content-Type': 'application/json' },
});

// attach gateway token + mandatory headers on EVERY call
client.interceptors.request.use(async (cfg) => {
    const token = await getToken();
    cfg.headers['Authorization'] = `Bearer ${token}`;
    cfg.headers['REQUEST-ID'] = cfg.headers['REQUEST-ID'] ?? randomUUID(); // keep a caller-supplied id so it can be stored/matched
    cfg.headers['TIMESTAMP'] = new Date().toISOString(); // UTC ISO + Z
    return cfg;
});

export const abdmRequest = async (cfg: AxiosRequestConfig & { userToken?: string }) => {
    const { userToken, headers, ...rest } = cfg;
    try {
        const res = await client.request({
            ...rest,
            headers: {
                ...headers,                                               // per-call headers, e.g. X-CM-ID
                ...(userToken ? { 'X-token': `Bearer ${userToken}` } : {}),
            },
        })
        return res.data;
    } catch (error) {
        const e = toAbdmError(error);
        throw e;
    }
}




