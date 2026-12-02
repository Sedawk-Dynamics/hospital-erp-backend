import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { ACTIVE_ADMISSION_STATUS } from '../../shared/admission-status';
import { generateJson, generateText } from '../../services/ai';
import { assertFeatureEnabled } from './ai.config.service';
import { buildGuidelineContext } from './cdss.multimodal';
import { retrieveDocs } from './ai.knowledge';
import {
  describeCaller,
  getRoleProfile,
  labelsProse,
  normalizeRoles,
  primaryRole,
  roleLanding,
} from './ai.roles';
import type { PlatformChatInput } from './ai.validation';
import { buildMedicineContext } from './ai.drug-context';
import { PATIENT_CHAT_SYSTEM } from './ai.chat.service';
import { getClinicalVersion, getOrBuildContext, getOrBuildGuidelineContext } from './ai.context-version';
import { AppError } from '../../shared/appError';
import { getPacsProvider } from '../imaging/pacs';
import { callGeminiVisionImages } from '../../services/gemini-vision';
import { UPLOAD_DIR } from '../../services/upload.service';
import { PDFParse } from 'pdf-parse';
import path from 'path';
import fs from 'fs/promises';

// ============================================================================
// Use Case 3 (Level 1): Platform-wide AI support chatbot — READ-ONLY + ROLE-AWARE.
//
// The assistant knows WHICH ROLE the signed-in user holds and answers in terms
// of that role's portal, modules and workflow. Two capabilities:
//   1. "help"  — answer software how-to / navigation questions (role-scoped RAG
//                over a curated knowledge base).
//   2. "data"  — answer read-only questions about the user's OWN organisation
//                via a strict whitelist of aggregate queries, gated per role.
//
// GUARDRAILS:
//   - Every data query is hard-scoped to the caller's tenantId. There is no
//     code path that reads another organisation's data.
//   - Only whitelisted intents can run; the LLM only PICKS an intent + dates —
//     it never writes or runs raw SQL.
//   - Each intent is additionally gated to the roles allowed to see it (e.g.
//     revenue is finance/admin only; patients get no hospital aggregates).
//   - No write operations exist here (Level 2 is deliberately out of scope).
// ============================================================================

type DataIntent =
  | 'count_patients_registered'
  | 'count_appointments'
  | 'count_admissions'
  | 'current_inpatients'
  | 'count_visits'
  | 'total_revenue'
  | 'bed_occupancy';

interface PlannerResult {
  type: 'data' | 'help';
  intent?: DataIntent;
  fromDate?: string | null;
  toDate?: string | null;
}

const DATA_INTENTS: DataIntent[] = [
  'count_patients_registered',
  'count_appointments',
  'count_admissions',
  'current_inpatients',
  'count_visits',
  'total_revenue',
  'bed_occupancy',
];

// Which roles may read each aggregate. '*' = any staff role. `admin` and
// `super_admin` always pass. Revenue is restricted to finance/admin; patients
// never receive hospital-wide aggregates (they only see their own portal data).
const INTENT_ACCESS: Record<DataIntent, string[] | '*'> = {
  count_patients_registered: '*',
  count_appointments: '*',
  count_admissions: '*',
  current_inpatients: '*',
  count_visits: '*',
  bed_occupancy: '*',
  total_revenue: ['super_admin', 'admin', 'billing_admin', 'cashier'],
};

function canAccessIntent(intent: DataIntent, roles: string[]): boolean {
  const norm = normalizeRoles(roles);
  if (norm.includes('super_admin') || norm.includes('admin')) return true;
  // A patient (with no staff role) gets no hospital aggregates.
  if (norm.length && norm.every((r) => r === 'patient')) return false;
  const allow = INTENT_ACCESS[intent];
  if (allow === '*') return true;
  return norm.some((r) => allow.includes(r));
}

function parseDate(s?: string | null): Date | undefined {
  if (!s) return undefined;
  const d = new Date(s);
  return isNaN(d.getTime()) ? undefined : d;
}

// End-of-day inclusive bound for "to" dates.
function endOfDay(d: Date): Date {
  const e = new Date(d);
  e.setHours(23, 59, 59, 999);
  return e;
}

