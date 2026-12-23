import crypto from "crypto";

// Encrypts a phone number the way the M4 (HPR) APIs require:
// RSA/ECB/PKCS1Padding using the HPR public cert, base64 out.
// Pass your gateway session token; it fetches the cert and encrypts.
export async function encryptHprMobile(
  mobile: string,
  sessionToken: string
): Promise<string> {
  const res = await fetch(
    "https://apihspsbx.abdm.gov.in/v4/int/api/v1/auth/cert",
    { headers: { Authorization: `Bearer ${sessionToken}` } }
  );
  let raw = (await res.text()).trim();
  console.log("CERT RESPONSE:\n", raw.slice(0, 200), "\n---");

  // if JSON-wrapped, pull the string value out
  if (raw.startsWith("{")) {
    const o = JSON.parse(raw);
    raw = (o.publicKey || o.certificate || o.data || "").trim();
  }

  let publicKey: crypto.KeyObject;
  if (raw.includes("BEGIN CERTIFICATE")) {
    // X.509 cert -> extract its public key
    publicKey = new crypto.X509Certificate(raw).publicKey;
  } else {
    const pem = raw.includes("BEGIN")
      ? raw
      : `-----BEGIN PUBLIC KEY-----\n${raw}\n-----END PUBLIC KEY-----`;
    publicKey = crypto.createPublicKey(pem);
  }

  const encrypted = crypto.publicEncrypt(
    { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(mobile, "utf8")
  );
  return encrypted.toString("base64");
}

// Encrypts an ABHA address (or any value) the way M1/PHR login APIs require:
// RSA with the ABHA public certificate, base64 out. Pass a gateway session token.
export async function encryptAbhaValue(
  value: string,
  sessionToken: string
): Promise<string> {
  const res = await fetch(
    "https://abhasbx.abdm.gov.in/abha/api/v3/profile/public/certificate",
    {
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        "REQUEST-ID": crypto.randomUUID(),
        TIMESTAMP: new Date().toISOString(),
        "X-CM-ID": "sbx",
      },
    }
  );
  const { publicKey, encryptionAlgorithm } = (await res.json()) as {
    publicKey: string;
    encryptionAlgorithm: string;
  };

  const pem = publicKey.includes("BEGIN")
    ? publicKey
    : `-----BEGIN PUBLIC KEY-----\n${publicKey.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;

  const a = (encryptionAlgorithm || "").toUpperCase();
  const opts = a.includes("OAEP")
    ? {
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: a.includes("SHA-256") ? "sha256" : "sha1",
        mgf1Hash: a.includes("SHA-256") ? "sha256" : "sha1",
      }
    : { padding: crypto.constants.RSA_PKCS1_PADDING };

  const encrypted = crypto.publicEncrypt(
    { key: crypto.createPublicKey(pem), ...opts },
    Buffer.from(value, "utf8")
  );
  return encrypted.toString("base64");
}

// Run it:
encryptAbhaValue("9872091710", "eyJhbGciOiJSUzI1NiIsInR5cCIgOiAiSldUIiwia2lkIiA6ICJBbFJiNVdDbThUbTlFSl9JZk85ejA2ajlvQ3Y1MXBLS0ZrbkdiX1RCdkswIn0.eyJleHAiOjE3OTgwMDYzOTIsImlhdCI6MTc5ODAwNTE5MiwianRpIjoiYmRlYjMzNDYtZTk2NC00NjJhLTliNzktYTJkYTczZjkyOTk5IiwiaXNzIjoiaHR0cHM6Ly9kZXYuYWJkbS5nb3YuaW4vYXV0aC9yZWFsbXMvY2VudHJhbC1yZWdpc3RyeSIsInN1YiI6IjM4ZThhZTEzLWVhYWYtNDMwMC1iNTMyLTU1ZTA4NjcxMmU2MiIsInR5cCI6IkJlYXJlciIsImF6cCI6IlNCWF8xNzE4QkIzN0IzMTc5RjdBIiwic2Vzc2lvbl9zdGF0ZSI6ImQ3MTkxOWM4LWJiNjQtNDRiNS1iMDYxLWU2NWNjYWQ1M2I4YSIsImFjciI6IjEiLCJyZWFsbV9hY2Nlc3MiOnsicm9sZXMiOlsiSElVX1BBWUVSIiwiRElHSV9ET0NUT1IiLCJoZWFsdGhJZCIsImhlYWx0aF9sb2NrZXIiLCJoaXAiLCJISVBfUEFZRVIiLCJoZnIiLCJoaXUiLCJvZmZsaW5lX2FjY2VzcyIsImJyaWRnZSIsInBociIsIk9JREMiLCJIaWRBYmhhU2VhcmNoIiwiaHBfaWQiXX0sInNjb3BlIjoib3BlbmlkIGVtYWlsIHByb2ZpbGUiLCJjbGllbnRIb3N0IjoiMTAuMjAxLjgwLjE2OSIsImNsaWVudElkIjoiU0JYXzE3MThCQjM3QjMxNzlGN0EiLCJlbWFpbF92ZXJpZmllZCI6ZmFsc2UsInByZWZlcnJlZF91c2VybmFtZSI6InNlcnZpY2UtYWNjb3VudC1zYnhfMTcxOGJiMzdiMzE3OWY3YSIsImNsaWVudEFkZHJlc3MiOiIxMC4yMDEuODAuMTY5In0.fx5EWbRKdoEc8oq1YDKCOqgQpArM6ANFgwETlp5Jgm3V8qVCFu0-kPsqMiFCGIhpMT1igUx87i_7ipatONVkamZVfoS71nGhjVewZQYxhvzfZBqU8A_SlBvKU8I4QZcV1kIUCCC_GYzKAOYX5NVPubnlYJ7RWcSHPaM2uYYI4GPe-8gu5gWTq7WE0gBQBymFdm4GHh1STp1uZOUnk1BLpu_pUjtIDRMW5uoCVQVNyK3meoCHSG0Qh-2CoNNcWjOweKLoWdHOq4mvxe0ytjSuuhR4EOfv9un_2pl3XTM-Y6BwOma9smM6ZkrWv6a5EFk5_03Xm9j6eNAkTz9CjHrf2w").then(console.log);

/* // Run it:
encryptHprMobile("Arjun@1999", "eyJhbGciOiJSUzI1NiIsInR5cCIgOiAiSldUIiwia2lkIiA6ICJBbFJiNVdDbThUbTlFSl9JZk85ejA2ajlvQ3Y1MXBLS0ZrbkdiX1RCdkswIn0.eyJleHAiOjE3OTc5MjI4NDMsImlhdCI6MTc5NzkyMTY0MywianRpIjoiMTM0Mjk1MTEtZjJhMi00MTczLWFhNDItOWRiMzdmYjIxNTEzIiwiaXNzIjoiaHR0cHM6Ly9kZXYuYWJkbS5nb3YuaW4vYXV0aC9yZWFsbXMvY2VudHJhbC1yZWdpc3RyeSIsInN1YiI6IjM4ZThhZTEzLWVhYWYtNDMwMC1iNTMyLTU1ZTA4NjcxMmU2MiIsInR5cCI6IkJlYXJlciIsImF6cCI6IlNCWF8xNzE4QkIzN0IzMTc5RjdBIiwic2Vzc2lvbl9zdGF0ZSI6IjI3YWExNDAxLTcyOTctNGFiNS05NGIzLWE3ODA2Y2IxNmViMyIsImFjciI6IjEiLCJyZWFsbV9hY2Nlc3MiOnsicm9sZXMiOlsiSElVX1BBWUVSIiwiRElHSV9ET0NUT1IiLCJoZWFsdGhJZCIsImhlYWx0aF9sb2NrZXIiLCJoaXAiLCJISVBfUEFZRVIiLCJoZnIiLCJoaXUiLCJvZmZsaW5lX2FjY2VzcyIsImJyaWRnZSIsInBociIsIk9JREMiLCJIaWRBYmhhU2VhcmNoIiwiaHBfaWQiXX0sInNjb3BlIjoib3BlbmlkIGVtYWlsIHByb2ZpbGUiLCJjbGllbnRIb3N0IjoiMTAuMjAxLjkwLjEwNyIsImNsaWVudElkIjoiU0JYXzE3MThCQjM3QjMxNzlGN0EiLCJlbWFpbF92ZXJpZmllZCI6ZmFsc2UsInByZWZlcnJlZF91c2VybmFtZSI6InNlcnZpY2UtYWNjb3VudC1zYnhfMTcxOGJiMzdiMzE3OWY3YSIsImNsaWVudEFkZHJlc3MiOiIxMC4yMDEuOTAuMTA3In0.cshJzbRU_Yif3U2-V74vreY6031aoW7wrkZbcMujHzwAPT88r39XfMY2rSkKO9TSBzPxe0JPbikkyvFumBpQ8Q4wY780CFXuAV4EdeWVJ6sSX1nskzb1YjGo25C3Bxnx--fzPBPkmh-xKG6pV_LOgOWDocC6XfNU63sPx5XlxN-51IiyQW919fFDn2_shtFhkw9ZHgi3BrpbKSSNWtZBB8K1Ar52v_BLA820W_wJcg_ao6-7doPBZXx-mkJfA36sZlRPiyHPz_lfSlkelePbmph3hCYTloBxmmw8VHpdTxviMlJCDxtKyuZmc12AY2xa31SAXEetdIBEJ4RYOu6E9Q").then(console.log);
 
 */

