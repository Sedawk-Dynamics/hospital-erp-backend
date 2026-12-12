import 'dotenv/config';
import {prisma} from '../config/database';
import readline from 'readline';
import fs from 'fs';
import path from 'path';

const FILE=path.resolve(__dirname,'../../data/snomed/snomed_concept.txt')
const BATCH_SIZE=2000;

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
        if(cols.length<5)continue;
        batch.push({
              conceptId:BigInt(cols[0].trim()),
              effectiveTime:cols[1].trim(),
              active:Number(cols[2].trim()),
              moduleId:BigInt(cols[3].trim()),
              definitionStatusId:BigInt(cols[4].trim()),
        })

        if(batch.length >= BATCH_SIZE){
            await prisma.snomedConcept.createMany({data:batch,skipDuplicates:true})
            batch=[]
        }
    }

    if(batch.length>0){
        await prisma.snomedConcept.createMany({data:batch,skipDuplicates:true})
    }
}


main(FILE).then(()=>prisma.$disconnect()).catch(async(e)=>{console.error(e);await prisma.$disconnect();process.exit(1);})