function rangeWhere(from?: Date, to?: Date) {
  if (!from && !to) return undefined;
  return {
    ...(from ? { gte: from } : {}),
    ...(to ? { lte: endOfDay(to) } : {}),
  };
}

/** Executes ONE whitelisted, tenant-scoped, read-only aggregate. */
async function runDataIntent(
  tenantId: string,
  intent: DataIntent,
  from?: Date,
  to?: Date,
): Promise<{ label: string; value: string }> {
  const created = rangeWhere(from, to);

  switch (intent) {
    case 'count_patients_registered': {
      const n = await prisma.patient.count({
        where: { tenantId, ...(created ? { createdAt: created } : {}) },
      });
      return { label: 'patients registered', value: String(n) };
    }
    case 'count_appointments': {
      const n = await prisma.appointment.count({
        where: { tenantId, ...(created ? { appointmentDate: created } : {}) },
      });
      return { label: 'appointments', value: String(n) };
    }
    case 'count_admissions': {
      const n = await prisma.admission.count({
        where: { tenantId, ...(created ? { admissionDate: created } : {}) },
      });
      return { label: 'admissions', value: String(n) };
    }
    case 'current_inpatients': {
      const n = await prisma.admission.count({ where: { tenantId, status: ACTIVE_ADMISSION_STATUS } });
      return { label: 'patients currently admitted', value: String(n) };
    }
    case 'count_visits': {
      const n = await prisma.visit.count({
        where: { tenantId, ...(created ? { visitDate: created } : {}) },
      });
      return { label: 'visits', value: String(n) };
    }
    case 'total_revenue': {
      const agg = await prisma.payment.aggregate({
        _sum: { amount: true },
        where: { tenantId, status: 'completed', ...(created ? { paymentDate: created } : {}) },
      });
      return { label: 'total revenue collected', value: `₹${Number(agg._sum.amount ?? 0).toFixed(2)}` };
    }
    case 'bed_occupancy': {
      const [total, occupied] = await Promise.all([
        prisma.bed.count({ where: { tenantId } }),
        prisma.bed.count({ where: { tenantId, status: 'occupied' } }),
      ]);
      return { label: 'bed occupancy', value: `${occupied} occupied of ${total} beds` };
    }
    default:
      return { label: 'unknown', value: '0' };
  }
}

