import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';

export const fetchLabTest = async (page = 1, limit = 50, q = '') => {
  const search = q.trim();

  const where: Prisma.LoincMasterWhereInput = {
    status: 'ACTIVE',
    classType: '1',
    orderObs: { in: ['Order', 'Both'] },
    ...(search && {
      OR: [
        { longCommonName: { contains: search, mode: 'insensitive' } },
        { shortName: { contains: search, mode: 'insensitive' } },
        { component: { contains: search, mode: 'insensitive' } },
        { system: { contains: search, mode: 'insensitive' } },
        { displayName: { contains: search, mode: 'insensitive' } },
        { loincNum: { contains: search, mode: 'insensitive' } },
      ],
    }),
  };

  const [data, total] = await Promise.all([
    prisma.loincMaster.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.loincMaster.count({ where }),
  ]);

  return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
};


export const fetchLabTestById=async(loincCode:string)=>{
    const where: Prisma.LoincMasterWhereInput = {
    loincNum:loincCode,
    status: 'ACTIVE',
    classType: '1',
    orderObs: { in: ['Order', 'Both'] },
  };

  const res = await prisma.loincMaster.findFirst({ where });
  return res;
}