import 'dotenv/config';
import {prisma} from '../config/database';
import readline from 'readline';
import fs from 'fs';
import path from 'path';

const FILE=process.env.SNOMED_DESCRIPTION_DATA || path.resolve(__dirname,'../../data/snomed/snomed_description.txt')
const BATCH_SIZE=10000;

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
        if(cols.length<9)continue;
        batch.push({
              descriptionId:BigInt(cols[0].trim()),
              effectiveTime:cols[1].trim(),
              active:Number(cols[2].trim()),
              moduleId:BigInt(cols[3].trim()),
              conceptId:BigInt(cols[4].trim()),
              languageCode:cols[5].trim(),
              typeId:BigInt(cols[6].trim()),
              term:cols[7].trim(),
              caseSignificanceId:BigInt(cols[8].trim()),
        })

        if(batch.length >= BATCH_SIZE){
            await prisma.snomedDescription.createMany({data:batch,skipDuplicates:true})
            batch=[]
        }
    }

    if(batch.length>0){
        await prisma.snomedDescription.createMany({data:batch,skipDuplicates:true})
    }
}


main(FILE).then(()=>prisma.$disconnect()).catch(async(e)=>{console.error(e);await prisma.$disconnect();process.exit(1);})