export async function platformChat(
  tenantId: string,
  _userId: string,
  roles: string[],
  input: PlatformChatInput,
) {
  await assertFeatureEnabled('platformChat', tenantId);

  const today = new Date().toISOString().slice(0, 10);
  const callerBlock = describeCaller(roles);
  const roleLabel = getRoleProfile(primaryRole(roles)).label;

  // --- Step 1: route the question (data vs help) + extract dates. ---
  const planner = await generateJson<PlannerResult>(
    {
      system: [
        'You route a hospital-software support question. Today is ' + today + '.',
        'Decide if the question asks for a COUNT/NUMBER/REVENUE about the user\'s own hospital data ("data"), or a how-to/navigation/support question ("help").',
        'If "data", choose exactly one intent from this list and extract any date range as ISO yyyy-mm-dd (resolve relative/partial dates using today; if no year is given assume the current year):',
        DATA_INTENTS.map((i) => `- ${i}`).join('\n'),
        'Return strict JSON: {"type":"data"|"help","intent":<one of the list or null>,"fromDate":<iso or null>,"toDate":<iso or null>}',
      ].join('\n'),
      messages: [{ role: 'user', content: input.message }],
    },
    { tenantId },
  ).catch(() => ({ type: 'help' as const }));

  // --- Step 2a: data path — run the whitelisted query, then phrase it. ---
  if (planner.type === 'data' && planner.intent && DATA_INTENTS.includes(planner.intent)) {
    // Role gate: some figures (e.g. revenue) are restricted, and patients get
    // no hospital aggregates. Refuse gracefully instead of leaking the number.
    if (!canAccessIntent(planner.intent, roles)) {
      return {
        reply: `That figure isn't available to your role (${roleLabel}). A hospital admin or billing admin can pull it up — please ask them, or I can help you with a how-to question instead.`,
        mode: 'data' as const,
        intent: planner.intent,
        restricted: true,
      };
    }

    const from = parseDate(planner.fromDate);
    const to = parseDate(planner.toDate);
    const result = await runDataIntent(tenantId, planner.intent, from, to);

    const range =
      from || to
        ? ` for ${from ? from.toISOString().slice(0, 10) : 'the start'} to ${to ? to.toISOString().slice(0, 10) : 'now'}`
        : '';

    const { text, model, provider } = await generateText(
      {
        system:
          'You are a hospital software assistant. Phrase the computed answer in one friendly, precise sentence. Do not add extra numbers beyond the data given.',
        messages: [
          {
            role: 'user',
            content: `Question: ${input.message}\nComputed (${result.label}${range}): ${result.value}\nAnswer in one sentence.`,
          },
        ],
        maxOutputTokens: 120,
      },
      { tenantId },
    );

    return {
      reply: text,
      mode: 'data' as const,
      intent: planner.intent,
      data: { label: result.label, value: result.value },
      model,
      provider,
    };
  }

  // --- Step 2b: help path — role-scoped RAG over the how-to knowledge base. ---
  const norm = normalizeRoles(roles);
  const profile = getRoleProfile(primaryRole(roles));
  const docs = retrieveDocs(input.message, roles, 4);
  const topDoc = docs[0];

  // A medicine question is answered from the catalogue whatever the asker's
  // role: what a medicine is and does is reference data, not one role's job.
  // Looked up BEFORE the guard below, or "what is Dolo 650 for?" is refused to
  // a doctor merely because the nearest how-to happens to be a pharmacy one.
  const medicine = await buildMedicineContext(input.message, roles);

  // Out-of-scope guard (deterministic): if the best-matching how-to is written
  // ONLY for other roles, don't hand this role invented steps — tell them
  // plainly that it isn't part of their job and name the role that does it.
  const topIsForMe =
    !topDoc || topDoc.roles.includes('*') || topDoc.roles.some((r) => norm.includes(r));
  if (!medicine && topDoc && !topIsForMe) {
    const who = labelsProse(topDoc.roles.filter((r) => r !== '*').map((r) => getRoleProfile(r).label));
    return {
      reply: `**${profile.label} · ${profile.portal}**\n\nThat isn't part of the ${profile.label} role — “${topDoc.title}” is handled by ${who}. Ask them to help with this. I can walk you through anything in your own area instead (you work in ${profile.modules.slice(0, 3).join(', ')}).`,
      mode: 'help' as const,
      role: roleLabel,
      scope: 'out' as const,
      sources: [topDoc.title],
    };
  }

  const docContext = docs.length
    ? docs.map((d) => `### ${d.title}\n${d.body}`).join('\n\n')
    : 'No specific documentation matched.';

  const { text, model, provider } = await generateText(
    {
      system: [
        'You are the in-app support assistant for a multi-tenant hospital ERP/EMR. Answer the user\'s how-to/navigation question using ONLY the documentation snippets provided.',
        '',
        '=== WHO IS ASKING (tailor the answer to this role) ===',
        callerBlock,
        '',
        'Rules:',
        `- Answer specifically for the ${profile.label}. Begin the steps from their landing screen (${roleLanding(primaryRole(roles))}) and use the exact screen/menu names of THEIR portal.`,
        '- Do NOT restate their role name or portal (the app already shows it) — go straight into the concise, numbered steps.',
        '- If the task is outside this role\'s permissions, say so plainly and name the role that performs it (do not invent steps for them).',
        '- Be concise. If the snippets do not cover it, say you are not sure and suggest contacting your administrator or support.',
        '- You are READ-ONLY: you explain how to do things, you never perform actions or change data.',
        ...(medicine
          ? [
            '- This question names a medicine. Answer it from the MEDICINE FACTS below rather than from the documentation, in the detail this role needs, and name the product you describe.',
          ]
          : []),
        '',
        '=== DOCUMENTATION ===',
        docContext,
        ...(medicine ? ['', medicine.text] : []),
      ].join('\n'),
      messages: [
        ...(input.history ?? []).map((h) => ({ role: h.role, content: h.content })),
        { role: 'user' as const, content: input.message },
      ],
    },
    { tenantId },
  );

  // Deterministic role lead so the answer is visibly tailored to this role even
  // when the underlying workflow is identical across roles.
  return {
    reply: `**${profile.label} · ${profile.portal}** — ${medicine ? 'from the drug catalogue' : "here's how"}:\n\n${text}`,
    mode: 'help' as const,
    role: roleLabel,
    scope: 'in' as const,
    sources: [
      ...(medicine?.products.map((p) => `${p.name} (drug catalogue)`) ?? []),
      ...docs.map((d) => d.title),
    ],
    // Named separately from `sources` so a screen can show what the answer was
    // drawn from without having to parse titles.
    medicines: medicine?.products ?? [],
    model,
    provider,
  };
}

