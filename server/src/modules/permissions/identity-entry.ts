import { SetMetadata } from '@nestjs/common';

export const entry = Symbol('operation');
export const identity = Symbol('identity');
export const IdentityEntry = (): MethodDecorator => SetMetadata(entry, identity);
