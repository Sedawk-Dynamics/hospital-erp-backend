import tokens from "razorpay/dist/types/tokens";
import { abdmRequest } from "../core/abdm-client";
import { encrypt } from "../core/crypto";
import { toAbdmError } from "../core/errors";
import { prisma } from "../../../config/database";
import { abhaAddressType, fetchAuthMethodsType, loginAadharNumberType, loginAbhaNumberType, loginMobileOtpType, selectAbhaType, sendAadharOtpType, sendMobileOtpType, verifyAadharOtpType, verifyLoginMobileOtpType, verifyMobileOtpType } from "./validation";
import { respondToFeedbackSchema } from "@/modules/compliance/compliance.validation";
import { abdmConfig } from "../core/config";
import { randomUUID } from "crypto";

export const sendAadharOtp = async (data: sendAadharOtpType) => {
  const loginId = await encrypt(data.aadhaar);
  try {
    const res = await abdmRequest({
      method: "POST",
      url: '/abha/api/v3/enrollment/request/otp',
      data: {
        txnId: data.txnId ?? "",
        scope: ['abha-enrol'],
        loginHint: 'aadhaar',
        loginId,
        otpSystem: 'aadhaar',
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}

export const verifyAadhaarOtp = async (data: verifyAadharOtpType) => {
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/enrollment/enrol/byAadhaar",
      data: {
        authData: {
          authMethods: ["otp"],
          otp: {
            txnId: data.txnId ?? "",
            otpValue: await encrypt(data.otp),   // ← encrypt
            mobile: data.mobile,                  // ← plain, correct
          },
        },
        consent: { code: "abha-enrollment", version: "1.4" },
      },
    });

    // abdmRequest returns the body; ABHA number is nested under ABHAProfile
    const abhaNumber = res?.ABHAProfile?.ABHANumber;
    // When the ABHA already exists, the profile carries its preferred address;
    // on a fresh ABHA this is absent and the address is set later in createAbhaAddress.
    const existingAbhaAddress = res?.ABHAProfile?.preferredAddress;
    if (data.patientId && abhaNumber) {
      await prisma.patient.update({
        where: { id: data.patientId },
        data: {
          abhaNumber,
          ...(existingAbhaAddress
            ? { abhaAddress: existingAbhaAddress, abhaLinked: true, abhaLinkedAt: new Date() }
            : {}),
        },
      });
    }
    return res;
  } catch (error) {
    throw toAbdmError(error);
  }
};

export const sendMobileOtp = async (data: sendMobileOtpType) => {
  const loginId = await encrypt(data.mobile);
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/enrollment/request/otp",
      data: {
        txnId: data.txnId,                        // required — threads from Call 2
        scope: ["abha-enrol", "mobile-verify"],
        loginHint: "mobile",
        loginId,
        otpSystem: "abdm",                        // ← "abdm", not "aadhaar"
      },
    });
    return res;
  } catch (error) {
    throw toAbdmError(error);
  }
};

export const verifyMobileOtp = async (data: verifyMobileOtpType) => {
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/enrollment/auth/byAbdm",
      data: {
        scope: ["abha-enrol", "mobile-verify"],
        authData: {
          authMethods: ["otp"],
          otp: {
            txnId: data.txnId,
            otpValue: await encrypt(data.otp),    // otp encrypted
          },
        },
      },
    });
    return res;
  } catch (error) {
    throw toAbdmError(error);
  }
};