export const getPatientSummary = async (tenantId: string, userId: string, patientId: string, visitId: string) => {
  await assertFeatureEnabled('patientChat', tenantId);
  const { context, version } = await getOrBuildContext(tenantId, patientId, visitId);

  let guidelines = '';
  let sources: { n: number; label: string; url: string }[] = [];
  if (process.env.CDSS_RAG_ENABLED !== 'false') {
    try {
      const g = await getOrBuildGuidelineContext(tenantId, patientId, context.text, version);
      if (g) {
        guidelines = g.guidelines;
        sources = g.sources;
      }
    } catch (err) {
      logger.warn({ err }, 'Guideline RAG unavailable — continuing without guidelines');
    }
  }

  const system = [
    PATIENT_CHAT_SYSTEM,
    '',
    '=== PATIENT CONTEXT ===',
    context.text,
    ...(guidelines
      ? [
        '',
        '=== CLINICAL GUIDELINES (prefer these for next-step suggestions and cite them inline with the number in double brackets, e.g. [[1]]) ===',
        guidelines,
      ]
      : []),
  ].join('\n');

  // When guidelines are present we force guideline-cited next steps; without
  // them (RAG disabled/unavailable) we still give next steps from the record.
  const nextStepsInstruction = guidelines
    ? 'End with suggested next steps (investigations, monitoring, follow-up). Prefer the CLINICAL ' +
    'GUIDELINES above and cite each guideline-based step inline with its number in double brackets, ' +
    'e.g. [[1]]. You may add further steps based on Indian national clinical guidelines/protocols ' +
    '(ICMR, MoHFW, national health programmes); clearly distinguish cited guideline points from ' +
    'general recommendations.'
    : 'End with suggested next steps (investigations, monitoring, follow-up) based on the patient ' +
    'record and Indian national clinical guidelines, framed as suggestions for the clinician to confirm.';

  const { text, model, provider } = await generateText({
    system,
    messages: [{
      role: 'user', content:
        "Summarise this patient's history and current clinical status. " +
        'LEAD WITH the CURRENT VISIT: state today\'s presenting complaint first and center the ' +
        'assessment on it, explicitly connecting any past history (diagnoses, labs, imaging, ' +
        'medications) that is relevant to today\'s problem. Then cover demographics, ' +
        'known diagnoses (with ICD codes), allergies, social and family history, the current ' +
        'visit and vitals, current medications, and recent labs — highlighting any allergies or ' +
        'abnormal values. Keep unrelated history as brief background. ' +
        nextStepsInstruction + '\n' +
        '\n' +
        'STRICT: Use ONLY the data present in the patient record above. Do NOT invent, infer, ' +
        'assume, or self-generate any value, diagnosis, medication, allergy, lab, vital or history. ' +
        'If something is not in the record, state clearly that it is "Not recorded" rather than ' +
        'guessing or filling it in.'
    }],
  }, { tenantId });

  return {
    summary: text,
    counts: context.counts,
    patient: context.patient,
    alerts: context.alerts,
    sources,
    model,
    provider,
  };
}


export const contextVersion = async (tenantId: string, patientId: string) => {
  const version = await getClinicalVersion(tenantId, patientId);
  return { version };
};



export const getCdssSourcePath = async (sourceId: string) => {
  const page = await prisma.cdssPageImage.findFirst({
    where: { sourceId, sourcePath: { not: null } },
    select: { sourcePath: true },
  });
  return page?.sourcePath ?? null;  // relative path
};



