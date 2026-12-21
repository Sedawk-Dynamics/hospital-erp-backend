import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';

// All LOINC columns aliased back to Prisma camelCase so the frontend shape is
// unchanged. Raw SQL returns the real DB column names otherwise.
const SELECT_COLS = Prisma.sql`
  id,
  "LOINC_NUM" AS "loincNum",
  "COMPONENT" AS "component",
  "PROPERTY" AS "property",
  "TIME_ASPCT" AS "timeAspct",
  "SYSTEM" AS "system",
  "SCALE_TYP" AS "scaleTyp",
  "METHOD_TYP" AS "methodTyp",
  "CLASS" AS "class",
  "VersionLastChanged" AS "versionLastChanged",
  "CHNG_TYPE" AS "chngType",
  "DefinitionDescription" AS "definitionDescription",
  "STATUS" AS "status",
  "CONSUMER_NAME" AS "consumerName",
  "CLASSTYPE" AS "classType",
  "FORMULA" AS "formula",
  "EXMPL_ANSWERS" AS "exmplAnswers",
  "SURVEY_QUEST_TEXT" AS "surveyQuestText",
  "SURVEY_QUEST_SRC" AS "surveyQuestSrc",
  "UNITSREQUIRED" AS "unitsRequired",
  "RELATEDNAMES2" AS "relatedNames2",
  "SHORTNAME" AS "shortName",
  "ORDER_OBS" AS "orderObs",
  "HL7_FIELD_SUBFIELD_ID" AS "hl7FieldSubfieldId",
  "EXTERNAL_COPYRIGHT_NOTICE" AS "externalCopyrightNotice",
  "EXAMPLE_UNITS" AS "exampleUnits",
  "LONG_COMMON_NAME" AS "longCommonName",
  "EXAMPLE_UCUM_UNITS" AS "exampleUcumUnits",
  "STATUS_REASON" AS "statusReason",
  "STATUS_TEXT" AS "statusText",
  "CHANGE_REASON_PUBLIC" AS "changeReasonPublic",
  "COMMON_TEST_RANK" AS "commonTestRank",
  "COMMON_ORDER_RANK" AS "commonOrderRank",
  "HL7_ATTACHMENT_STRUCTURE" AS "hl7AttachmentStructure",
  "EXTERNAL_COPYRIGHT_LINK" AS "externalCopyrightLink",
  "PanelType" AS "panelType",
  "AskAtOrderEntry" AS "askAtOrderEntry",
  "AssociatedObservations" AS "associatedObservations",
  "VersionFirstReleased" AS "versionFirstReleased",
  "ValidHL7AttachmentRequest" AS "validHl7AttachmentRequest",
  "DisplayName" AS "displayName",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

// Inline tsvector expression — MUST match the GIN expression index exactly, or
// Postgres won't use the index. No stored column, so Prisma never manages it
// and `db push` stays happy.
const SEARCH_VECTOR = Prisma.sql`
  to_tsvector('english',
    coalesce("LONG_COMMON_NAME",'') || ' ' || coalesce("SHORTNAME",'') || ' ' ||
    coalesce("COMPONENT",'')        || ' ' || coalesce("DisplayName",'') || ' ' ||
    coalesce("RELATEDNAMES2",'')    || ' ' || coalesce("CONSUMER_NAME",'')
  )
`;

// Generic words a doctor adds that LOINC doesn't use (it says "panel", not
// "test"). Dropping them removes noise so real matches rank higher.
const FILLER_WORDS = new Set([
  'test',
  'tests',
  'profile',
  'report',
  'routine',
  'panel',
  'study',
  'investigation',
]);

// Lay word -> the word(s) LOINC actually uses. Additive: the original word is
// kept AND the synonym is searched (OR'd), so nothing is lost. Grow as needed.
const SYNONYMS: Record<string, string[]> = {
  kidney: ['renal'],
  sugar: ['glucose'],
};


const expandTerm = (t: string): string => [t, ...(SYNONYMS[t] ?? [])].join(' | ');

export const fetchLabTest = async (page = 1, limit = 50, q = '') => {
  const raw = q.trim();
  // A LOINC code looks like "7905-3" / "100020-7" (digits, hyphen, check digit).
  // If the user typed one, match it exactly and skip full-text search.
  const isLoincCode = /^\d+-\d+$/.test(raw);


  const tokens = q
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((t) => !FILLER_WORDS.has(t));
  const hasSearch = tokens.length > 0;
  const offset = (page - 1) * limit;

  // Shared hard filters (orderable lab tests only).
  const whereBase = Prisma.sql`
    "STATUS" = 'ACTIVE'
    AND "CLASSTYPE" = '1'
    AND "ORDER_OBS" IN ('Order', 'Both')
  `;

  // Build the search WHERE/ORDER only when there are tokens. Prisma.join throws
  // on an empty array, so the empty-search path must skip these entirely.
  let where = whereBase;
  let orderBy = Prisma.sql`ORDER BY "COMMON_ORDER_RANK" ASC, "COMMON_TEST_RANK" ASC`;

  if (isLoincCode) {
    // Exact LOINC code lookup — the precise test the user asked for.
    where = Prisma.sql`${whereBase} AND "LOINC_NUM" = ${raw}`;
  } else if (hasSearch) {
    // WHERE: OR the words together — a row shows if ANY word matches, so a word
    // LOINC doesn't use (e.g. "test") doesn't drop the row.
    const anyMatch = Prisma.join(
      tokens.map(
        (t) => Prisma.sql`${SEARCH_VECTOR} @@ to_tsquery('english', ${expandTerm(t)})`,
      ),
      ' OR ',
    );
    where = Prisma.sql`${whereBase} AND (${anyMatch})`;
    
    const score = Prisma.join(
      tokens.map(
        (t) =>
          Prisma.sql`(CASE WHEN ${SEARCH_VECTOR} @@ to_tsquery('english', ${expandTerm(t)}) THEN 1 ELSE 0 END)`,
      ),
      ' + ',
    );
    const tsqueryOr = tokens.map(expandTerm).join(' | ');
    orderBy = Prisma.sql`ORDER BY
      (${score}) DESC,
      NULLIF("COMMON_ORDER_RANK", '')::int ASC NULLS LAST,
      NULLIF("COMMON_TEST_RANK", '')::int ASC NULLS LAST,
      ts_rank(${SEARCH_VECTOR}, to_tsquery('english', ${tsqueryOr})) DESC,
      "LOINC_NUM" ASC`;
  }

  const [data, countRows] = await Promise.all([
    prisma.$queryRaw`
      SELECT ${SELECT_COLS}
      FROM loinc_master
      WHERE ${where}
      ${orderBy}
      LIMIT ${limit} OFFSET ${offset}
    `,
    prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM loinc_master WHERE ${where}
    `,
  ]);

  const total = countRows[0]?.count ?? 0;
  return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
};

export const fetchLabTestById = async (loincCode: string) => {
  const where: Prisma.LoincMasterWhereInput = {
    loincNum: loincCode,
    status: 'ACTIVE',
    classType: '1',
    orderObs: { in: ['Order', 'Both'] },
  };

  const res = await prisma.loincMaster.findFirst({ where });
  return res;
};




