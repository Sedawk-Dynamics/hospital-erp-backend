import 'dotenv/config';
import { parse } from 'csv-parse/sync';
import { prisma } from '../config/database';
import fs from 'fs';
import path from 'path';

const FILE =
  process.env.LOINC_CSV_PATH ||
  path.resolve(__dirname, '../../data/loinc/Loinc.csv');

function toRow(r: Record<string, string>) {
  return {
    loincNum: r.LOINC_NUM,
    component: r.COMPONENT || null,
    property: r.PROPERTY || null,
    timeAspct: r.TIME_ASPCT || null,
    system: r.SYSTEM || null,
    scaleTyp: r.SCALE_TYP || null,
    methodTyp: r.METHOD_TYP || null,
    class: r.CLASS || null,
    versionLastChanged: r.VersionLastChanged || null,
    chngType: r.CHNG_TYPE || null,
    definitionDescription: r.DefinitionDescription || null,
    status: r.STATUS || null,
    consumerName: r.CONSUMER_NAME || null,
    classType: r.CLASSTYPE || null,
    formula: r.FORMULA || null,
    exmplAnswers: r.EXMPL_ANSWERS || null,
    surveyQuestText: r.SURVEY_QUEST_TEXT || null,
    surveyQuestSrc: r.SURVEY_QUEST_SRC || null,
    unitsRequired: r.UNITSREQUIRED || null,
    relatedNames2: r.RELATEDNAMES2 || null,
    shortName: r.SHORTNAME || null,
    orderObs: r.ORDER_OBS || null,
    hl7FieldSubfieldId: r.HL7_FIELD_SUBFIELD_ID || null,
    externalCopyrightNotice: r.EXTERNAL_COPYRIGHT_NOTICE || null,
    exampleUnits: r.EXAMPLE_UNITS || null,
    longCommonName: r.LONG_COMMON_NAME || null,
    exampleUcumUnits: r.EXAMPLE_UCUM_UNITS || null,
    statusReason: r.STATUS_REASON || null,
    statusText: r.STATUS_TEXT || null,
    changeReasonPublic: r.CHANGE_REASON_PUBLIC || null,
    commonTestRank: r.COMMON_TEST_RANK || null,
    commonOrderRank: r.COMMON_ORDER_RANK || null,
    hl7AttachmentStructure: r.HL7_ATTACHMENT_STRUCTURE || null,
    externalCopyrightLink: r.EXTERNAL_COPYRIGHT_LINK || null,
    panelType: r.PanelType || null,
    askAtOrderEntry: r.AskAtOrderEntry || null,
    associatedObservations: r.AssociatedObservations || null,
    versionFirstReleased: r.VersionFirstReleased || null,
    validHl7AttachmentRequest: r.ValidHL7AttachmentRequest || null,
    displayName: r.DisplayName || null,
  };
}

async function main() {
  const rows: Record<string, string>[] = parse(fs.readFileSync(FILE), { columns: true });
  const data = rows.map(toRow);

  for (let i = 0; i < data.length; i += 1000) {
    await prisma.loincMaster.createMany({
      data: data.slice(i, i + 1000),
      skipDuplicates: true,
    });
  }

  console.log(`Imported ${data.length} LOINC rows.`);
  await prisma.$disconnect();
}

main();
