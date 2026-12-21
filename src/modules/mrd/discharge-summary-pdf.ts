import { Response } from 'express';
import fs from 'fs';
import path from 'path';
import { type HospitalBranding } from '../../services/pdf-branding';
import { createBrandedDocument, finalizeBrandedDocument } from '../../services/pdf-doc';
import type { PdfTemplate } from '../../services/pdf-template';

// ---------------------------------------------------------------------------
// Shared shape for a fully-detailed IP discharge document. Assembled in
// mrd.service.buildDischargeDocument and rendered here (PDF) and on the
// frontend (print view) from the same structure.
// ---------------------------------------------------------------------------

export interface DischargeVitalRow {
  at: string | null;
  bp: string | null;
  pulse: number | null;
  temp: number | null;
  rr: number | null;
  spo2: number | null;
  weight: number | null;
  height: number | null;
  bmi: number | null;
  sugar: number | null;
}

export interface DischargeDocument {
  // The hospital's configured PDF/print branding (letterhead, logo, colours).
  hospital: HospitalBranding;
  meta: {
    id: string;
    status: string;
    signedAt: string | null;
    signerName: string | null;
    attestation: string | null;
    generatedAt: string;
    signatureUrl: string | null;
  };
  patient: {
    name: string;
    mrn: string | null;
    age: number | null;
    gender: string | null;
    dob: string | null;
    bloodGroup: string | null;
    phone: string | null;
    address: string | null;
    maritalStatus: string | null;
    nationality: string | null;
  };
  emergencyContact: { name: string; relationship: string; phone: string } | null;
  admission: {
    admissionDate: string | null;
    dischargeDate: string | null;
    lengthOfStayDays: number | null;
    ward: string | null;
    bed: string | null;
    reason: string | null;
    chiefComplaint: string | null;
    attendingDoctor: string;
    specialization: string | null;
  };
  allergies: Array<{ allergen: string; reaction: string | null }>;
  diagnoses: Array<{ name: string; type: string; icdCode: string | null }>;
  vitals: DischargeVitalRow[];
  procedures: Array<{ name: string; type: string | null; date: string | null; status: string; surgeon: string | null }>;
  imaging: Array<{ study: string; indication: string | null; impression: string | null; date: string | null }>;
  sections: {
    /** Free text the doctor added to the header column (incl. "general" pins). */
    headerNotes: string | null;
    chiefComplaint: string | null;
    examination: string | null;
    investigation: string | null;
    diagnosesText: string | null;
    impression: string | null;
    hospitalCourse: string | null;
    keyLabs: string | null;
    labResults: string | null;
    radiologyText: string | null;
    medicationsText: string | null;
    dischargeInstructions: string | null;
    followUpDate: string | null;
    followUpAfterValue?: number | null;
    followUpAfterUnit?: string | null;
    followUpInstructions: string | null;
  };
  medications: Array<{ drug: string; dosage: string; frequency: string; duration: string | null; route: string; instructions: string | null }>;
}

const INK = '#1a2332';
const MUTED = '#5b6472';
const LINE = '#c9ced6';
const LIGHT = '#eef2f5';

// Any text before the first day header is the overview; each day is a header
// line `Day <n> | <title> | <type>` followed by that day's summary lines.
function parseDayBlocks(text: string): {
  preamble: string;
  blocks: Array<{ day: string; title: string; type: string; body: string }>;
} {
  const blocks: Array<{ day: string; title: string; type: string; body: string }> = [];
  const preambleLines: string[] = [];
  let current: { day: string; title: string; type: string; body: string[] } | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const m = /^Day\b\s*([^|]*)\|([^|]*)\|(.*)$/i.exec(line);
    if (m) {
      if (current) blocks.push({ ...current, body: current.body.join('\n').trim() });
      current = { day: `Day ${m[1].trim()}`.replace(/\s+/g, ' ').trim(), title: m[2].trim(), type: m[3].trim(), body: [] };
    } else if (current) {
      current.body.push(raw);
    } else {
      preambleLines.push(raw);
    }
  }
  if (current) blocks.push({ ...current, body: current.body.join('\n').trim() });
  return { preamble: preambleLines.join('\n').trim(), blocks };
}

const fmtDate = (v?: string | null) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—');
const fmtDateTime = (v?: string | null) => (v ? new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '—');
const dash = (v?: string | number | null) => (v === null || v === undefined || v === '' ? '—' : String(v));

