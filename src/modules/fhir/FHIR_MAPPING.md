# FHIR Mapping Reference

How Cynapse DB data is converted to FHIR for external systems.
FHIR is only the **exchange format** — the internal DB is never changed.

```
DB row ──(mapping)──► FHIR JSON ──► external system
```

- Spec: https://hl7.org/fhir
- India profile (ABDM/NRCeS): https://nrces.in/ndhm/fhir
- Validate output: https://validator.fhir.org

**Rule:** return only fields we actually have. All optional fields are omitted
when empty. Multi-tenant safe — every endpoint checks `tenantId`.

---

## Endpoints & status

| Resource | Endpoint | Status |
|----------|----------|--------|
| Patient | `GET /fhir/Patient/:id` | ✅ Done |
| Observation | `GET /fhir/Observation?patient=` | ⏳ Pending |
| DiagnosticReport | `GET /fhir/DiagnosticReport?patient=` | ⏳ Pending |
| MedicationRequest | `GET /fhir/MedicationRequest?patient=` | ⏳ Pending |

---

## 1. Patient  ✅

### Maximal format (full HL7 — all optional fields)
```json
{
  "resourceType": "Patient",
  "id": "example",
  "text": { "status": "generated", "div": "<div>...human-readable HTML...</div>" },
  "identifier": [{
    "use": "usual",
    "type": { "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/v2-0203", "code": "MR" }] },
    "system": "urn:oid:1.2.36.146.595.217.0.1",
    "value": "12345",
    "period": { "start": "2001-05-06" },
    "assigner": { "display": "Acme Healthcare" }
  }],
  "active": true,
  "name": [
    { "use": "official", "family": "Chalmers", "given": ["Peter", "James"] },
    { "use": "maiden", "family": "Windsor", "period": { "end": "2002" } }
  ],
  "telecom": [{ "system": "phone", "value": "(03) 5555 6473", "use": "work", "rank": 1 }],
  "gender": "male",
  "birthDate": "1974-12-25",
  "_birthDate": { "extension": [{ "url": ".../patient-birthTime", "valueDateTime": "1974-12-25T14:35:45-05:00" }] },
  "deceasedBoolean": false,
  "address": [{
    "use": "home", "type": "both", "text": "534 Erewhon St ...",
    "line": ["534 Erewhon St"], "city": "PleasantVille", "district": "Rainbow",
    "state": "Vic", "postalCode": "3999", "period": { "start": "1974-12-25" }
  }],
  "contact": [{
    "relationship": [{ "coding": [{ "system": ".../v2-0131", "code": "N" }] }],
    "name": { "family": "du Marché", "given": ["Bénédicte"] },
    "telecom": [{ "system": "phone", "value": "+33 (237) 998327" }],
    "gender": "female"
  }],
  "managingOrganization": { "reference": "Organization/1" }
}
```

### Implemented format (what the API returns)
```json
{
  "resourceType": "Patient",
  "id": "<uuid>",
  "active": true,
  "identifier": [
    { "system": "https://cynapse.health/mrn", "value": "MRN12345" },
    { "system": "https://abdm.gov.in/abha", "value": "12-3456-..." }
  ],
  "name": [{ "use": "official", "family": "Sharma", "given": ["Ravi"] }],
  "gender": "male",
  "birthDate": "1990-05-12",
  "telecom": [
    { "system": "phone", "value": "+91..." },
    { "system": "email", "value": "ravi@example.com" }
  ],
  "address": [{ "line": ["..."], "city": "...", "district": "...", "state": "...", "postalCode": "...", "country": "..." }],
  "managingOrganization": { "reference": "Organization/<tenantId>" },
  "meta": { "lastUpdated": "2026-01-01T10:00:00.000Z" },
  "deceasedBoolean": false,
  "maritalStatus": { "text": "Married" },
  "communication": [{ "language": { "text": "Hindi" }, "preferred": true }],
  "photo": [{ "url": "https://.../photo.jpg" }],
  "contact": [{
    "relationship": [{ "text": "Spouse" }],
    "name": { "text": "Sita Sharma" },
    "telecom": [{ "system": "phone", "value": "+91..." }]
  }]
}
```

### FHIR fields — returned vs not returned