export const getAddressSuggestions = async (txnId: string) => {
  try {
    const res = await abdmRequest({
      method: "GET",
      url: "abha/api/v3/enrollment/enrol/suggestion",
      headers: { 'TRANSACTION_ID': txnId }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}

export const createAbhaAddress = async (data: abhaAddressType) => {
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "abha/api/v3/enrollment/enrol/abha-address",
      data: {
        txnId: data.txnId ?? "",
        abhaAddress: data.abhaAddress,
        preferred: 1
      }
    })
    const abhaAddress = res?.preferredAbhaAddress;
    if (data.patientId && abhaAddress) {
      await prisma.patient.update({
        where: { id: data.patientId },
        data: { abhaAddress, abhaLinked: true, abhaLinkedAt: new Date() },
      });
    }
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}

export const getProfile = async (userToken: string) => {
  try {
    const res = await abdmRequest({
      method: "GET",
      url: "abha/api/v3/profile/account",
      userToken
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}

export const getAbdmCard = async (userToken: string) => {
  try {
    const res = await abdmRequest({
      method: "GET",
      url: "abha/api/v3/profile/account/abha-card",
      userToken,
      responseType: "arraybuffer"
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}


export const downloadAbhaCard = async (token: string) => {
  try {
    const res = await abdmRequest({
      method: "GET",
      url: "/abha/api/v3/profile/account/download-abha-card",
      userToken: token,
      responseType: "arraybuffer",   // ← PDF is binary
    });
    return res;
  } catch (error) {
    throw toAbdmError(error);
  }
};

export const loginWithMobileNumber = async (data: loginMobileOtpType) => {
  const phone = data.phone;
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: `/abha/api/v3/profile/login/request/otp`,
      headers: {
        "REQUEST-ID": requestId
      },
      data: {
        scope: ["abha-login", "mobile-verify"],
        loginHint: "mobile",
        loginId: await encrypt(phone),
        otpSystem: "abdm"
      }
    })

    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}

export const verifyMobilePhoneOtp = async (data: verifyLoginMobileOtpType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: `/abha/api/v3/profile/login/verify`,
      headers: {
        "REQUEST-ID": requestId
      },
      data: {
        scope: [
          "abha-login",
          "mobile-verify"],
        authData: {
          authMethods: ["otp"],
          otp: {
            txnId: data.txnId,
            otpValue: await encrypt(data.otp)
          }
        }
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}


// Login - Mobile Number, step 3 of 3: confirm the chosen ABHA account.
// T-token comes from the verify step; the returned token is the X-token for profile calls.
export const selectAbha = async (data: selectAbhaType) => {
  try {
    const res = await abdmRequest({
      method: "POST",
      url: `/abha/api/v3/profile/login/verify/user`,
      headers: {
        "T-token": `Bearer ${data.tToken}`,
      },
      data: {
        ABHANumber: data.abhaNumber,
        txnId: data.txnId,
      }
    })

    // ABDM verify/user returns only tokens; the address comes from the chosen account (sent by the client).
    if (data.patientId) {
      await prisma.patient.update({
        where: { id: data.patientId },
        data: {
          abhaNumber: data.abhaNumber,
          abhaAddress: data.abhaAddress,
          abhaLinked: true,
          abhaLinkedAt: new Date(),
        },
      });
    }

    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}


// Login with ABHA number via Aadhaar OTP — step 1: send the Aadhaar OTP.
export const loginAbhaNumber = async (data: loginAbhaNumberType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: `/abha/api/v3/profile/login/request/otp`,
      headers: {
        "REQUEST-ID": requestId
      },
      data: {
        scope: ["abha-login", "aadhaar-verify"],
        loginHint: "abha-number",
        loginId: await encrypt(data.abhaNumber),
        otpSystem: "aadhaar"
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}



// Login with ABHA number via Aadhaar OTP — step 2: verify the OTP.
// Returns the user X-token (`token`) and the account; no verify/user needed (ABHA number is one account).
export const veriyAbhaNumber = async (data: { otp: string; txnId: string }) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: `/abha/api/v3/profile/login/verify`,
      headers: {
        "REQUEST-ID": requestId
      },
      data: {
        scope: ["abha-login", "aadhaar-verify"],
        authData: {
          authMethods: ["otp"],
          otp: {
            txnId: data.txnId,
            otpValue: await encrypt(data.otp)
          }
        }
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}



// Login with ABHA number via mobile OTP — step 1: send the OTP to the ABHA-registered mobile.
export const loginAbhaNumberMobile = async (data: loginAbhaNumberType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: `/abha/api/v3/profile/login/request/otp`,
      headers: {
        "REQUEST-ID": requestId
      },
      data: {
        scope: ["abha-login", "mobile-verify"],
        loginHint: "abha-number",
        loginId: await encrypt(data.abhaNumber),
        otpSystem: "abdm"
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}



// Login with ABHA number via mobile OTP — step 2: verify the OTP.
// Returns the user X-token (`token`); ABHA number maps to one account.
export const veriyAbhaNumberMobile = async (data: { otp: string; txnId: string }) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: `/abha/api/v3/profile/login/verify`,
      headers: {
        "REQUEST-ID": requestId
      },
      data: {
        scope: ["abha-login", "mobile-verify"],
        authData: {
          authMethods: ["otp"],
          otp: {
            txnId: data.txnId,
            otpValue: await encrypt(data.otp)
          }
        }
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}


export const fetchAuthMethods = async (data: fetchAuthMethodsType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/phr/web/login/abha/search",
      headers: { "REQUEST-ID": requestId },
      data: {
        abhaAddress: data.abhaAddress
      }
    })

    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}


export const requestAbhaAddressMobileOtp = async (data: fetchAuthMethodsType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/phr/web/login/abha/request/otp",
      headers: { "REQUEST-ID": requestId },
      data: {
        scope: [
          "abha-address-login",
          "mobile-verify"
        ],
        loginHint: "abha-address",
        loginId: await encrypt(data.abhaAddress),
        otpSystem: "abdm",
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}


export const verifyAbhaAddressMobileOtp = async (data: verifyLoginMobileOtpType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/phr/web/login/abha/verify",
      headers: { "REQUEST-ID": requestId },
      data: {
        scope: [
          "abha-address-login",
          "mobile-verify"
        ],
        authData: {
          authMethods: [
            "otp"
          ],
          otp: {
            txnId: data.txnId,
            otpValue: await encrypt(data.otp)
          }
        }
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}

export const fetchAbhaAddressProfile = async (userToken: string) => {
  try {
    const res = await abdmRequest({
      method: "GET",
      url: "/abha/api/v3/phr/web/login/profile/abha-profile",
      userToken,
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}



export const requestAadharOtp = async (data: fetchAuthMethodsType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/phr/web/login/abha/request/otp",
      headers: { "REQUEST-ID": requestId },
      data: {
        scope: [
          "abha-address-login",
          "aadhaar-verify"
        ],
        loginHint: "abha-address",
        loginId: await encrypt(data.abhaAddress),
        otpSystem: "aadhaar",
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}



export const verifyAadharOtp = async (data: verifyLoginMobileOtpType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/phr/web/login/abha/verify",
      headers: { "REQUEST-ID": requestId },
      data: {
        scope: [
          "abha-address-login",
          "aadhaar-verify"
        ],
        authData: {
          authMethods: [
            "otp"
          ],
          otp: {
            txnId: data.txnId,
            otpValue: await encrypt(data.otp)
          }
        }
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}



export const requestAadharNumberOtp = async (data: loginAadharNumberType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/profile/login/request/otp",
      headers: { "REQUEST-ID": requestId },
      data: {
        scope: [
          "abha-login",
          "aadhaar-verify"
        ],
        loginHint: "aadhaar",
        loginId: await encrypt(data.aadharNumber),
        otpSystem: "aadhaar",
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}


export const verifyAadharNumberOtp = async (data: verifyLoginMobileOtpType) => {
  const requestId = randomUUID();
  try {
    const res = await abdmRequest({
      method: "POST",
      url: "/abha/api/v3/profile/login/verify",
      headers: { "REQUEST-ID": requestId },
      data: {
        scope: [
          "abha-login",
          "aadhaar-verify"
        ],
        authData: {
          authMethods: [
            "otp"
          ],
          otp: {
            txnId: data.txnId,
            otpValue: await encrypt(data.otp)
          }
        }
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}