// ---------------------------------------------------------------------------
// Gap 363: sign-off and contact helpers shared by the PDF, the print view
// (frontend mirrors these) and buildDischargeDocument.
// ---------------------------------------------------------------------------

/** "Dr. <name>" for the signing doctor (no double prefix). */
export function signerDisplayName(name: string | null | undefined): string | null {
  const n = (name ?? '').trim();
  if (!n) return null;
  return /^dr\.?\s/i.test(n) ? n : `Dr. ${n}`;
}

/**
 * The sign-off line printed under the signature: who signed and when. Built
 * from the signing doctor and the signed timestamp — never from free text, so a
 * typed placeholder can't end up as the document's attestation.
 */
export function dischargeAttestation(meta: { signerName: string | null; signedAt: string | null }): string | null {
  if (!meta.signedAt) return null;
  const who = signerDisplayName(meta.signerName);
  return `Electronically signed${who ? ` by ${who}` : ''} on ${fmtDateTime(meta.signedAt)}`;
}

/**
 * Contact details come from the hospital PROFILE (Tenant row, edited in
 * Settings → Hospital Info). The PDF-builder letterhead keeps its own copy in
 * themeConfig.pdf which wins in getHospitalBranding, so after the profile was
 * edited the discharge summary kept printing the old email. Profile values
 * override; the letterhead fills any gaps.
 */
export function withProfileContact(
  branding: HospitalBranding,
  profile: { address?: string | null; city?: string | null; state?: string | null; country?: string | null; phone?: string | null; email?: string | null } | null,
): HospitalBranding {
  if (!profile) return branding;
  const letterheadAddress = [branding.addressLine1, branding.addressLine2].filter(Boolean).join(', ');
  const addressChanged = !!profile.address && profile.address !== letterheadAddress;
  return {
    ...branding,
    email: profile.email || branding.email,
    phone: profile.phone || branding.phone,
    ...(addressChanged ? { addressLine1: profile.address!, addressLine2: null } : {}),
    city: profile.city || branding.city,
    state: profile.state || branding.state,
    country: profile.country || branding.country,
  };
}

