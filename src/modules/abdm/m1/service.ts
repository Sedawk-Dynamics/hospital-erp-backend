import tokens from "razorpay/dist/types/tokens";
import { abdmRequest } from "../core/abdm-client";
import { encrypt } from "../core/crypto";
import { toAbdmError } from "../core/errors";
import { prisma } from "../../../config/database";
import { abhaAddressType, sendAadharOtpType, sendMobileOtpType, verifyAadharOtpType, verifyMobileOtpType } from "./validation";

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