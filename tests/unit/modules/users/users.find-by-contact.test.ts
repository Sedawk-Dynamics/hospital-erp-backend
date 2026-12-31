import { describe, it, expect, vi, beforeEach } from 'vitest';
import { usersService } from '../../../../src/modules/users/users.service';
import { prisma } from '../../../../src/config/database';

// #025: the front desk types one number several ways. Every form must find the
// same account holder, or the desk is told a known number is new.
describe('usersService.findByContact', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findMany).mockResolvedValue([] as never);
  });

  const phoneFilter = () =>
    ((vi.mocked(prisma.user.findMany).mock.calls[0]![0]!.where as any).OR as any[])[0].phone;

  it.each(['+91 9999012152', '+919999012152', '09999012152', '9999012152', '99990 12152'])(
    'matches %s on its last 10 digits',
    async (typed) => {
      await usersService.findByContact({ phone: typed });
      expect(phoneFilter()).toEqual({ endsWith: '9999012152' });
    },
  );

  it('still matches an email without regard to case', async () => {
    await usersService.findByContact({ email: 'Ravi@Example.com' });
    const or = (vi.mocked(prisma.user.findMany).mock.calls[0]![0]!.where as any).OR as any[];
    expect(or[0].email).toEqual({ equals: 'Ravi@Example.com', mode: 'insensitive' });
  });

  it('asks nothing when neither is given', async () => {
    expect(await usersService.findByContact({})).toEqual([]);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });
});