export const analyseImagingReport = async (tenantId: string, patientId: string, model?: string) => {

  const study = await prisma.dicomStudy.findFirst({
    where: { tenantId, patientId, modality: { in: ['CR', 'DX', 'XR'] } },
    orderBy: { studyDate: 'desc' },
    include: {
      instances: true,
      imagingResult: {
        select: {
          impression: true,
          imagingRequest: { select: { clinicalIndication: true, bodyPart: true, imagingType: true } },
        },
      },
    },
  });

  if (study) {
    const provider = getPacsProvider();
    const images: Buffer[] = [];
    for (const img of study.instances) {
      const png = await provider?.getInstancePreview?.(img.sopInstanceUid);
      if (png) images.push(png);
    }
    if (images.length === 0) throw new AppError('No renderable images found', 404);

    const imagingReportData = study.imagingResult;
    const req = imagingReportData?.imagingRequest;
    const contextLines = [
      req?.imagingType ? `Study type: ${String(req.imagingType).replace(/_/g, ' ')}` : null,
      req?.bodyPart ? `Body part: ${req.bodyPart}` : null,
      req?.clinicalIndication ? `Clinical indication (why ordered): ${req.clinicalIndication}` : null,
      imagingReportData?.impression ? `Radiologist's impression / findings: ${imagingReportData.impression}` : null,
    ].filter(Boolean) as string[];

    const clinicalContext = contextLines.length
      ? `\n\nCLINICAL CONTEXT PROVIDED BY THE HOSPITAL (background only — do NOT assume it is correct; still base your visual findings on the image itself and explicitly note any agreement or disagreement with the radiologist's note):\n${contextLines.map((l) => `- ${l}`).join('\n')}`
      : '';

    const prompt = `You are an experienced radiologist reviewing the X-ray image(s) provided.

STRICT RULES:
- Base your report ONLY on what is visibly present in the supplied image(s). Do not assume, infer, or invent any finding that is not clearly visible.
- If the image quality, projection, or field of view does not allow a confident assessment, say so explicitly ("not assessable" / "limited by…").
- Any clinical context below is background only — do not treat it as confirmed and do not simply repeat it. Form your own read of the image, then note where you agree or disagree with it.
- If no abnormality is visible, state "No acute abnormality detected" — do not manufacture findings.
- This is decision support only, not a final diagnosis.

Produce the report in this structure:
1. **Study** — modality and body region/projection as seen in the image.
2. **Image quality** — adequate / limited (and why).
3. **Findings** — systematic, only what is visible (e.g. bones, soft tissue, lung fields, cardiac silhouette, devices/lines).
4. **Impression** — a short summary of the key visible finding(s), or "No acute abnormality detected".
5. **Correlation with radiologist's note** — state whether your read agrees with the provided impression/indication; omit this section if no context was provided.
6. **Note** — "AI-generated from images only; correlate clinically and confirm with a radiologist."

Be concise and factual. Never state a diagnosis the image cannot support.${clinicalContext}`;


    const { text } = await callGeminiVisionImages({
      prompt: prompt,
      images: images.map(b => ({ data: b, mimetype: 'image/png' })),
      feature: 'Imaging report analysis',
      fallbackHint: 'Please review the images manually.',
      model,
    });
    return {
      summary: text,
      images: images.map(b => `data:image/png;base64,${b.toString('base64')}`),
      imageCount: images.length,
      modality: study.modality ?? undefined,
    };
  }

  const imagePng = await prisma.imagingAttachment.findMany({
    where: {
      tenantId,
      deletedAt: null,
      category: 'image',
      imagingRequest: { patientId, tenantId },
    },
    orderBy: { createdAt: 'desc' },
    take: 10,
    select: {
      fileName: true,
      createdAt: true,
      fileUrl: true,
      imagingRequest: {
        select: { imagingType: true, bodyPart: true },
      },
    },
  })

  if (imagePng.length) {
    const mimeFor = (name: string): string => {
      const ext = name.toLowerCase().split('.').pop() ?? '';
      if (ext === 'png') return 'image/png';
      if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
      if (ext === 'webp') return 'image/webp';
      return 'image/png';
    };

    const imagePrompt = `You are an experienced radiologist reviewing the uploaded medical image.

STRICT RULES:
- Base your report ONLY on what is visibly present in the image. Do not assume, infer, or invent any finding that is not clearly visible.
- If image quality, projection, or field of view does not allow a confident assessment, say so explicitly ("not assessable" / "limited by…").
- If no abnormality is visible, state "No acute abnormality detected" — do not manufacture findings.
- This is decision support only, not a final diagnosis.

Produce a concise report with Findings and an Impression. End with: "AI-generated from image only; correlate clinically and confirm with a radiologist."`;

    const summaries: string[] = [];
    const dataUris: string[] = [];
    for (const a of imagePng) {
      const filePath = path.join(UPLOAD_DIR, a.fileUrl.replace(/^\/uploads\//, ''));
      const header = `${new Date(a.createdAt).toISOString().slice(0, 10)} ${a.imagingRequest.imagingType}${a.imagingRequest.bodyPart ? ` ${a.imagingRequest.bodyPart}` : ''} — ${a.fileName}`;
      try {
        const buffer = await fs.readFile(filePath);
        const mime = mimeFor(a.fileName);
        const { text } = await callGeminiVisionImages({
          prompt: imagePrompt,
          images: [{ data: buffer, mimetype: mime }],
          feature: 'Imaging image analysis',
          fallbackHint: 'Review the uploaded image manually.',
          model,
        });
        summaries.push(`### ${header}\n${text?.trim() || '(no analysis produced)'}`);
        dataUris.push(`data:${mime};base64,${buffer.toString('base64')}`);
      } catch (err) {
        logger.warn({ err, patientId, file: a.fileName }, 'Imaging image analysis skipped');
        summaries.push(`### ${header}\n(could not read image)`);
      }
    }
    return { summary: summaries.join('\n\n'), images: dataUris, imageCount: dataUris.length };
  }

  // ── Uploaded PDF report attachments ──
  const pdfReports = await prisma.imagingAttachment.findMany({
    where: {
      tenantId,
      deletedAt: null,
      category: 'report_pdf',
      imagingRequest: { patientId, tenantId },
    },
    orderBy: { createdAt: 'desc' },
    take: 10,
    select: {
      fileName: true,
      createdAt: true,
      fileUrl: true,
      imagingRequest: { select: { imagingType: true, bodyPart: true } },
    },
  });

  if (pdfReports.length) {
    const pdfPrompt = `You are an experienced radiologist reviewing an uploaded imaging report (PDF). It may be a scanned document or image-only pages with no extractable text.

STRICT RULES:
- Base your report ONLY on what is visibly present in the document. Do not assume, infer, or invent findings.
- If the pages are unreadable, say so explicitly.
- This is decision support only, not a final diagnosis.

Extract and summarise the report's Findings and Impression. If the document contains a diagnostic image, describe the visible findings. End with: "AI-generated from an uploaded report; correlate clinically and confirm with a radiologist."`;

    const summaries: string[] = [];
    for (const a of pdfReports) {
      const filePath = path.join(UPLOAD_DIR, a.fileUrl.replace(/^\/uploads\//, ''));
      const header = `${new Date(a.createdAt).toISOString().slice(0, 10)} ${a.imagingRequest.imagingType}${a.imagingRequest.bodyPart ? ` ${a.imagingRequest.bodyPart}` : ''} — ${a.fileName}`;
      try {
        const buffer = await fs.readFile(filePath);
        let text = '';
        try {
          const parser = new PDFParse({ data: buffer });
          const result = await parser.getText();
          text = result.text?.trim() ?? '';
        } catch {
          text = '';
        }
        // Scanned / image-only PDF (no extractable text) → send to the vision model.
        if (!text) {
          const res = await callGeminiVisionImages({
            prompt: pdfPrompt,
            images: [{ data: buffer, mimetype: 'application/pdf' }],
            feature: 'Imaging PDF analysis',
            fallbackHint: 'Review the uploaded PDF manually.',
            model,
          });
          text = res.text?.trim() || '(no text extracted; AI analysis unavailable)';
        }
        summaries.push(`### ${header}\n${text}`);
      } catch (err) {
        logger.warn({ err, patientId, file: a.fileName }, 'Imaging PDF analysis skipped');
        summaries.push(`### ${header}\n(could not read file)`);
      }
    }
    return { summary: summaries.join('\n\n'), images: [], imageCount: 0 };
  }

  throw new AppError('No imaging found for this patient', 404);
};












