| FHIR field | Status | DB source |
|------------|--------|-----------|
| `resourceType` | ✅ returned | constant |
| `id` | ✅ returned | `id` |
| `meta.lastUpdated` | ✅ returned | `updatedAt` |
| `active` | ✅ returned | `isActive` |
| `identifier` | ✅ returned | `mrn`, `abhaNumber` (if present) |
| `name` | ✅ returned | `firstName` → given, `lastName` → family |
| `gender` | ✅ returned | `gender` (lowercased) |
| `birthDate` | ✅ returned | `dateOfBirth` → `YYYY-MM-DD` |
| `deceased[x]` | ✅ returned | `deceasedAt` → dateTime, else `false` |
| `telecom` | ✅ returned | `phone`, `email` |
| `address` | ✅ returned | `addressLine1/2`, `city`, `state`, `postalCode`, `country` |
| `maritalStatus` | ✅ returned | `maritalStatus` (if present) |
| `communication` | ✅ returned | `preferredLanguage` (if present) |
| `photo` | ✅ returned | `photoUrl` (if present) |
| `contact` | ✅ returned | `emergencyContacts[]` relation |
| `managingOrganization` | ✅ returned | `tenantId` |
| `text` | ❌ not returned | optional HTML narrative |
| `multipleBirth[x]` | ❌ not returned | no DB column |
| `generalPractitioner` | ❌ not returned | no DB link |
| `link` | ❌ not returned | no DB column |

**Notes:**
- All optional fields are **omitted when empty** (no null keys in output).
- `maritalStatus` / `communication` use free `text` (DB stores plain strings),
  not coded values — valid, but add coding later if a consumer needs it.
- DB columns intentionally not exchanged: `userId`, `isSelf`, `relationship`,
  `bloodGroup`, `nationality`, `religion`, `occupation`, `idProof*`, `kyc*`,
  `abhaLinked*`, `patientType`, `isNew`, `registrationSource`, `referredBy`,
  `notes` (would need FHIR extensions).

---

## 2. Observation  ⏳

One lab analyte / vital reading. LOINC-coded.
Maximal format: https://hl7.org/fhir/observation-example.json.html

**Planned implemented format:**
```json
{
  "resourceType": "Observation",
  "id": "<result-id>",
  "status": "final",
  "code": { "coding": [{ "system": "http://loinc.org", "code": "<loinc>", "display": "<name>" }] },
  "subject": { "reference": "Patient/<id>" },
  "effectiveDateTime": "<date>",
  "valueQuantity": { "value": 82, "unit": "mg/dL", "system": "http://unitsofmeasure.org" }
}
```

**Mapping (to confirm against lab result table):**
| FHIR | DB source |
|------|-----------|
| `code.coding.code` | LOINC code from `loinc_master` |
| `subject` | patient id |
| `valueQuantity.value` / `.unit` | result value + unit |
| `effectiveDateTime` | result/collected date |
| `status` | result status → `final` / `preliminary` |

---

## 3. DiagnosticReport  ⏳

The full lab report (groups many Observations).
Maximal format: https://hl7.org/fhir/diagnosticreport-example.json.html

**Planned implemented format:**
```json
{
  "resourceType": "DiagnosticReport",
  "id": "<report-id>",
  "status": "final",
  "code": { "coding": [{ "system": "http://loinc.org", "code": "<panel-loinc>" }] },
  "subject": { "reference": "Patient/<id>" },
  "effectiveDateTime": "<date>",
  "result": [{ "reference": "Observation/<id>" }]
}
```

**Key point:** `result[]` links to the Observation resources above.

---

## 4. MedicationRequest  ⏳

A prescription order.
Maximal format: https://hl7.org/fhir/medicationrequest-example.json.html

**Planned implemented format:**
```json
{
  "resourceType": "MedicationRequest",
  "id": "<rx-id>",
  "status": "active",
  "intent": "order",
  "medicationCodeableConcept": { "text": "<drug name>" },
  "subject": { "reference": "Patient/<id>" },
  "authoredOn": "<date>",
  "dosageInstruction": [{ "text": "<dosage>" }]
}
```

---

## Standard codes used

| Data | Code system |
|------|-------------|
| Lab tests / vitals | **LOINC** (`http://loinc.org`) |
| Diagnoses | **ICD / SNOMED CT** |
| Units | **UCUM** (`http://unitsofmeasure.org`) |

## Common FHIR value rules

- `gender`: `male | female | other | unknown`
- dates: `YYYY-MM-DD`; datetimes: ISO 8601
- `status` is required on Observation / DiagnosticReport / MedicationRequest
- `subject.reference` always `Patient/<id>`