export function streamDischargeSummaryPdf(
  res: Response,
  doc: DischargeDocument,
  template?: PdfTemplate,
) {
  const { pdf, theme } = createBrandedDocument({
    res,
    branding: doc.hospital,
    template,
    title: 'Discharge Summary',
    subtitle: doc.meta.status !== 'published' ? `${doc.meta.status.toUpperCase()} — PREVIEW` : 'Inpatient (IP)',
    meta: [
      { label: 'MRN', value: doc.patient.mrn ?? '—' },
      { label: 'Doc No', value: doc.meta.id.slice(0, 8).toUpperCase() },
    ],
    filename: `discharge-summary-${doc.meta.id}.pdf`,
  });
  // Page geometry comes from the template now, not a module constant.
  const PAGE = { width: pdf.page.width, height: pdf.page.height, margin: theme.margin };
  const CONTENT_W = theme.contentWidth;
  const left = PAGE.margin;
  const right = PAGE.width - PAGE.margin;
  const accent = theme.accent;

  // Guard: if a block won't fit, start a new page.
  const ensure = (needed: number) => {
    if (pdf.y + needed > PAGE.height - PAGE.margin - 24) pdf.addPage();
  };

  // ---- Patient / admission info card ----
  const info: Array<[string, string]> = [
    ['Patient Name', doc.patient.name],
    ['MRN / UHID', dash(doc.patient.mrn)],
    ['Age / Gender', `${dash(doc.patient.age)} ${doc.patient.gender ? '/ ' + doc.patient.gender : ''}`.trim()],
    ['Blood Group', dash(doc.patient.bloodGroup)],
    ['Phone', dash(doc.patient.phone)],
    ['Address', dash(doc.patient.address)],
    ['Admitted', fmtDateTime(doc.admission.admissionDate)],
    ['Discharged', fmtDateTime(doc.admission.dischargeDate)],
    ['Length of Stay', doc.admission.lengthOfStayDays != null ? `${doc.admission.lengthOfStayDays} day(s)` : '—'],
    ['Ward / Bed', `${dash(doc.admission.ward)} / ${dash(doc.admission.bed)}`],
    ['Attending Doctor', `${doc.admission.attendingDoctor}${doc.admission.specialization ? ' (' + doc.admission.specialization + ')' : ''}`],
    ['Emergency Contact', doc.emergencyContact ? `${doc.emergencyContact.name} (${doc.emergencyContact.relationship}) ${doc.emergencyContact.phone}` : '—'],
  ];
  const colW = CONTENT_W / 2;
  const rowH = 26;
  const rows = Math.ceil(info.length / 2);
  const cardTop = pdf.y;
  pdf.rect(left, cardTop, CONTENT_W, rows * rowH).fillAndStroke(LIGHT, LINE);
  info.forEach(([label, value], i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const x = left + col * colW + 8;
    const y = cardTop + row * rowH + 5;
    pdf.font(theme.font.bold).fontSize(7).fillColor(MUTED).text(label.toUpperCase(), x, y, { width: colW - 16 });
    pdf.font(theme.font.regular).fontSize(9).fillColor(INK).text(value, x, y + 9, { width: colW - 16, ellipsis: true, height: 12 });
  });
  pdf.y = cardTop + rows * rowH + 10;

  // ---- Section helpers ----
  const heading = (title: string) => {
    ensure(34);
    pdf.moveDown(0.3);
    const y = pdf.y;
    pdf.rect(left, y, 3, 12).fill(accent);
    pdf.font(theme.font.bold).fontSize(10.5).fillColor(INK).text(title.toUpperCase(), left + 8, y, { width: CONTENT_W - 8 });
    pdf.moveTo(left, pdf.y + 2).lineTo(right, pdf.y + 2).strokeColor(LINE).lineWidth(0.5).stroke();
    pdf.moveDown(0.35);
  };
  const paragraph = (text?: string | null) => {
    if (!text || !text.trim()) return;
    ensure(18);
    pdf.font(theme.font.regular).fontSize(9).fillColor('#2a3240').text(text.trim(), left, pdf.y, { width: CONTENT_W, align: 'left', lineGap: 1.5 });
    pdf.moveDown(0.2);
  };
  const emptyNote = (text: string) => {
    pdf.font(theme.font.italic).fontSize(8.5).fillColor(MUTED).text(text, left, pdf.y, { width: CONTENT_W });
    pdf.moveDown(0.2);
  };

  // Generic table: headers + rows with fractional column widths.
  const table = (headers: string[], data: string[][], fr: number[]) => {
    const widths = fr.map((f) => (f / fr.reduce((a, b) => a + b, 0)) * CONTENT_W);
    const drawHead = () => {
      const y = pdf.y;
      pdf.rect(left, y, CONTENT_W, 16).fill(accent);
      let x = left;
      headers.forEach((h, i) => {
        pdf.font(theme.font.bold).fontSize(7.5).fillColor('#ffffff').text(h.toUpperCase(), x + 4, y + 4.5, { width: widths[i] - 8, ellipsis: true });
        x += widths[i];
      });
      pdf.y = y + 16;
    };
    ensure(30);
    drawHead();
    data.forEach((r, idx) => {
      const cellHeights = r.map((c, i) => pdf.font(theme.font.regular).fontSize(8).heightOfString(c || '—', { width: widths[i] - 8 }));
      const h = Math.max(16, Math.max(...cellHeights) + 6);
      if (pdf.y + h > PAGE.height - PAGE.margin - 24) { pdf.addPage(); drawHead(); }
      const y = pdf.y;
      if (idx % 2 === 1) pdf.rect(left, y, CONTENT_W, h).fill(LIGHT);
      let x = left;
      r.forEach((c, i) => {
        pdf.font(theme.font.regular).fontSize(8).fillColor(INK).text(c || '—', x + 4, y + 3.5, { width: widths[i] - 8 });
        x += widths[i];
      });
      pdf.moveTo(left, y + h).lineTo(right, y + h).strokeColor(LINE).lineWidth(0.4).stroke();
      pdf.y = y + h;
    });
    pdf.moveDown(0.3);
  };

  // ---- Doctor's own notes on the header ----
  // The "general" pin bucket and anything typed into the header column. Never
  // used to reach the document at all.
  if (doc.sections.headerNotes?.trim()) {
    heading('Summary');
    paragraph(doc.sections.headerNotes);
  }

  // ---- Chief Complaint ---- (pinned/AI section + the visit's admission reason)
  if (doc.sections.chiefComplaint?.trim() || doc.admission.chiefComplaint || doc.admission.reason) {
    heading('Chief Complaint');
    paragraph(
      [doc.sections.chiefComplaint, doc.admission.chiefComplaint, doc.admission.reason]
        .filter(Boolean)
        .join('\n'),
    );
  }

  // ---- Examination ----
  if (doc.sections.examination?.trim()) {
    heading('Examination');
    paragraph(doc.sections.examination);
  }

  // ---- Vitals ---- one dated row per pinned reading, all 9 vitals.
  if (doc.vitals.length) {
    heading('Vital Signs');
    const vr = (v: DischargeVitalRow): string[] => [
      fmtDateTime(v.at),
      v.bp ?? '—',
      dash(v.pulse),
      v.temp != null ? `${v.temp}°C` : '—',
      dash(v.rr),
      v.spo2 != null ? `${v.spo2}%` : '—',
      v.weight != null ? `${v.weight} kg` : '—',
      v.height != null ? `${v.height} cm` : '—',
      dash(v.bmi),
      v.sugar != null ? `${v.sugar}` : '—',
    ];
    table(['Date/Time', 'BP', 'Pulse', 'Temp', 'RR', 'SpO₂', 'Weight', 'Height', 'BMI', 'Sugar'],
      doc.vitals.map(vr),
      [2.2, 1.2, 1, 1, 0.8, 1, 1.1, 1.1, 0.9, 1]);
  }

  // ---- Allergies ----
  if (doc.allergies.length) {
    heading('Allergies');
    table(['Allergen', 'Reaction'], doc.allergies.map((a) => [a.allergen, a.reaction ?? '—']), [1, 1]);
  }

  // ---- Investigation ---- (narrative; the labs table prints below)
  if (doc.sections.investigation?.trim()) {
    heading('Investigation');
    paragraph(doc.sections.investigation);
  }

  // ---- Diagnoses ----
  heading('Diagnosis');
  if (doc.sections.diagnosesText && doc.sections.diagnosesText.trim()) {
    paragraph(doc.sections.diagnosesText);
  } else if (doc.diagnoses.length) {
    table(['Diagnosis', 'Type', 'ICD-10'], doc.diagnoses.map((d) => [d.name, d.type, d.icdCode ?? '—']), [6, 2, 2]);
  } else emptyNote('No diagnoses recorded.');

  // ---- Impression ----
  if (doc.sections.impression?.trim()) {
    heading('Impression');
    paragraph(doc.sections.impression);
  }

  // ---- Procedures / surgeries ----
  if (doc.procedures.length) {
    heading('Procedures / Surgeries');
    table(['Procedure', 'Type', 'Surgeon', 'Date', 'Status'],
      doc.procedures.map((p) => [p.name, p.type ?? '—', p.surgeon ?? '—', fmtDate(p.date), p.status]),
      [3, 1.4, 2, 1.6, 1.2]);
  }

  // ---- Hospital course ----
  if (doc.sections.hospitalCourse) {
    heading('Hospital Course & Treatment');
    const { preamble, blocks: dayBlocks } = parseDayBlocks(doc.sections.hospitalCourse);
    if (dayBlocks.length === 0) {
      paragraph(doc.sections.hospitalCourse);
    } else {
      const clean = (v: string) => (v && v !== '-' ? v : '');
      if (preamble) paragraph(preamble);
      for (const b of dayBlocks) {
        ensure(28);
        const header = [b.day, clean(b.title) && `· ${b.title}`, clean(b.type) && `· ${b.type}`]
          .filter(Boolean)
          .join('  ');
        pdf.font(theme.font.bold).fontSize(9).fillColor(accent).text(header, left, pdf.y, { width: CONTENT_W });
        pdf.moveDown(0.1);
        if (b.body) paragraph(b.body);
        else pdf.moveDown(0.2);
      }
    }
  }

  // ---- Lab Results ----
  // The grouped lab summary (labResults) already lists each test's count and its
  // abnormal values, so the separate "Significant / Abnormal" block is redundant.
  if (doc.sections.labResults) {
    heading('Lab Results');
    paragraph(doc.sections.labResults);
  }

  // ---- Radiology / Imaging ----
  // The stored, doctor-reviewed radiology text (not a live imaging re-query), so
  // the printout equals what was signed.
  if (doc.sections.radiologyText) {
    heading('Radiology / Imaging');
    paragraph(doc.sections.radiologyText);
  }

  // ---- Medications on discharge ----
  // Print BOTH the prescribed table and whatever the doctor typed. These used
  // to be either/or, so any medication note written by hand vanished the moment
  // a prescription existed on the stay — which is almost always.
  heading('Medications on Discharge');
  if (doc.medications.length) {
    table(['Medication', 'Dose', 'Frequency', 'Duration', 'Route', 'Instructions'],
      doc.medications.map((m) => [m.drug, m.dosage, m.frequency, m.duration ?? 'ongoing', m.route, m.instructions ?? '—']),
      [2.4, 1.2, 1.6, 1.3, 1, 2]);
  }
  if (doc.sections.medicationsText?.trim()) {
    paragraph(doc.sections.medicationsText);
  }
  if (!doc.medications.length && !doc.sections.medicationsText?.trim()) {
    emptyNote('No discharge medications prescribed.');
  }

  // ---- Discharge instructions ----
  if (doc.sections.dischargeInstructions) {
    heading('Discharge Instructions / Advice');
    paragraph(doc.sections.dischargeInstructions);
  }

  // ---- Follow-up ----
  const followUpAfter =
    doc.sections.followUpAfterValue && doc.sections.followUpAfterUnit
      ? `After ${doc.sections.followUpAfterValue} ${doc.sections.followUpAfterUnit}`
      : null;
  if (doc.sections.followUpDate || followUpAfter || doc.sections.followUpInstructions) {
    heading('Follow-up');
    // An interval takes precedence over a date. When the doctor said "after
    // three months", printing a specific day gives the patient a deadline they
    // were never given, and one they can then be late for.
    if (followUpAfter) {
      pdf.font(theme.font.bold).fontSize(9).fillColor(INK).text(`Next review: ${followUpAfter}`, left, pdf.y, { width: CONTENT_W });
      pdf.moveDown(0.15);
    } else if (doc.sections.followUpDate) {
      pdf.font(theme.font.bold).fontSize(9).fillColor(INK).text(`Next review: ${fmtDate(doc.sections.followUpDate)}`, left, pdf.y, { width: CONTENT_W });
      pdf.moveDown(0.15);
    }
    paragraph(doc.sections.followUpInstructions);
  }

  // ---- Signature block ----
  ensure(70);
  pdf.moveDown(1.2);
  const sy = pdf.y;
  // Printed signature image (when the doctor has one) sits above the line.
  // signatureUrl is a served path like `/uploads/x.png`; PDFKit needs the file
  // on disk, so resolve it under the project's /uploads.
  if (doc.meta.signatureUrl) {
    const sigPath = path.join(process.cwd(), doc.meta.signatureUrl.replace(/^\/+/, ''));
    if (fs.existsSync(sigPath)) {
      try {
        pdf.image(sigPath, right - 150, sy - 8, { fit: [150, 34], align: 'right' });
      } catch {
        // Corrupt/unsupported image — fall through to the plain line + name.
      }
    }
  }
  pdf.moveTo(right - 200, sy + 26).lineTo(right, sy + 26).strokeColor(INK).lineWidth(0.6).stroke();
  // Gap 363: the signature is the SIGNING doctor's, with the signed time.
  const signer = signerDisplayName(doc.meta.signerName) ?? doc.admission.attendingDoctor;
  pdf.font(theme.font.bold).fontSize(9.5).fillColor(INK).text(signer, right - 200, sy + 30, { width: 200, align: 'right' });
  if (doc.admission.specialization) pdf.font(theme.font.regular).fontSize(8).fillColor(MUTED).text(doc.admission.specialization, right - 200, pdf.y, { width: 200, align: 'right' });
  const attestation = doc.meta.attestation ?? dischargeAttestation(doc.meta);
  if (attestation) pdf.font(theme.font.regular).fontSize(8).fillColor(MUTED).text(attestation, right - 260, pdf.y + 2, { width: 260, align: 'right' });

  // ---- Branded footers (hospital name • page X of Y • disclaimer) ----
  finalizeBrandedDocument({
    pdf,
    branding: doc.hospital,
    theme,
    generatedAt: doc.meta.generatedAt ? new Date(doc.meta.generatedAt) : undefined,
  });
}
