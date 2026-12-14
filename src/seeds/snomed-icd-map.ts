import 'dotenv/config';
import {prisma} from '../config/database';
import readline from 'readline';
import fs from 'fs';
import path from 'path';

const FILE=process.env.SNOMED_ICD_DATA || path.resolve(__dirname,'../../data/snomed/snomed_icd_map.txt')
const BATCH_SIZE=4000;

async function main(filePath:string){
    const readFile=readline.createInterface({
        input:fs.createReadStream(filePath,{encoding:"utf8"}),
        crlfDelay:Infinity
    })

    let isHeader=true;
    let batch=[]

    for await (const row of readFile){
        if(!row.trim())continue;
        if(isHeader){
            isHeader=false;
            continue;
        }

        const cols=row.split("\t");
        if(cols.length<13)continue;
        batch.push({
              id:cols[0].trim(),
              effectiveTime:cols[1].trim(),
              active:Number(cols[2].trim()),
              moduleId:BigInt(cols[3].trim()),
              refsetId:BigInt(cols[4].trim()),
              referenceComponentId:BigInt(cols[5].trim()),
              mapGroup:Number(cols[6].trim()),
              mapPriority:Number(cols[7].trim()),
              mapRule:cols[8].trim(),
              mapAdvice:cols[9].trim(),
              mapTarget:cols[10].trim(),
              correlationId:BigInt(cols[11].trim()),
              mapCategoryId:BigInt(cols[12].trim())
        })

        if(batch.length >= BATCH_SIZE){
            await prisma.snomedICDMapping.createMany({data:batch,skipDuplicates:true})
            batch=[]
        }
    }

    if(batch.length>0){
        await prisma.snomedICDMapping.createMany({data:batch,skipDuplicates:true})
    }
}


main(FILE).then(()=>prisma.$disconnect()).catch(async(e)=>{console.error(e);await prisma.$disconnect();process.exit(1);})

