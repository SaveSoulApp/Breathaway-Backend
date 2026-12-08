import { IntentType } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CreateLikeRequestDto } from '../dto/request/create-like.request.dto';

describe('CreateLikeRequestDto', () => {
  const basePayload = {
    targetIdentityId: 'target-id-1',
    intent: IntentType.RELATIONSHIP,
  };

  it('should pass validation when maskedIdentityHint is omitted', async () => {
    const dto = plainToInstance(CreateLikeRequestDto, basePayload);
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });

  it('should pass validation when maskedIdentityHint is empty or has empty revealedIndices', async () => {
    const dtoEmptyObj = plainToInstance(CreateLikeRequestDto, {
      ...basePayload,
      maskedIdentityHint: {},
    });
    expect(await validate(dtoEmptyObj)).toHaveLength(0);

    const dtoEmptyIndices = plainToInstance(CreateLikeRequestDto, {
      ...basePayload,
      maskedIdentityHint: { identityId: 'id-1', revealedIndices: [] },
    });
    expect(await validate(dtoEmptyIndices)).toHaveLength(0);
  });

  it('should pass validation for valid maskedIdentityHint with up to 3 non-negative integers', async () => {
    const dto = plainToInstance(CreateLikeRequestDto, {
      ...basePayload,
      maskedIdentityHint: {
        identityId: 'id-1',
        revealedIndices: [0, 4, 9],
      },
    });
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });

  it('should fail validation when revealedIndices has more than 3 items', async () => {
    const dto = plainToInstance(CreateLikeRequestDto, {
      ...basePayload,
      maskedIdentityHint: {
        identityId: 'id-1',
        revealedIndices: [0, 1, 2, 3],
      },
    });
    const errors = await validate(dto);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('should fail validation when revealedIndices contains negative integers', async () => {
    const dto = plainToInstance(CreateLikeRequestDto, {
      ...basePayload,
      maskedIdentityHint: {
        identityId: 'id-1',
        revealedIndices: [-1, 2],
      },
    });
    const errors = await validate(dto);
    expect(errors.length).toBeGreaterThan(0);
  });
});
