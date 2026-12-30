export const abdmConfig={
    clientId:process.env.ABDM_CLIENT_ID!,
    clientSecret:process.env.ABDM_CLIENT_SECRET!,
    gatewayURl:"https://dev.abdm.gov.in",
    abhaUrl:"https://abhasbx.abdm.gov.in/",
    refUri:"https://dev.cenaps.in",
    callbackBaseUrl: process.env.ABDM_CALLBACK_BASE_URL!,
    // HIU/HIP facility + requester identity (used as defaults when the caller omits them)
    hiuId: process.env.ABDM_HIU_ID || "IN2410002937",
    hipId: process.env.ABDM_HIP_ID || "IN2410002937",
    requesterIdValue: process.env.ABDM_REQUESTER_ID || "71-7867-5646-2634",
    requesterIdType: process.env.ABDM_REQUESTER_ID_TYPE || "HPRID",
}

